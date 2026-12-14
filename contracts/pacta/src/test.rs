extern crate std;

use soroban_sdk::testutils::{Address as _, Events as _, Ledger as _, MockAuth, MockAuthInvoke};
use soroban_sdk::token::{Client as TokenClient, StellarAssetClient};
use soroban_sdk::{
    contract, contractimpl, contracttype, Address, Bytes, BytesN, Env, IntoVal, Symbol, Val, Vec,
};

use crate::types::{MAX_JURORS, TTL_EXTEND};
use crate::{
    jury, DataKey, Error, EscrowStatus, MilestoneState, Pacta, PactaClient, Payee, Resolution,
    Stats, Verdict,
};

const FEE_BPS: u32 = 250;
const JUROR_STAKE: i128 = 1_000;
const JUROR_COUNT: u32 = 3;
const APPROVAL_WINDOW: u32 = 100;
const VOTE_WINDOW: u32 = 50;
const CLAIM_EXPIRY: u32 = 200;
const START_LEDGER: u32 = 1_000;
const START_BALANCE: i128 = 1_000_000;

fn h32(env: &Env, seed: u8) -> BytesN<32> {
    BytesN::from_array(env, &[seed; 32])
}

fn sha(env: &Env, preimage: &[u8]) -> BytesN<32> {
    let bytes = Bytes::from_slice(env, preimage);
    env.crypto().sha256(&bytes).to_bytes()
}

fn tag(verdict: Verdict) -> u8 {
    match verdict {
        Verdict::Release => 0,
        Verdict::Refund => 1,
        Verdict::Split => 2,
    }
}

fn commit_hash(env: &Env, verdict: Verdict, salt: &BytesN<32>) -> BytesN<32> {
    let mut preimage = Bytes::new(env);
    preimage.push_back(tag(verdict));
    preimage.extend_from_array(&salt.to_array());
    env.crypto().sha256(&preimage).to_bytes()
}

/// `sha256(secret || utf8(strkey(dest)))`: the claim-link commitment the contract
/// checks before paying a link out.
fn claim_commitment(env: &Env, secret: &BytesN<32>, dest: &Address) -> BytesN<32> {
    let mut preimage = Bytes::from_array(env, &secret.to_array());
    preimage.append(&dest.to_string().to_bytes());
    env.crypto().sha256(&preimage).to_bytes()
}

struct Fx {
    env: Env,
    contract: Address,
    admin: Address,
    treasury: Address,
    asset: Address,
    payer: Address,
    payee: Address,
}

impl Fx {
    fn new() -> Fx {
        Fx::with_config(
            FEE_BPS,
            JUROR_STAKE,
            JUROR_COUNT,
            APPROVAL_WINDOW,
            VOTE_WINDOW,
            CLAIM_EXPIRY,
        )
    }

    fn with_config(
        fee_bps: u32,
        stake: i128,
        jurors: u32,
        approval_window: u32,
        vote_window: u32,
        claim_expiry: u32,
    ) -> Fx {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_sequence_number(START_LEDGER);
        let admin = Address::generate(&env);
        let treasury = Address::generate(&env);
        let sac = env.register_stellar_asset_contract_v2(admin.clone());
        let asset = sac.address();
        let contract = env.register(
            Pacta,
            (
                &admin,
                &asset,
                &treasury,
                fee_bps,
                stake,
                jurors,
                approval_window,
                vote_window,
                claim_expiry,
            ),
        );
        let payer = Address::generate(&env);
        let payee = Address::generate(&env);
        let fx = Fx {
            env,
            contract,
            admin,
            treasury,
            asset,
            payer,
            payee,
        };
        fx.mint(&fx.payer.clone(), START_BALANCE);
        fx.mint(&fx.payee.clone(), START_BALANCE);
        fx
    }

    fn pacta(&self) -> PactaClient<'_> {
        PactaClient::new(&self.env, &self.contract)
    }

    fn token(&self) -> TokenClient<'_> {
        TokenClient::new(&self.env, &self.asset)
    }

    fn mint(&self, to: &Address, amount: i128) {
        StellarAssetClient::new(&self.env, &self.asset).mint(to, &amount);
    }

    fn balance(&self, who: &Address) -> i128 {
        self.token().balance(who)
    }

    fn actor(&self) -> Address {
        let actor = Address::generate(&self.env);
        self.mint(&actor, START_BALANCE);
        actor
    }

    fn juror(&self) -> Address {
        let juror = self.actor();
        self.pacta().register_juror(&juror);
        juror
    }

    fn amounts(&self, amounts: &[i128]) -> Vec<i128> {
        let mut out = Vec::new(&self.env);
        for amount in amounts {
            out.push_back(*amount);
        }
        out
    }

    fn create(&self, payee: Payee, amounts: &[i128]) -> u64 {
        self.pacta()
            .create_escrow(&self.payer, &payee, &self.amounts(amounts))
    }

    fn funded(&self, payee: Payee, amounts: &[i128]) -> u64 {
        let id = self.create(payee, amounts);
        self.pacta().fund(&id);
        id
    }

    fn address_payee(&self) -> Payee {
        Payee::Address(self.payee.clone())
    }

    fn set_ledger(&self, ledger: u32) {
        self.env.ledger().set_sequence_number(ledger);
    }

    fn ledger(&self) -> u32 {
        self.env.ledger().sequence()
    }

    fn state(&self, id: u64, index: u32) -> MilestoneState {
        let escrow = self.pacta().get_escrow(&id);
        escrow.milestones.get(index).unwrap().state
    }

    fn panel(&self, id: u64, index: u32) -> Vec<Address> {
        self.pacta()
            .get_dispute(&id, &index)
            .unwrap()
            .jurors
    }

    /// Opens a dispute on a fresh one-milestone escrow and returns (escrow, panel).
    fn disputed(&self, amount: i128) -> (u64, Vec<Address>) {
        let id = self.funded(self.address_payee(), &[amount]);
        self.pacta().submit(&id, &0, &h32(&self.env, 11));
        self.pacta().dispute(&self.payer, &id, &0, &h32(&self.env, 12));
        (id, self.panel(id, 0))
    }

    fn commit(&self, id: u64, juror: &Address, verdict: Verdict, salt: &BytesN<32>) {
        let commit = commit_hash(&self.env, verdict, salt);
        self.pacta().commit_vote(&id, &0, juror, &commit);
    }

    fn reveal(&self, id: u64, juror: &Address, verdict: Verdict, salt: &BytesN<32>) {
        self.pacta().reveal_vote(&id, &0, juror, &verdict, salt);
    }

    fn vote(&self, id: u64, juror: &Address, verdict: Verdict, salt: &BytesN<32>) {
        self.commit(id, juror, verdict, salt);
        self.reveal(id, juror, verdict, salt);
    }

    fn commit_claim(&self, id: u64, index: u32, secret: &BytesN<32>, dest: &Address) {
        let commit = claim_commitment(&self.env, secret, dest);
        self.pacta().claim_commit(&id, &index, &commit);
    }

    fn held(&self, id: u64, index: u32) -> (i128, bool) {
        let env = &self.env;
        env.as_contract(&self.contract, || {
            let gross = crate::load_held(env, id, index)
                .map(|held| held.gross)
                .unwrap_or(0);
            (gross, crate::is_claimed(env, id, index))
        })
    }

    fn claim_deadline(&self, id: u64, index: u32) -> Option<u32> {
        let env = &self.env;
        env.as_contract(&self.contract, || {
            crate::load_held(env, id, index).map(|held| held.claim_deadline)
        })
    }

    fn staked(&self) -> i128 {
        let env = &self.env;
        let jurors = self.pacta().get_jurors();
        let mut total = 0;
        env.as_contract(&self.contract, || {
            for juror in jurors.iter() {
                total += jury::stake_of(env, &juror).unwrap_or(0);
            }
        });
        total
    }

    fn assert_invariant(&self, ids: &[u64], step: &str) {
        let mut expected = self.staked();
        for id in ids {
            let escrow = self.pacta().get_escrow(id);
            if !escrow.funded || escrow.status == EscrowStatus::Cancelled {
                continue;
            }
            let claim_payee = matches!(&escrow.payee, Payee::Claim(_));
            for index in 0..escrow.milestones.len() {
                let milestone = escrow.milestones.get(index).unwrap();
                match &milestone.state {
                    MilestoneState::Pending
                    | MilestoneState::Submitted(..)
                    | MilestoneState::Disputed(_) => expected += milestone.amount,
                    MilestoneState::Approved(_) | MilestoneState::Settled(..) => {
                        if claim_payee {
                            let (gross, claimed) = self.held(*id, index);
                            if !claimed {
                                expected += gross;
                            }
                        }
                    }
                }
            }
        }
        assert_eq!(
            self.balance(&self.contract),
            expected,
            "contract balance drift at {step}"
        );
    }
}

// ---------------------------------------------------------------- config

#[test]
fn constructor_stores_config_and_empty_stats() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let config = pacta.get_config();
    assert_eq!(config.admin, fx.admin);
    assert_eq!(config.asset, fx.asset);
    assert_eq!(config.treasury, fx.treasury);
    assert_eq!(config.fee_bps, FEE_BPS);
    assert_eq!(config.juror_stake, JUROR_STAKE);
    assert_eq!(config.juror_count, JUROR_COUNT);
    assert_eq!(config.approval_window, APPROVAL_WINDOW);
    assert_eq!(config.vote_window, VOTE_WINDOW);
    assert_eq!(config.claim_expiry, CLAIM_EXPIRY);
    let stats = pacta.get_stats();
    assert_eq!(stats.escrows, 0);
    assert_eq!(stats.volume, 0);
    assert_eq!(pacta.escrow_count(), 0);
    assert_eq!(pacta.get_jurors().len(), 0);
}

#[test]
fn set_config_by_admin_updates_values() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    pacta.set_config(&fx.admin, &300, &2_000, &5, &200, &60, &300);
    let config = pacta.get_config();
    assert_eq!(config.fee_bps, 300);
    assert_eq!(config.juror_stake, 2_000);
    assert_eq!(config.juror_count, 5);
    assert_eq!(config.approval_window, 200);
    assert_eq!(config.vote_window, 60);
    assert_eq!(config.claim_expiry, 300);
}

#[test]
fn set_config_rejects_non_admin() {
    let fx = Fx::new();
    let stranger = fx.actor();
    let result = fx
        .pacta()
        .try_set_config(&stranger, &300, &2_000, &5, &200, &60, &300);
    assert!(matches!(result, Err(Ok(Error::NotAdmin))));
}

#[test]
fn set_config_rejects_fee_above_cap() {
    let fx = Fx::new();
    let result = fx
        .pacta()
        .try_set_config(&fx.admin, &501, &1_000, &3, &100, &50, &200);
    assert!(matches!(result, Err(Ok(Error::FeeTooHigh))));
}

#[test]
fn set_config_rejects_bad_parameters() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    // even jury size
    assert!(matches!(
        pacta.try_set_config(&fx.admin, &250, &1_000, &4, &100, &50, &200),
        Err(Ok(Error::BadConfig))
    ));
    // jury size out of range
    assert!(matches!(
        pacta.try_set_config(&fx.admin, &250, &1_000, &11, &100, &50, &200),
        Err(Ok(Error::BadConfig))
    ));
    // zero stake
    assert!(matches!(
        pacta.try_set_config(&fx.admin, &250, &0, &3, &100, &50, &200),
        Err(Ok(Error::BadConfig))
    ));
    // zero approval window
    assert!(matches!(
        pacta.try_set_config(&fx.admin, &250, &1_000, &3, &0, &50, &200),
        Err(Ok(Error::BadConfig))
    ));
    // zero vote window
    assert!(matches!(
        pacta.try_set_config(&fx.admin, &250, &1_000, &3, &100, &0, &200),
        Err(Ok(Error::BadConfig))
    ));
    // zero claim expiry
    assert!(matches!(
        pacta.try_set_config(&fx.admin, &250, &1_000, &3, &100, &50, &0),
        Err(Ok(Error::BadConfig))
    ));
}

#[test]
fn set_treasury_moves_fees_to_the_new_treasury() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let result = pacta.try_set_treasury(&fx.actor(), &fx.payee);
    assert!(matches!(result, Err(Ok(Error::NotAdmin))));
    let new_treasury = fx.actor();
    pacta.set_treasury(&fx.admin, &new_treasury);
    assert_eq!(pacta.get_config().treasury, new_treasury);

    let id = fx.funded(fx.address_payee(), &[10_000]);
    pacta.submit(&id, &0, &h32(&fx.env, 1));
    pacta.approve(&id, &0);
    assert_eq!(fx.balance(&new_treasury), START_BALANCE + 250);
}

// ---------------------------------------------------------------- escrows

#[test]
fn create_escrow_records_milestones() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let id = fx.create(fx.address_payee(), &[10_000, 5_000, 1]);
    let escrow = pacta.get_escrow(&id);
    assert_eq!(id, 1);
    assert_eq!(escrow.id, 1);
    assert_eq!(escrow.client, fx.payer);
    assert_eq!(escrow.total, 15_001);
    assert!(!escrow.funded);
    assert_eq!(escrow.status, EscrowStatus::Created);
    assert_eq!(escrow.created_ledger, START_LEDGER);
    assert_eq!(escrow.milestones.len(), 3);
    assert_eq!(escrow.milestones.get(0).unwrap().amount, 10_000);
    assert_eq!(escrow.milestones.get(2).unwrap().amount, 1);
    assert_eq!(pacta.escrow_count(), 1);
    assert_eq!(pacta.get_stats().volume, 0);
}

#[test]
fn create_escrow_rejects_bad_amounts() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let empty: Vec<i128> = Vec::new(&fx.env);
    assert!(matches!(
        pacta.try_create_escrow(&fx.payer, &fx.address_payee(), &empty),
        Err(Ok(Error::BadConfig))
    ));
    assert!(matches!(
        pacta.try_create_escrow(&fx.payer, &fx.address_payee(), &fx.amounts(&[0])),
        Err(Ok(Error::BadConfig))
    ));
    assert!(matches!(
        pacta.try_create_escrow(&fx.payer, &fx.address_payee(), &fx.amounts(&[10, -5])),
        Err(Ok(Error::BadConfig))
    ));
}

#[test]
fn get_escrow_and_milestone_index_errors() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    assert!(matches!(
        pacta.try_get_escrow(&99),
        Err(Ok(Error::EscrowNotFound))
    ));
    let id = fx.funded(fx.address_payee(), &[10_000]);
    assert!(matches!(
        pacta.try_submit(&id, &1, &h32(&fx.env, 2)),
        Err(Ok(Error::MilestoneIndex))
    ));
    assert!(matches!(
        pacta.try_approve(&id, &4),
        Err(Ok(Error::MilestoneIndex))
    ));
    assert!(pacta.get_dispute(&id, &0).is_none());
}

#[test]
fn happy_path_two_milestones_completes() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let id = fx.funded(fx.address_payee(), &[10_000, 5_000]);
    assert_eq!(fx.balance(&fx.contract), 15_000);
    assert_eq!(fx.balance(&fx.payer), START_BALANCE - 15_000);
    assert_eq!(pacta.get_stats().volume, 15_000);

    let submitted = fx.ledger();
    pacta.submit(&id, &0, &h32(&fx.env, 21));
    assert_eq!(
        fx.state(id, 0),
        MilestoneState::Submitted(h32(&fx.env, 21), submitted, submitted + APPROVAL_WINDOW)
    );
    pacta.approve(&id, &0);
    assert_eq!(fx.state(id, 0), MilestoneState::Approved(9_750));
    assert_eq!(fx.balance(&fx.payee), START_BALANCE + 9_750);
    assert_eq!(fx.balance(&fx.treasury), 250);

    pacta.submit(&id, &1, &h32(&fx.env, 22));
    fx.set_ledger(submitted + APPROVAL_WINDOW);
    pacta.auto_approve(&id, &1);
    assert_eq!(fx.state(id, 1), MilestoneState::Approved(4_875));
    assert_eq!(fx.balance(&fx.payee), START_BALANCE + 9_750 + 4_875);
    assert_eq!(fx.balance(&fx.treasury), 250 + 125);
    assert_eq!(pacta.get_escrow(&id).status, EscrowStatus::Completed);
    assert_eq!(fx.balance(&fx.contract), 0);
    assert_eq!(pacta.get_stats().settled, 0);
    assert_eq!(pacta.get_stats().escrows, 1);
}

#[test]
fn approval_window_boundaries() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let id = fx.funded(fx.address_payee(), &[10_000, 10_000]);
    let submitted = fx.ledger();
    pacta.submit(&id, &0, &h32(&fx.env, 31));
    pacta.submit(&id, &1, &h32(&fx.env, 32));

    fx.set_ledger(submitted + APPROVAL_WINDOW - 1);
    assert!(matches!(
        pacta.try_auto_approve(&id, &0),
        Err(Ok(Error::WindowOpen))
    ));
    fx.set_ledger(submitted + APPROVAL_WINDOW);
    pacta.auto_approve(&id, &0);
    assert_eq!(fx.state(id, 0), MilestoneState::Approved(9_750));
}

#[test]
fn client_may_still_approve_after_the_window_opens() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let id = fx.funded(fx.address_payee(), &[10_000]);
    let submitted = fx.ledger();
    pacta.submit(&id, &0, &h32(&fx.env, 41));
    fx.set_ledger(submitted + APPROVAL_WINDOW * 3);
    pacta.approve(&id, &0);
    assert_eq!(fx.state(id, 0), MilestoneState::Approved(9_750));
}

#[test]
fn approve_requires_a_submitted_milestone() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let id = fx.funded(fx.address_payee(), &[10_000]);
    assert!(matches!(
        pacta.try_approve(&id, &0),
        Err(Ok(Error::WrongState))
    ));
    assert!(matches!(
        pacta.try_auto_approve(&id, &0),
        Err(Ok(Error::WrongState))
    ));
    pacta.submit(&id, &0, &h32(&fx.env, 51));
    assert!(matches!(
        pacta.try_submit(&id, &0, &h32(&fx.env, 52)),
        Err(Ok(Error::WrongState))
    ));
}

#[test]
fn fund_twice_fails() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let id = fx.funded(fx.address_payee(), &[10_000]);
    assert!(matches!(
        pacta.try_fund(&id),
        Err(Ok(Error::AlreadyFunded))
    ));
}

#[test]
fn submit_before_fund_fails() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let id = fx.create(fx.address_payee(), &[10_000]);
    assert!(matches!(
        pacta.try_submit(&id, &0, &h32(&fx.env, 61)),
        Err(Ok(Error::NotFunded))
    ));
}

#[test]
fn cancel_unfunded_and_funded_escrows() {
    let fx = Fx::new();
    let pacta = fx.pacta();

    let unfunded = fx.create(fx.address_payee(), &[10_000]);
    pacta.cancel(&unfunded);
    assert_eq!(pacta.get_escrow(&unfunded).status, EscrowStatus::Cancelled);
    assert!(matches!(
        pacta.try_fund(&unfunded),
        Err(Ok(Error::WrongState))
    ));

    let funded = fx.funded(fx.address_payee(), &[10_000, 4_000]);
    assert_eq!(fx.balance(&fx.payer), START_BALANCE - 14_000);
    pacta.cancel(&funded);
    assert_eq!(pacta.get_escrow(&funded).status, EscrowStatus::Cancelled);
    assert_eq!(fx.balance(&fx.payer), START_BALANCE);
    assert_eq!(fx.balance(&fx.contract), 0);
    assert!(matches!(
        pacta.try_cancel(&funded),
        Err(Ok(Error::WrongState))
    ));
}

#[test]
fn cancel_after_a_submission_fails() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let id = fx.funded(fx.address_payee(), &[10_000]);
    pacta.submit(&id, &0, &h32(&fx.env, 71));
    assert!(matches!(
        pacta.try_cancel(&id),
        Err(Ok(Error::WrongState))
    ));
}

// ---------------------------------------------------------------- auth

#[test]
fn submit_requires_the_payee_signature() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let id = fx.funded(fx.address_payee(), &[10_000]);
    pacta.submit(&id, &0, &h32(&fx.env, 81));
    let auths = fx.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, fx.payee);
}

#[test]
fn approve_requires_the_client_signature() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let id = fx.funded(fx.address_payee(), &[10_000]);
    pacta.submit(&id, &0, &h32(&fx.env, 82));
    pacta.approve(&id, &0);
    let auths = fx.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, fx.payer);
}

#[test]
fn submit_by_a_stranger_is_rejected() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let id = fx.funded(fx.address_payee(), &[10_000]);
    let evidence = h32(&fx.env, 83);
    let stranger = fx.actor();
    let args: Vec<Val> = Vec::from_array(
        &fx.env,
        [
            id.into_val(&fx.env),
            0u32.into_val(&fx.env),
            evidence.clone().into_val(&fx.env),
        ],
    );
    fx.env.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &fx.contract,
            fn_name: "submit",
            args,
            sub_invokes: &[],
        },
    }]);
    assert!(pacta.try_submit(&id, &0, &evidence).is_err());
}

#[test]
fn approve_without_the_client_signature_is_rejected() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let id = fx.funded(fx.address_payee(), &[10_000]);
    pacta.submit(&id, &0, &h32(&fx.env, 84));
    let stranger = fx.actor();
    let args: Vec<Val> = Vec::from_array(
        &fx.env,
        [id.into_val(&fx.env), 0u32.into_val(&fx.env)],
    );
    fx.env.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &fx.contract,
            fn_name: "approve",
            args,
            sub_invokes: &[],
        },
    }]);
    assert!(pacta.try_approve(&id, &0).is_err());
}

// ---------------------------------------------------------------- money

#[test]
fn fee_math_approve_is_exact() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let id = fx.funded(fx.address_payee(), &[10_000, 1, 333]);
    pacta.submit(&id, &0, &h32(&fx.env, 91));
    pacta.approve(&id, &0);
    // 10_000 * 250 / 10_000 = 250
    assert_eq!(fx.state(id, 0), MilestoneState::Approved(9_750));
    assert_eq!(fx.balance(&fx.treasury), 250);

    pacta.submit(&id, &1, &h32(&fx.env, 92));
    pacta.approve(&id, &1);
    // 1 * 250 / 10_000 = 0 (floor), payee keeps the whole unit
    assert_eq!(fx.state(id, 1), MilestoneState::Approved(1));
    assert_eq!(fx.balance(&fx.treasury), 250);

    pacta.submit(&id, &2, &h32(&fx.env, 93));
    pacta.approve(&id, &2);
    // 333 * 250 / 10_000 = 8 (floor 8.325)
    assert_eq!(fx.state(id, 2), MilestoneState::Approved(325));
    assert_eq!(fx.balance(&fx.treasury), 258);
    assert_eq!(fx.balance(&fx.payee), START_BALANCE + 10_076);
}

#[test]
fn fee_math_auto_approve_is_exact() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let id = fx.funded(fx.address_payee(), &[7_777]);
    let submitted = fx.ledger();
    pacta.submit(&id, &0, &h32(&fx.env, 94));
    fx.set_ledger(submitted + APPROVAL_WINDOW);
    pacta.auto_approve(&id, &0);
    // 7_777 * 250 / 10_000 = 194 (floor 194.425)
    assert_eq!(fx.state(id, 0), MilestoneState::Approved(7_583));
    assert_eq!(fx.balance(&fx.treasury), 194);
}

#[test]
fn fee_math_claim_is_exact() {
    let fx = Fx::new();
    let secret = h32(&fx.env, 5);
    let claim = Payee::Claim(sha(&fx.env, &secret.to_array()));
    let id = fx.funded(claim, &[5_000]);
    let pacta = fx.pacta();
    pacta.submit(&id, &0, &h32(&fx.env, 95));
    pacta.approve(&id, &0);
    assert_eq!(fx.state(id, 0), MilestoneState::Approved(4_875));
    // the fee is taken when the link is redeemed
    assert_eq!(fx.balance(&fx.treasury), 0);
    let dest = fx.actor();
    fx.commit_claim(id, 0, &secret, &dest);
    pacta.claim(&id, &0, &secret, &dest);
    assert_eq!(fx.balance(&dest), START_BALANCE + 4_875);
    assert_eq!(fx.balance(&fx.treasury), 125);
    assert_eq!(fx.balance(&fx.contract), 0);
}

// ---------------------------------------------------------------- jurors

#[test]
fn register_juror_pulls_the_stake() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let juror = fx.actor();
    pacta.register_juror(&juror);
    assert_eq!(fx.balance(&juror), START_BALANCE - JUROR_STAKE);
    assert_eq!(fx.balance(&fx.contract), JUROR_STAKE);
    assert_eq!(pacta.get_jurors().len(), 1);
    assert_eq!(pacta.get_jurors().get(0).unwrap(), juror);
}

#[test]
fn register_juror_twice_fails() {
    let fx = Fx::new();
    let juror = fx.juror();
    assert!(matches!(
        fx.pacta().try_register_juror(&juror),
        Err(Ok(Error::WrongState))
    ));
}

#[test]
fn juror_registry_is_capped() {
    let fx = Fx::new();
    for _ in 0..MAX_JURORS {
        fx.juror();
    }
    let pacta = fx.pacta();
    assert_eq!(pacta.get_jurors().len(), MAX_JURORS);
    let late = fx.actor();
    assert!(matches!(
        pacta.try_register_juror(&late),
        Err(Ok(Error::JurorLimit))
    ));
    // a refused registration takes no stake
    assert_eq!(fx.balance(&late), START_BALANCE);
    assert_eq!(
        fx.balance(&fx.contract),
        (MAX_JURORS as i128) * JUROR_STAKE
    );
}

#[test]
fn juror_list_stays_sorted() {
    let fx = Fx::new();
    for _ in 0..5 {
        fx.juror();
    }
    let listed = fx.pacta().get_jurors();
    assert_eq!(listed.len(), 5);
    for i in 1..listed.len() {
        assert!(listed.get(i - 1).unwrap() < listed.get(i).unwrap());
    }
}

#[test]
fn unregister_juror_returns_the_stake() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let juror = fx.juror();
    pacta.unregister_juror(&juror);
    assert_eq!(fx.balance(&juror), START_BALANCE);
    assert_eq!(fx.balance(&fx.contract), 0);
    assert_eq!(pacta.get_jurors().len(), 0);
}

#[test]
fn unregister_unknown_juror_fails() {
    let fx = Fx::new();
    let stranger = fx.actor();
    assert!(matches!(
        fx.pacta().try_unregister_juror(&stranger),
        Err(Ok(Error::NotJuror))
    ));
}

#[test]
fn unregister_is_refused_while_on_an_open_dispute() {
    let fx = Fx::new();
    fx.juror();
    fx.juror();
    fx.juror();
    let (id, panel) = fx.disputed(10_000);
    let juror = panel.get(0).unwrap();
    assert!(matches!(
        fx.pacta().try_unregister_juror(&juror),
        Err(Ok(Error::StakeLocked))
    ));
    fx.vote(id, &panel.get(0).unwrap(), Verdict::Release, &h32(&fx.env, 1));
    fx.vote(id, &panel.get(1).unwrap(), Verdict::Release, &h32(&fx.env, 2));
    fx.pacta().settle(&id, &0);
    // revealing jurors keep their stake and their share of the juror fee
    fx.pacta().unregister_juror(&juror);
    assert_eq!(fx.balance(&juror), START_BALANCE + 100);
}

#[test]
fn dispute_is_refused_with_too_few_jurors() {
    let fx = Fx::new();
    fx.juror();
    fx.juror();
    let id = fx.funded(fx.address_payee(), &[10_000]);
    fx.pacta().submit(&id, &0, &h32(&fx.env, 101));
    assert!(matches!(
        fx.pacta().try_dispute(&fx.payer, &id, &0, &h32(&fx.env, 102)),
        Err(Ok(Error::NoJurors))
    ));
}

#[test]
fn dispute_selects_a_deterministic_distinct_panel() {
    let fx = Fx::new();
    for _ in 0..7 {
        fx.juror();
    }
    let id = fx.funded(fx.address_payee(), &[10_000]);
    fx.pacta().submit(&id, &0, &h32(&fx.env, 111));
    fx.pacta().dispute(&fx.payer, &id, &0, &h32(&fx.env, 112));
    let panel = fx.panel(id, 0);
    assert_eq!(panel.len(), JUROR_COUNT);
    for i in 0..panel.len() {
        for j in 0..panel.len() {
            if i != j {
                assert!(panel.get(i).unwrap() != panel.get(j).unwrap());
            }
        }
    }
    let dispute = fx.pacta().get_dispute(&id, &0).unwrap();
    assert_eq!(dispute.milestone, 0);
    assert_eq!(dispute.votes_committed, 0);
    assert_eq!(dispute.votes_revealed, 0);
    assert_eq!(dispute.opened_ledger, fx.ledger());
    assert_eq!(dispute.verdict, Resolution::Open);
    assert_eq!(
        fx.state(id, 0),
        MilestoneState::Disputed(200)
    );

    // same ledger, same seed: a second escrow with an identical registered set
    // must draw the same panel only when the escrow id and index match the seed;
    // a different escrow id gives a (usually) different panel and always a valid one.
    let other = fx.funded(fx.address_payee(), &[10_000]);
    fx.pacta().submit(&other, &0, &h32(&fx.env, 113));
    fx.pacta().dispute(&fx.payer, &other, &0, &h32(&fx.env, 114));
    let other_panel = fx.panel(other, 0);
    assert_eq!(other_panel.len(), JUROR_COUNT);
    for juror in other_panel.iter() {
        assert!(fx.pacta().get_jurors().contains(juror));
    }
}

#[test]
fn dispute_after_the_approval_window_fails() {
    let fx = Fx::new();
    fx.juror();
    fx.juror();
    fx.juror();
    let id = fx.funded(fx.address_payee(), &[10_000]);
    let submitted = fx.ledger();
    fx.pacta().submit(&id, &0, &h32(&fx.env, 121));
    fx.set_ledger(submitted + APPROVAL_WINDOW);
    assert!(matches!(
        fx.pacta().try_dispute(&fx.payer, &id, &0, &h32(&fx.env, 122)),
        Err(Ok(Error::WindowClosed))
    ));
}

#[test]
fn dispute_requires_a_submitted_milestone() {
    let fx = Fx::new();
    fx.juror();
    fx.juror();
    fx.juror();
    let id = fx.funded(fx.address_payee(), &[10_000]);
    assert!(matches!(
        fx.pacta().try_dispute(&fx.payer, &id, &0, &h32(&fx.env, 131)),
        Err(Ok(Error::WrongState))
    ));
}


#[test]
fn payee_can_open_a_dispute() {
    let fx = Fx::new();
    fx.juror();
    fx.juror();
    fx.juror();
    let pacta = fx.pacta();
    let id = fx.funded(fx.address_payee(), &[10_000]);
    pacta.submit(&id, &0, &h32(&fx.env, 141));
    // the worker never has to wait for the client: they can put the milestone to
    // a jury themselves while the approval window is open
    pacta.dispute(&fx.payee, &id, &0, &h32(&fx.env, 142));
    let auths = fx.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, fx.payee);
    assert_eq!(fx.panel(id, 0).len(), JUROR_COUNT);
    assert_eq!(fx.state(id, 0), MilestoneState::Disputed(200));
}

#[test]
fn a_stranger_cannot_open_a_dispute() {
    let fx = Fx::new();
    fx.juror();
    fx.juror();
    fx.juror();
    let pacta = fx.pacta();
    let id = fx.funded(fx.address_payee(), &[10_000]);
    pacta.submit(&id, &0, &h32(&fx.env, 143));
    let stranger = fx.actor();

    // a stranger who does sign is refused by the role check
    assert!(matches!(
        pacta.try_dispute(&stranger, &id, &0, &h32(&fx.env, 144)),
        Err(Ok(Error::NotPayee))
    ));

    // a stranger whose signature is not on the call fails the auth check first
    let args: Vec<Val> = Vec::from_array(
        &fx.env,
        [
            stranger.clone().into_val(&fx.env),
            id.into_val(&fx.env),
            0u32.into_val(&fx.env),
            h32(&fx.env, 145).into_val(&fx.env),
        ],
    );
    fx.env.mock_auths(&[MockAuth {
        address: &fx.payer,
        invoke: &MockAuthInvoke {
            contract: &fx.contract,
            fn_name: "dispute",
            args,
            sub_invokes: &[],
        },
    }]);
    assert!(pacta
        .try_dispute(&stranger, &id, &0, &h32(&fx.env, 145))
        .is_err());
    assert_eq!(
        fx.state(id, 0),
        MilestoneState::Submitted(
            h32(&fx.env, 143),
            fx.ledger(),
            fx.ledger() + APPROVAL_WINDOW
        )
    );
}

#[test]
fn a_claim_link_escrow_refuses_a_payee_dispute() {
    let fx = Fx::new();
    fx.juror();
    fx.juror();
    fx.juror();
    let pacta = fx.pacta();
    let secret = h32(&fx.env, 146);
    let claim = Payee::Claim(sha(&fx.env, &secret.to_array()));
    let id = fx.funded(claim, &[10_000]);
    pacta.submit(&id, &0, &h32(&fx.env, 147));
    // a Claim payee is a hash with no signer, so the link holder cannot dispute
    let link_holder = fx.actor();
    assert!(matches!(
        pacta.try_dispute(&link_holder, &id, &0, &h32(&fx.env, 148)),
        Err(Ok(Error::NotClient))
    ));
    assert_eq!(
        fx.state(id, 0),
        MilestoneState::Submitted(
            h32(&fx.env, 147),
            fx.ledger(),
            fx.ledger() + APPROVAL_WINDOW
        )
    );
    // the client is the only caller on a claim-link escrow
    pacta.dispute(&fx.payer, &id, &0, &h32(&fx.env, 149));
    assert_eq!(fx.state(id, 0), MilestoneState::Disputed(200));
}

// ---------------------------------------------------------------- votes

#[test]
fn settle_early_on_two_agreeing_reveals() {
    let fx = Fx::new();
    fx.juror();
    fx.juror();
    fx.juror();
    let (id, panel) = fx.disputed(10_000);
    let first = panel.get(0).unwrap();
    let second = panel.get(1).unwrap();
    let saboteur = panel.get(2).unwrap();

    fx.vote(id, &first, Verdict::Release, &h32(&fx.env, 1));
    assert!(matches!(
        fx.pacta().try_settle(&id, &0),
        Err(Ok(Error::WindowOpen))
    ));
    fx.vote(id, &second, Verdict::Release, &h32(&fx.env, 2));
    let dispute = fx.pacta().get_dispute(&id, &0).unwrap();
    assert_eq!(dispute.votes_committed, 2);
    assert_eq!(dispute.votes_revealed, 2);

    let treasury_before = fx.balance(&fx.treasury);
    fx.pacta().settle(&id, &0);
    // amount 10_000, platform fee 250, juror fee 200 -> payee 9_550
    assert_eq!(fx.state(id, 0), MilestoneState::Settled(9_550, 0));
    assert_eq!(fx.balance(&fx.payee), START_BALANCE + 9_550);
    // juror fee split evenly between the two revealers
    assert_eq!(fx.balance(&first), START_BALANCE - JUROR_STAKE + 100);
    assert_eq!(fx.balance(&second), START_BALANCE - JUROR_STAKE + 100);
    // the silent juror is slashed to the treasury, plus the platform fee
    assert_eq!(fx.balance(&saboteur), START_BALANCE - JUROR_STAKE);
    assert_eq!(treasury_before, 0);
    assert_eq!(fx.balance(&fx.treasury), 250 + JUROR_STAKE);
    assert_eq!(fx.pacta().get_jurors().len(), 2);
    assert!(!fx.pacta().get_jurors().contains(saboteur.clone()));
    assert_eq!(fx.pacta().get_dispute(&id, &0).unwrap().verdict,
        Resolution::Release);
    assert_eq!(fx.pacta().get_stats().settled, 1);
    assert_eq!(fx.pacta().get_escrow(&id).status, EscrowStatus::Completed);
    // the two revealing jurors' stakes stay locked in the contract
    assert_eq!(fx.balance(&fx.contract), 2 * JUROR_STAKE);

    assert!(matches!(
        fx.pacta().try_settle(&id, &0),
        Err(Ok(Error::WrongState))
    ));
}

#[test]
fn a_committed_juror_keeps_their_stake_on_an_early_settle() {
    let fx = Fx::new();
    fx.juror();
    fx.juror();
    fx.juror();
    let (id, panel) = fx.disputed(10_000);
    let first = panel.get(0).unwrap();
    let second = panel.get(1).unwrap();
    let committer = panel.get(2).unwrap();

    fx.vote(id, &first, Verdict::Release, &h32(&fx.env, 1));
    fx.vote(id, &second, Verdict::Release, &h32(&fx.env, 2));
    // committed a Refund and had not revealed when the strict majority settled
    fx.commit(id, &committer, Verdict::Refund, &h32(&fx.env, 3));

    let treasury_before = fx.balance(&fx.treasury);
    fx.pacta().settle(&id, &0);
    assert_eq!(fx.state(id, 0), MilestoneState::Settled(9_550, 0));
    assert_eq!(fx.balance(&committer), START_BALANCE - JUROR_STAKE);
    assert_eq!(fx.balance(&first), START_BALANCE - JUROR_STAKE + 100);
    assert_eq!(fx.balance(&second), START_BALANCE - JUROR_STAKE + 100);
    // only the platform fee reaches the treasury: the commitment spared the stake
    assert_eq!(fx.balance(&fx.treasury), treasury_before + 250);
    assert_eq!(treasury_before, 0);
    assert_eq!(fx.pacta().get_jurors().len(), 3);
    assert!(fx.pacta().get_jurors().contains(committer.clone()));
    assert_eq!(fx.balance(&fx.contract), 3 * JUROR_STAKE);
    fx.assert_invariant(&[id], "early settle spares a committer");
}

#[test]
fn vote_window_settle_with_one_reveal_is_a_split() {
    let fx = Fx::new();
    fx.juror();
    fx.juror();
    fx.juror();
    let (id, panel) = fx.disputed(10_000);
    let honest = panel.get(0).unwrap();
    let quiet_a = panel.get(1).unwrap();
    let quiet_b = panel.get(2).unwrap();

    fx.vote(id, &honest, Verdict::Release, &h32(&fx.env, 3));
    fx.commit(id, &quiet_a, Verdict::Refund, &h32(&fx.env, 4));
    fx.commit(id, &quiet_b, Verdict::Split, &h32(&fx.env, 5));

    assert!(matches!(
        fx.pacta().try_settle(&id, &0),
        Err(Ok(Error::WindowOpen))
    ));
    let opened = fx.pacta().get_dispute(&id, &0).unwrap().opened_ledger;
    fx.set_ledger(opened + VOTE_WINDOW);
    let payer_before = fx.balance(&fx.payer);
    fx.pacta().settle(&id, &0);

    // pool 9_800, payee half 4_900, fee on the half 122 -> payee 4_778, client 4_900
    assert_eq!(fx.state(id, 0), MilestoneState::Settled(4_778, 4_900));
    assert_eq!(fx.balance(&fx.payee), START_BALANCE + 4_778);
    assert_eq!(fx.balance(&fx.payer), payer_before + 4_900);
    // the lone revealer takes the whole juror fee and keeps the stake; the two
    // jurors who committed but did not reveal keep their stakes and earn nothing
    assert_eq!(fx.balance(&honest), START_BALANCE - JUROR_STAKE + 200);
    assert_eq!(fx.balance(&quiet_a), START_BALANCE - JUROR_STAKE);
    assert_eq!(fx.balance(&quiet_b), START_BALANCE - JUROR_STAKE);
    assert_eq!(fx.balance(&fx.treasury), 122);
    assert_eq!(fx.pacta().get_jurors().len(), 3);
    assert!(fx.pacta().get_jurors().contains(honest));
    assert_eq!(
        fx.pacta().get_dispute(&id, &0).unwrap().verdict,
        Resolution::Split
    );
    assert_eq!(fx.balance(&fx.contract), 3 * JUROR_STAKE);
}

#[test]
fn refund_verdict_pays_the_client_without_a_platform_fee() {
    let fx = Fx::new();
    fx.juror();
    fx.juror();
    fx.juror();
    let (id, panel) = fx.disputed(10_000);
    let payer_before = fx.balance(&fx.payer);
    fx.vote(id, &panel.get(0).unwrap(), Verdict::Refund, &h32(&fx.env, 6));
    fx.vote(id, &panel.get(1).unwrap(), Verdict::Refund, &h32(&fx.env, 7));
    fx.pacta().settle(&id, &0);
    // amount - juror fee 200 to the client, no platform fee on refunded value
    assert_eq!(fx.state(id, 0), MilestoneState::Settled(0, 9_800));
    assert_eq!(fx.balance(&fx.payer), payer_before + 9_800);
    assert_eq!(fx.balance(&fx.treasury), JUROR_STAKE);
    assert_eq!(fx.balance(&fx.payee), START_BALANCE);
}

#[test]
fn reveal_must_match_the_commitment() {
    let fx = Fx::new();
    fx.juror();
    fx.juror();
    fx.juror();
    let (id, panel) = fx.disputed(10_000);
    let juror = panel.get(0).unwrap();
    fx.commit(id, &juror, Verdict::Release, &h32(&fx.env, 8));
    assert!(matches!(
        fx.pacta()
            .try_reveal_vote(&id, &0, &juror, &Verdict::Refund, &h32(&fx.env, 8)),
        Err(Ok(Error::BadReveal))
    ));
    // a different salt does not open the commitment either
    assert!(matches!(
        fx.pacta()
            .try_reveal_vote(&id, &0, &juror, &Verdict::Release, &h32(&fx.env, 9)),
        Err(Ok(Error::BadReveal))
    ));
    fx.reveal(id, &juror, Verdict::Release, &h32(&fx.env, 8));
    assert_eq!(fx.pacta().get_dispute(&id, &0).unwrap().votes_revealed, 1);
}

#[test]
fn commit_twice_fails_and_reveal_requires_a_commit() {
    let fx = Fx::new();
    fx.juror();
    fx.juror();
    fx.juror();
    let (id, panel) = fx.disputed(10_000);
    let juror = panel.get(0).unwrap();
    let other = panel.get(1).unwrap();
    fx.commit(id, &juror, Verdict::Release, &h32(&fx.env, 10));
    assert!(matches!(
        fx.pacta()
            .try_commit_vote(&id, &0, &juror, &commit_hash(&fx.env, Verdict::Split, &h32(&fx.env, 11))),
        Err(Ok(Error::AlreadyCommitted))
    ));
    assert!(matches!(
        fx.pacta()
            .try_reveal_vote(&id, &0, &other, &Verdict::Release, &h32(&fx.env, 10)),
        Err(Ok(Error::NotCommitted))
    ));
    fx.reveal(id, &juror, Verdict::Release, &h32(&fx.env, 10));
    assert!(matches!(
        fx.pacta()
            .try_reveal_vote(&id, &0, &juror, &Verdict::Release, &h32(&fx.env, 10)),
        Err(Ok(Error::WrongState))
    ));
}

#[test]
fn only_assigned_jurors_vote() {
    let fx = Fx::new();
    for _ in 0..6 {
        fx.juror();
    }
    let (id, panel) = fx.disputed(10_000);
    let outsider = fx
        .pacta()
        .get_jurors()
        .iter()
        .find(|juror| !panel.contains(juror.clone()))
        .unwrap();
    assert!(matches!(
        fx.pacta().try_commit_vote(
            &id,
            &0,
            &outsider,
            &commit_hash(&fx.env, Verdict::Release, &h32(&fx.env, 12))
        ),
        Err(Ok(Error::NotAssigned))
    ));
    assert!(matches!(
        fx.pacta()
            .try_reveal_vote(&id, &0, &outsider, &Verdict::Release, &h32(&fx.env, 12)),
        Err(Ok(Error::NotAssigned))
    ));
}

#[test]
fn commit_after_the_vote_window_fails() {
    let fx = Fx::new();
    fx.juror();
    fx.juror();
    fx.juror();
    let (id, panel) = fx.disputed(10_000);
    let opened = fx.pacta().get_dispute(&id, &0).unwrap().opened_ledger;
    fx.set_ledger(opened + VOTE_WINDOW);
    assert!(matches!(
        fx.pacta().try_commit_vote(
            &id,
            &0,
            &panel.get(0).unwrap(),
            &commit_hash(&fx.env, Verdict::Release, &h32(&fx.env, 13))
        ),
        Err(Ok(Error::WindowClosed))
    ));
}

#[test]
fn settle_before_a_dispute_fails() {
    let fx = Fx::new();
    let id = fx.funded(fx.address_payee(), &[10_000]);
    assert!(matches!(
        fx.pacta().try_settle(&id, &0),
        Err(Ok(Error::WrongState))
    ));
}

// ---------------------------------------------------------------- claim links

#[test]
fn claim_link_pays_once() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let secret = h32(&fx.env, 21);
    let claim = Payee::Claim(sha(&fx.env, &secret.to_array()));
    let id = fx.funded(claim, &[5_000]);
    pacta.submit(&id, &0, &h32(&fx.env, 22));
    pacta.approve(&id, &0);
    // value is still in the contract while the link is unredeemed
    assert_eq!(fx.balance(&fx.contract), 5_000);
    assert_eq!(fx.held(id, 0), (5_000, false));

    let dest = fx.actor();
    fx.commit_claim(id, 0, &secret, &dest);
    pacta.claim(&id, &0, &secret, &dest);
    assert_eq!(fx.balance(&dest), START_BALANCE + 4_875);
    assert_eq!(fx.held(id, 0), (5_000, true));
    assert_eq!(fx.balance(&fx.contract), 0);
    assert!(matches!(
        pacta.try_claim(&id, &0, &secret, &dest),
        Err(Ok(Error::AlreadyClaimed))
    ));
}

#[test]
fn claim_with_a_wrong_secret_fails() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let secret = h32(&fx.env, 23);
    let claim = Payee::Claim(sha(&fx.env, &secret.to_array()));
    let id = fx.funded(claim, &[5_000]);
    pacta.submit(&id, &0, &h32(&fx.env, 24));
    pacta.approve(&id, &0);
    let dest = fx.actor();
    fx.commit_claim(id, 0, &secret, &dest);
    assert!(matches!(
        pacta.try_claim(&id, &0, &h32(&fx.env, 25), &dest),
        Err(Ok(Error::BadSecret))
    ));
    assert_eq!(fx.balance(&fx.contract), 5_000);
}

#[test]
fn claim_on_an_address_payee_fails() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let id = fx.funded(fx.address_payee(), &[5_000]);
    pacta.submit(&id, &0, &h32(&fx.env, 26));
    pacta.approve(&id, &0);
    let dest = fx.actor();
    assert!(matches!(
        pacta.try_claim(&id, &0, &h32(&fx.env, 27), &dest),
        Err(Ok(Error::NotPayee))
    ));
}

#[test]
fn claim_link_expires() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let secret = h32(&fx.env, 31);
    let claim = Payee::Claim(sha(&fx.env, &secret.to_array()));
    let id = fx.funded(claim, &[5_000]);
    pacta.submit(&id, &0, &h32(&fx.env, 32));
    pacta.approve(&id, &0);
    let dest = fx.actor();
    let released = fx.ledger();
    fx.commit_claim(id, 0, &secret, &dest);
    fx.set_ledger(released + CLAIM_EXPIRY);
    assert!(matches!(
        pacta.try_claim(&id, &0, &secret, &dest),
        Err(Ok(Error::ClaimExpired))
    ));
}

#[test]
fn claim_commit_then_reveal_pays_a_fresh_account() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let secret = h32(&fx.env, 33);
    let claim = Payee::Claim(sha(&fx.env, &secret.to_array()));
    let id = fx.funded(claim, &[5_000]);
    pacta.submit(&id, &0, &h32(&fx.env, 34));
    pacta.approve(&id, &0);
    let dest = fx.actor();
    let commit = claim_commitment(&fx.env, &secret, &dest);
    let committed = fx.ledger();
    // nobody signs either transaction: the secret is the authorisation
    fx.env.mock_auths(&[]);
    // the first transaction publishes only the binding hash
    pacta.claim_commit(&id, &0, &commit);
    // the second, a few ledgers later, publishes the secret and pays out
    fx.set_ledger(committed + 5);
    pacta.claim(&id, &0, &secret, &dest);
    assert_eq!(fx.balance(&dest), START_BALANCE + 4_875);
    assert_eq!(fx.balance(&fx.treasury), 125);
    assert_eq!(fx.balance(&fx.contract), 0);
    assert_eq!(fx.held(id, 0), (5_000, true));
    assert!(matches!(
        pacta.try_claim_commit(&id, &0, &commit),
        Err(Ok(Error::AlreadyClaimed))
    ));
}

#[test]
fn claim_without_a_commit_fails() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let secret = h32(&fx.env, 35);
    let claim = Payee::Claim(sha(&fx.env, &secret.to_array()));
    let id = fx.funded(claim, &[5_000]);
    pacta.submit(&id, &0, &h32(&fx.env, 36));
    pacta.approve(&id, &0);
    let dest = fx.actor();
    assert!(matches!(
        pacta.try_claim(&id, &0, &secret, &dest),
        Err(Ok(Error::NotCommitted))
    ));
    assert_eq!(fx.balance(&fx.contract), 5_000);

    fx.commit_claim(id, 0, &secret, &dest);
    pacta.claim(&id, &0, &secret, &dest);
    assert_eq!(fx.balance(&dest), START_BALANCE + 4_875);
}

#[test]
fn claim_to_another_destination_fails() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let secret = h32(&fx.env, 37);
    let claim = Payee::Claim(sha(&fx.env, &secret.to_array()));
    let id = fx.funded(claim, &[5_000]);
    pacta.submit(&id, &0, &h32(&fx.env, 38));
    pacta.approve(&id, &0);
    let dest = fx.actor();
    let thief = fx.actor();
    fx.commit_claim(id, 0, &secret, &dest);
    assert!(matches!(
        pacta.try_claim(&id, &0, &secret, &thief),
        Err(Ok(Error::BadSecret))
    ));
    assert_eq!(fx.balance(&thief), START_BALANCE);
    pacta.claim(&id, &0, &secret, &dest);
    assert_eq!(fx.balance(&dest), START_BALANCE + 4_875);
}

#[test]
fn a_copied_secret_cannot_be_redirected() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let secret = h32(&fx.env, 39);
    let claim = Payee::Claim(sha(&fx.env, &secret.to_array()));
    let id = fx.funded(claim, &[5_000]);
    pacta.submit(&id, &0, &h32(&fx.env, 40));
    pacta.approve(&id, &0);
    let dest = fx.actor();
    let observer = fx.actor();
    fx.commit_claim(id, 0, &secret, &dest);

    // the observer copies the revealed secret and retargets the payout; the
    // commitment binds the destination, so neither a replay nor a fresh commit
    // for the observer's account can open the link
    assert!(matches!(
        pacta.try_claim(&id, &0, &secret, &observer),
        Err(Ok(Error::BadSecret))
    ));
    let redirected = claim_commitment(&fx.env, &secret, &observer);
    assert!(matches!(
        pacta.try_claim_commit(&id, &0, &redirected),
        Err(Ok(Error::AlreadyCommitted))
    ));
    assert_eq!(fx.balance(&observer), START_BALANCE);
    pacta.claim(&id, &0, &secret, &dest);
    assert_eq!(fx.balance(&dest), START_BALANCE + 4_875);
}

/// The core regression: a junk commit that nobody can open owns the link only
/// for its own window. Once it is stale the true holder's commit takes the slot
/// and reveals inside that commit's window, so a griefer buys 30 ledgers, not
/// the link. The funds are never at risk either way: the client's
/// `reclaim_expired` still returns them after `claim_expiry`.
#[test]
fn a_stale_junk_commit_cannot_gag_the_claim_link() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let secret = h32(&fx.env, 61);
    let claim = Payee::Claim(sha(&fx.env, &secret.to_array()));
    let id = fx.funded(claim, &[5_000]);
    pacta.submit(&id, &0, &h32(&fx.env, 62));
    pacta.approve(&id, &0);
    let dest = fx.actor();
    let attacker = fx.actor();
    let released = fx.ledger();

    // nobody signs a claim commit: a griefer lands a junk hash first
    fx.env.mock_auths(&[]);
    pacta.claim_commit(&id, &0, &h32(&fx.env, 63));
    // the junk hash owns the slot for 30 ledgers, and no one can cut that short
    assert!(matches!(
        pacta.try_claim_commit(&id, &0, &claim_commitment(&fx.env, &secret, &dest)),
        Err(Ok(Error::AlreadyCommitted))
    ));
    // the window lapses; the holder's commit takes the slot and is revealed
    // inside its own 30 ledgers
    fx.set_ledger(released + 30);
    fx.commit_claim(id, 0, &secret, &dest);
    fx.set_ledger(released + 34);
    pacta.claim(&id, &0, &secret, &dest);

    assert_eq!(fx.balance(&dest), START_BALANCE + 4_875);
    assert_eq!(fx.balance(&fx.treasury), 125);
    assert_eq!(fx.balance(&attacker), START_BALANCE);
    assert_eq!(fx.balance(&fx.contract), 0);
}

#[test]
fn a_live_commit_cannot_be_overwritten() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let secret = h32(&fx.env, 43);
    let claim = Payee::Claim(sha(&fx.env, &secret.to_array()));
    let id = fx.funded(claim, &[5_000]);
    pacta.submit(&id, &0, &h32(&fx.env, 44));
    pacta.approve(&id, &0);
    let dest = fx.actor();
    let other = fx.actor();
    let committed = fx.ledger();
    fx.commit_claim(id, 0, &secret, &dest);
    let again = claim_commitment(&fx.env, &secret, &other);
    // a live commitment owns the slot, so a copied secret cannot be rebound
    assert!(matches!(
        pacta.try_claim_commit(&id, &0, &again),
        Err(Ok(Error::AlreadyCommitted))
    ));
    // and it keeps the slot for every ledger of its window
    fx.set_ledger(committed + 29);
    assert!(matches!(
        pacta.try_claim_commit(&id, &0, &again),
        Err(Ok(Error::AlreadyCommitted))
    ));
    pacta.claim(&id, &0, &secret, &dest);
    assert_eq!(fx.balance(&dest), START_BALANCE + 4_875);
}

#[test]
fn a_stale_junk_commit_does_not_block_the_client_reclaim() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let secret = h32(&fx.env, 57);
    let claim = Payee::Claim(sha(&fx.env, &secret.to_array()));
    let id = fx.funded(claim, &[5_000]);
    pacta.submit(&id, &0, &h32(&fx.env, 58));
    pacta.approve(&id, &0);
    let released = fx.ledger();
    // junk commit, then nobody ever reveals: the slot lapses and the link dies
    pacta.claim_commit(&id, &0, &h32(&fx.env, 59));
    fx.set_ledger(released + CLAIM_EXPIRY);
    pacta.reclaim_expired(&id, &0);
    assert_eq!(fx.balance(&fx.payer), START_BALANCE);
    assert_eq!(fx.balance(&fx.contract), 0);
}

#[test]
fn a_claim_revealed_after_the_commit_window_fails() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let secret = h32(&fx.env, 45);
    let claim = Payee::Claim(sha(&fx.env, &secret.to_array()));
    let id = fx.funded(claim, &[5_000]);
    pacta.submit(&id, &0, &h32(&fx.env, 46));
    pacta.approve(&id, &0);
    let dest = fx.actor();
    let committed = fx.ledger();
    fx.commit_claim(id, 0, &secret, &dest);
    fx.set_ledger(committed + 30);
    assert!(matches!(
        pacta.try_claim(&id, &0, &secret, &dest),
        Err(Ok(Error::WindowClosed))
    ));
    assert_eq!(fx.balance(&dest), START_BALANCE);

    // the value is not stranded: the client reclaims it after the expiry window
    fx.set_ledger(committed + CLAIM_EXPIRY);
    pacta.reclaim_expired(&id, &0);
    assert_eq!(fx.balance(&fx.payer), START_BALANCE);
}

#[test]
fn claim_commit_before_the_value_is_held_fails() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let secret = h32(&fx.env, 47);
    let claim = Payee::Claim(sha(&fx.env, &secret.to_array()));
    let id = fx.funded(claim, &[5_000]);
    let dest = fx.actor();
    let commit = claim_commitment(&fx.env, &secret, &dest);
    assert!(matches!(
        pacta.try_claim_commit(&id, &0, &commit),
        Err(Ok(Error::WrongState))
    ));
}

#[test]
fn claim_commit_on_an_address_payee_fails() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let id = fx.funded(fx.address_payee(), &[5_000]);
    pacta.submit(&id, &0, &h32(&fx.env, 48));
    pacta.approve(&id, &0);
    let dest = fx.actor();
    let commit = claim_commitment(&fx.env, &h32(&fx.env, 49), &dest);
    assert!(matches!(
        pacta.try_claim_commit(&id, &0, &commit),
        Err(Ok(Error::NotPayee))
    ));
}

#[test]
fn reclaim_expired_refunds_the_client() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let secret = h32(&fx.env, 41);
    let claim = Payee::Claim(sha(&fx.env, &secret.to_array()));
    let id = fx.funded(claim, &[5_000]);
    pacta.submit(&id, &0, &h32(&fx.env, 42));
    pacta.approve(&id, &0);
    let released = fx.ledger();
    let payer_before = fx.balance(&fx.payer);

    fx.set_ledger(released + CLAIM_EXPIRY - 1);
    assert!(matches!(
        pacta.try_reclaim_expired(&id, &0),
        Err(Ok(Error::WindowOpen))
    ));
    fx.set_ledger(released + CLAIM_EXPIRY);
    pacta.reclaim_expired(&id, &0);
    // the whole locked amount comes back, no platform fee on an unredeemed link
    assert_eq!(fx.balance(&fx.payer), payer_before + 5_000);
    assert_eq!(fx.balance(&fx.treasury), 0);
    assert_eq!(fx.balance(&fx.contract), 0);
    assert!(matches!(
        pacta.try_reclaim_expired(&id, &0),
        Err(Ok(Error::AlreadyClaimed))
    ));
}

#[test]
fn reclaim_is_refused_on_an_address_payee() {
    let fx = Fx::new();
    let id = fx.funded(fx.address_payee(), &[5_000]);
    assert!(matches!(
        fx.pacta().try_reclaim_expired(&id, &0),
        Err(Ok(Error::NotPayee))
    ));
}

#[test]
fn disputed_claim_escrow_settles_into_a_link() {
    let fx = Fx::new();
    fx.juror();
    fx.juror();
    fx.juror();
    let pacta = fx.pacta();
    let secret = h32(&fx.env, 51);
    let claim = Payee::Claim(sha(&fx.env, &secret.to_array()));
    let id = fx.funded(claim, &[10_000]);
    pacta.submit(&id, &0, &h32(&fx.env, 52));
    pacta.dispute(&fx.payer, &id, &0, &h32(&fx.env, 53));
    let panel = fx.panel(id, 0);
    fx.vote(id, &panel.get(0).unwrap(), Verdict::Release, &h32(&fx.env, 1));
    fx.vote(id, &panel.get(1).unwrap(), Verdict::Release, &h32(&fx.env, 2));
    pacta.settle(&id, &0);
    // held gross = amount - juror fee = 9_800, platform fee 250 taken at claim
    assert_eq!(fx.held(id, 0), (9_800, false));
    let dest = fx.actor();
    fx.commit_claim(id, 0, &secret, &dest);
    pacta.claim(&id, &0, &secret, &dest);
    assert_eq!(fx.balance(&dest), START_BALANCE + 9_550);
    assert_eq!(fx.balance(&fx.treasury), JUROR_STAKE + 250);
    assert_eq!(fx.balance(&fx.contract), 2 * JUROR_STAKE);
}

// ---------------------------------------------------------------- events

#[test]
fn each_transition_emits_its_event() {
    use crate::events::{EscrowCreated, EscrowFunded, MilestoneApproved, MilestoneSubmitted};
    use soroban_sdk::Event;

    let fx = Fx::new();
    let pacta = fx.pacta();
    let id = fx.create(fx.address_payee(), &[10_000]);
    assert_eq!(
        fx.env.events().all().filter_by_contract(&fx.contract),
        std::vec![EscrowCreated {
            id,
            client: fx.payer.clone(),
            payee: fx.address_payee(),
            total: 10_000,
            milestones: 1,
        }
        .to_xdr(&fx.env, &fx.contract)]
    );
    pacta.fund(&id);
    assert_eq!(
        fx.env.events().all().filter_by_contract(&fx.contract),
        std::vec![EscrowFunded {
            id,
            client: fx.payer.clone(),
            total: 10_000,
        }
        .to_xdr(&fx.env, &fx.contract)]
    );
    let ledger = fx.ledger();
    pacta.submit(&id, &0, &h32(&fx.env, 61));
    assert_eq!(
        fx.env.events().all().filter_by_contract(&fx.contract),
        std::vec![MilestoneSubmitted {
            id,
            index: 0,
            evidence: h32(&fx.env, 61),
            submitted_ledger: ledger,
        }
        .to_xdr(&fx.env, &fx.contract)]
    );
    pacta.approve(&id, &0);
    assert_eq!(
        fx.env.events().all().filter_by_contract(&fx.contract),
        std::vec![MilestoneApproved {
            id,
            index: 0,
            released: 9_750,
            fee: 250,
        }
        .to_xdr(&fx.env, &fx.contract)]
    );
}

// ---------------------------------------------------------------- invariant

#[test]
fn contract_balance_tracks_unreleased_value_and_stakes() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    fx.assert_invariant(&[], "start");

    // two milestone escrows
    let a = fx.funded(fx.address_payee(), &[10_000, 5_000]);
    let ids = [a];
    fx.assert_invariant(&ids, "a funded");
    assert_eq!(fx.balance(&fx.contract), 15_000);

    // a claim-link escrow
    let secret = h32(&fx.env, 71);
    let claim = Payee::Claim(sha(&fx.env, &secret.to_array()));
    let b = fx.funded(claim, &[8_000]);
    let ids = [a, b];
    fx.assert_invariant(&ids, "b funded");
    assert_eq!(fx.balance(&fx.contract), 23_000);

    // jury stakes join the balance
    fx.juror();
    fx.juror();
    fx.juror();
    fx.assert_invariant(&ids, "jurors staked");
    assert_eq!(fx.balance(&fx.contract), 23_000 + 3 * JUROR_STAKE);

    pacta.submit(&a, &0, &h32(&fx.env, 72));
    fx.assert_invariant(&ids, "a0 submitted");
    pacta.approve(&a, &0);
    fx.assert_invariant(&ids, "a0 approved");
    pacta.submit(&a, &1, &h32(&fx.env, 73));
    fx.assert_invariant(&ids, "a1 submitted");
    let submitted = fx.ledger();
    fx.set_ledger(submitted + APPROVAL_WINDOW);
    pacta.auto_approve(&a, &1);
    fx.assert_invariant(&ids, "a1 auto approved");

    pacta.submit(&b, &0, &h32(&fx.env, 74));
    fx.assert_invariant(&ids, "b0 submitted");
    pacta.approve(&b, &0);
    // the claim release is held, not paid out
    fx.assert_invariant(&ids, "b0 approved");
    assert_eq!(fx.held(b, 0).0, 8_000);
    let dest = fx.actor();
    fx.commit_claim(b, 0, &secret, &dest);
    pacta.claim(&b, &0, &secret, &dest);
    fx.assert_invariant(&ids, "b0 claimed");

    // a disputed escrow through to an early settle
    let c = fx.funded(fx.address_payee(), &[10_000]);
    let ids = [a, b, c];
    fx.assert_invariant(&ids, "c funded");
    pacta.submit(&c, &0, &h32(&fx.env, 75));
    fx.assert_invariant(&ids, "c submitted");
    pacta.dispute(&fx.payer, &c, &0, &h32(&fx.env, 76));
    fx.assert_invariant(&ids, "c disputed");
    let panel = fx.panel(c, 0);
    fx.vote(c, &panel.get(0).unwrap(), Verdict::Release, &h32(&fx.env, 1));
    fx.assert_invariant(&ids, "c vote 1");
    fx.vote(c, &panel.get(1).unwrap(), Verdict::Release, &h32(&fx.env, 2));
    fx.assert_invariant(&ids, "c vote 2");
    pacta.settle(&c, &0);
    fx.assert_invariant(&ids, "c settled");
    assert_eq!(fx.balance(&fx.contract), 2 * JUROR_STAKE);

    // cancelled escrow leaves nothing behind
    let d = fx.create(fx.address_payee(), &[3_000]);
    pacta.fund(&d);
    let ids = [a, b, c, d];
    fx.assert_invariant(&ids, "d funded");
    pacta.cancel(&d);
    fx.assert_invariant(&ids, "d cancelled");
    assert_eq!(fx.balance(&fx.contract), 2 * JUROR_STAKE);
}

#[test]
fn approval_windows_are_per_milestone() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let id = fx.funded(fx.address_payee(), &[10_000, 5_000]);

    let first_submitted = fx.ledger();
    pacta.submit(&id, &0, &h32(&fx.env, 201));
    fx.set_ledger(first_submitted + 37);
    let second_submitted = fx.ledger();
    pacta.submit(&id, &1, &h32(&fx.env, 202));

    fx.set_ledger(first_submitted + APPROVAL_WINDOW);
    pacta.auto_approve(&id, &0);
    assert_eq!(fx.state(id, 0), MilestoneState::Approved(9_750));
    assert_eq!(fx.balance(&fx.payee), START_BALANCE + 9_750);

    fx.set_ledger(second_submitted + APPROVAL_WINDOW);
    pacta.auto_approve(&id, &1);
    assert_eq!(fx.state(id, 1), MilestoneState::Approved(4_875));
    assert_eq!(fx.balance(&fx.payee), START_BALANCE + 14_625);
    assert_eq!(fx.balance(&fx.treasury), 375);
    assert_eq!(pacta.get_escrow(&id).status, EscrowStatus::Completed);
}

#[test]
fn fee_is_read_at_release_time() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let first = fx.funded(fx.address_payee(), &[10_000]);
    pacta.submit(&first, &0, &h32(&fx.env, 203));

    pacta.set_config(
        &fx.admin,
        &500,
        &JUROR_STAKE,
        &JUROR_COUNT,
        &APPROVAL_WINDOW,
        &VOTE_WINDOW,
        &CLAIM_EXPIRY,
    );
    pacta.approve(&first, &0);
    assert_eq!(fx.balance(&fx.payee), START_BALANCE + 9_500);
    assert_eq!(fx.balance(&fx.treasury), 500);

    let second = fx.funded(fx.address_payee(), &[10_000]);
    pacta.submit(&second, &0, &h32(&fx.env, 204));
    pacta.approve(&second, &0);
    assert_eq!(fx.balance(&fx.payee), START_BALANCE + 19_000);
    assert_eq!(fx.balance(&fx.treasury), 1_000);
}

#[test]
fn juror_stake_is_pulled_at_registration_time() {
    let fx = Fx::with_config(
        FEE_BPS,
        1_000,
        JUROR_COUNT,
        APPROVAL_WINDOW,
        VOTE_WINDOW,
        CLAIM_EXPIRY,
    );
    let pacta = fx.pacta();
    let first = fx.juror();
    assert_eq!(fx.balance(&first), START_BALANCE - 1_000);

    pacta.set_config(
        &fx.admin,
        &FEE_BPS,
        &2_000,
        &JUROR_COUNT,
        &APPROVAL_WINDOW,
        &VOTE_WINDOW,
        &CLAIM_EXPIRY,
    );
    let second = fx.juror();
    assert_eq!(fx.balance(&first), START_BALANCE - 1_000);
    assert_eq!(fx.balance(&second), START_BALANCE - 2_000);
    assert_eq!(fx.balance(&fx.contract), 3_000);

    pacta.unregister_juror(&first);
    assert_eq!(fx.balance(&first), START_BALANCE);
    assert_eq!(fx.balance(&fx.contract), 2_000);
}

#[test]
fn split_verdict_rounds_the_payee_half_down() {
    let fx = Fx::new();
    fx.juror();
    fx.juror();
    fx.juror();
    let (id, panel) = fx.disputed(10_001);
    let revealer = panel.get(0).unwrap();
    let quiet_a = panel.get(1).unwrap();
    let quiet_b = panel.get(2).unwrap();

    fx.vote(id, &revealer, Verdict::Release, &h32(&fx.env, 1));
    fx.commit(id, &quiet_a, Verdict::Refund, &h32(&fx.env, 2));
    fx.commit(id, &quiet_b, Verdict::Split, &h32(&fx.env, 3));
    let opened = fx.pacta().get_dispute(&id, &0).unwrap().opened_ledger;
    fx.set_ledger(opened + VOTE_WINDOW + 1);
    fx.pacta().settle(&id, &0);

    assert_eq!(fx.state(id, 0), MilestoneState::Settled(4_778, 4_901));
    assert_eq!(fx.balance(&fx.payee), START_BALANCE + 4_778);
    assert_eq!(fx.balance(&fx.payer), START_BALANCE - 5_100);
    assert_eq!(fx.balance(&revealer), START_BALANCE - JUROR_STAKE + 200);
    // both quiet jurors committed, so both keep their stake
    assert_eq!(fx.balance(&quiet_a), START_BALANCE - JUROR_STAKE);
    assert_eq!(fx.balance(&quiet_b), START_BALANCE - JUROR_STAKE);
    assert_eq!(fx.balance(&fx.treasury), 122);
    assert_eq!(fx.pacta().get_jurors().len(), 3);
    assert_eq!(fx.balance(&fx.contract), 3 * JUROR_STAKE);
}

#[test]
fn three_way_vote_after_the_vote_window_is_a_split() {
    let fx = Fx::new();
    fx.juror();
    fx.juror();
    fx.juror();
    let (id, panel) = fx.disputed(10_000);
    let first = panel.get(0).unwrap();
    let second = panel.get(1).unwrap();
    let third = panel.get(2).unwrap();

    fx.vote(id, &first, Verdict::Release, &h32(&fx.env, 4));
    fx.vote(id, &second, Verdict::Refund, &h32(&fx.env, 5));
    fx.vote(id, &third, Verdict::Split, &h32(&fx.env, 6));
    assert!(matches!(
        fx.pacta().try_settle(&id, &0),
        Err(Ok(Error::WindowOpen))
    ));

    let opened = fx.pacta().get_dispute(&id, &0).unwrap().opened_ledger;
    fx.set_ledger(opened + VOTE_WINDOW);
    fx.pacta().settle(&id, &0);

    assert_eq!(
        fx.pacta().get_dispute(&id, &0).unwrap().verdict,
        Resolution::Split
    );
    assert_eq!(fx.state(id, 0), MilestoneState::Settled(4_778, 4_900));
    assert_eq!(fx.balance(&fx.payee), START_BALANCE + 4_778);
    assert_eq!(fx.balance(&fx.payer), START_BALANCE - 5_100);
    assert_eq!(fx.balance(&first), START_BALANCE - JUROR_STAKE + 68);
    assert_eq!(fx.balance(&second), START_BALANCE - JUROR_STAKE + 66);
    assert_eq!(fx.balance(&third), START_BALANCE - JUROR_STAKE + 66);
    assert_eq!(fx.balance(&fx.treasury), 122);
}

#[test]
fn evidence_hash_is_stored_verbatim() {
    let fx = Fx::new();
    let mut bytes = [0u8; 32];
    for (index, byte) in bytes.iter_mut().enumerate() {
        *byte = (index as u8) * 3 + 1;
    }
    let evidence = BytesN::from_array(&fx.env, &bytes);
    let id = fx.funded(fx.address_payee(), &[10_000]);
    let submitted = fx.ledger();
    fx.pacta().submit(&id, &0, &evidence);
    assert_eq!(
        fx.state(id, 0),
        MilestoneState::Submitted(evidence, submitted, submitted + APPROVAL_WINDOW)
    );
}

#[test]
fn slashing_empties_the_jury_pool() {
    let fx = Fx::new();
    fx.juror();
    fx.juror();
    fx.juror();
    let (id, panel) = fx.disputed(10_000);
    let revealer = panel.get(0).unwrap();

    fx.vote(id, &revealer, Verdict::Release, &h32(&fx.env, 7));
    let opened = fx.pacta().get_dispute(&id, &0).unwrap().opened_ledger;
    fx.set_ledger(opened + VOTE_WINDOW);
    fx.pacta().settle(&id, &0);

    assert_eq!(fx.pacta().get_jurors().len(), 1);
    assert_eq!(fx.pacta().get_jurors().get(0).unwrap(), revealer);

    let next = fx.funded(fx.address_payee(), &[10_000]);
    fx.pacta().submit(&next, &0, &h32(&fx.env, 205));
    assert!(matches!(
        fx.pacta().try_dispute(&fx.payer, &next, &0, &h32(&fx.env, 206)),
        Err(Ok(Error::NoJurors))
    ));
}

#[test]
fn approved_milestone_cannot_be_disputed() {
    let fx = Fx::new();
    fx.juror();
    fx.juror();
    fx.juror();
    let pacta = fx.pacta();
    let id = fx.funded(fx.address_payee(), &[10_000]);
    pacta.submit(&id, &0, &h32(&fx.env, 207));
    pacta.approve(&id, &0);

    assert!(matches!(
        pacta.try_dispute(&fx.payer, &id, &0, &h32(&fx.env, 208)),
        Err(Ok(Error::WrongState))
    ));
    assert!(matches!(
        pacta.try_approve(&id, &0),
        Err(Ok(Error::WrongState))
    ));
}

#[test]
fn claim_escrow_refund_after_a_dispute_settles_into_the_link() {
    let fx = Fx::new();
    fx.juror();
    fx.juror();
    fx.juror();
    let pacta = fx.pacta();
    let secret = h32(&fx.env, 62);
    let claim = Payee::Claim(sha(&fx.env, &secret.to_array()));
    let id = fx.funded(claim, &[10_000]);
    pacta.submit(&id, &0, &h32(&fx.env, 209));
    pacta.dispute(&fx.payer, &id, &0, &h32(&fx.env, 210));
    let panel = fx.panel(id, 0);
    let first = panel.get(0).unwrap();
    let second = panel.get(1).unwrap();
    let quiet = panel.get(2).unwrap();

    fx.vote(id, &first, Verdict::Release, &h32(&fx.env, 8));
    fx.vote(id, &second, Verdict::Release, &h32(&fx.env, 9));
    let released = fx.ledger();
    pacta.settle(&id, &0);
    assert_eq!(fx.held(id, 0), (9_800, false));

    fx.set_ledger(released + CLAIM_EXPIRY);
    pacta.reclaim_expired(&id, &0);
    assert_eq!(fx.balance(&fx.payer), START_BALANCE - 200);
    assert_eq!(fx.balance(&fx.treasury), JUROR_STAKE);
    assert_eq!(fx.balance(&first), START_BALANCE - JUROR_STAKE + 100);
    assert_eq!(fx.balance(&second), START_BALANCE - JUROR_STAKE + 100);
    assert_eq!(fx.balance(&quiet), START_BALANCE - JUROR_STAKE);
    assert_eq!(fx.balance(&fx.contract), 2 * JUROR_STAKE);

    let dest = fx.actor();
    assert!(matches!(
        pacta.try_claim(&id, &0, &secret, &dest),
        Err(Ok(Error::AlreadyClaimed))
    ));
    assert_eq!(fx.balance(&dest), START_BALANCE);
}

#[test]
fn config_windows_are_enforced_after_an_update() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    pacta.set_config(
        &fx.admin,
        &FEE_BPS,
        &JUROR_STAKE,
        &JUROR_COUNT,
        &10,
        &VOTE_WINDOW,
        &CLAIM_EXPIRY,
    );
    let id = fx.funded(fx.address_payee(), &[10_000]);
    let submitted = fx.ledger();
    pacta.submit(&id, &0, &h32(&fx.env, 211));

    fx.set_ledger(submitted + 9);
    assert!(matches!(
        pacta.try_auto_approve(&id, &0),
        Err(Ok(Error::WindowOpen))
    ));
    fx.set_ledger(submitted + 10);
    pacta.auto_approve(&id, &0);
    assert_eq!(fx.state(id, 0), MilestoneState::Approved(9_750));
}

#[test]
fn a_juror_on_two_panels_is_slashed_once_for_one_stake() {
    let fx = Fx::new();
    fx.juror();
    fx.juror();
    fx.juror();
    let (first, panel) = fx.disputed(10_000);
    let second = fx.funded(fx.address_payee(), &[10_000]);
    fx.pacta().submit(&second, &0, &h32(&fx.env, 30));
    fx.pacta().dispute(&fx.payer, &second, &0, &h32(&fx.env, 31));

    let honest = panel.get(0).unwrap();
    let quiet = panel.get(1).unwrap();
    let other = panel.get(2).unwrap();
    fx.vote(first, &honest, Verdict::Release, &h32(&fx.env, 1));
    fx.vote(second, &honest, Verdict::Release, &h32(&fx.env, 2));

    let opened = fx.pacta().get_dispute(&first, &0).unwrap().opened_ledger;
    fx.set_ledger(opened + VOTE_WINDOW);
    fx.pacta().settle(&first, &0);
    fx.pacta().settle(&second, &0);

    // two splashes of 122 plus one stake each from the quiet jurors, once
    assert_eq!(fx.balance(&fx.treasury), 2 * JUROR_STAKE + 2 * 122);
    assert_eq!(fx.balance(&quiet), START_BALANCE - JUROR_STAKE);
    assert_eq!(fx.balance(&other), START_BALANCE - JUROR_STAKE);
    assert_eq!(fx.balance(&honest), START_BALANCE - JUROR_STAKE + 400);
    assert_eq!(fx.pacta().get_jurors().len(), 1);
    assert_eq!(fx.balance(&fx.contract), JUROR_STAKE);
    let ids = [first, second];
    fx.assert_invariant(&ids, "two panels settled");
}

#[test]
fn writes_extend_persistent_entries_to_the_maximum_ttl() {
    use soroban_sdk::testutils::storage::Persistent as _;

    let fx = Fx::new();
    fx.juror();
    fx.juror();
    fx.juror();
    let (id, panel) = fx.disputed(10_000);
    let first = panel.get(0).unwrap();
    let second = panel.get(1).unwrap();
    fx.vote(id, &first, Verdict::Release, &h32(&fx.env, 1));
    fx.vote(id, &second, Verdict::Release, &h32(&fx.env, 2));
    fx.pacta().settle(&id, &0);

    let env = &fx.env;
    let max = env
        .ledger()
        .max_live_until_ledger()
        .saturating_sub(env.ledger().sequence());
    assert!(max > TTL_EXTEND, "the test ledger allows only {max} ledgers");
    env.as_contract(&fx.contract, || {
        let escrow = env.storage().persistent().get_ttl(&DataKey::Escrow(id));
        let dispute = env.storage().persistent().get_ttl(&DataKey::Dispute(id, 0));
        let stake = env.storage().persistent().get_ttl(&DataKey::Stake(first.clone()));
        let jurors = env.storage().persistent().get_ttl(&DataKey::Jurors);
        let counter = env.storage().persistent().get_ttl(&DataKey::EscrowCounter);
        assert_eq!(escrow, max, "escrow entry");
        assert_eq!(dispute, max, "dispute entry");
        assert_eq!(stake, max, "juror stake entry");
        assert_eq!(jurors, max, "juror registry entry");
        assert_eq!(counter, max, "escrow counter entry");
    });
}

#[test]
fn slashing_takes_the_stake_each_juror_actually_paid() {
    let fx = Fx::new();
    let early = fx.juror();
    fx.pacta().set_config(
        &fx.admin,
        &FEE_BPS,
        &2_000,
        &JUROR_COUNT,
        &APPROVAL_WINDOW,
        &VOTE_WINDOW,
        &CLAIM_EXPIRY,
    );
    fx.juror();
    fx.juror();

    let (id, _panel) = fx.disputed(10_000);
    let opened = fx.pacta().get_dispute(&id, &0).unwrap().opened_ledger;
    fx.set_ledger(opened + VOTE_WINDOW);
    fx.pacta().settle(&id, &0);

    // nobody revealed: split, and the juror fee falls to the treasury
    assert_eq!(fx.state(id, 0), MilestoneState::Settled(4_778, 4_900));
    // 1_000 + 2_000 + 2_000 staked, plus the 200 juror fee and the 122 platform fee
    assert_eq!(fx.balance(&fx.treasury), 5_000 + 200 + 122);
    assert_eq!(fx.balance(&early), START_BALANCE - 1_000);
    assert_eq!(fx.pacta().get_jurors().len(), 0);
    assert_eq!(fx.balance(&fx.contract), 0);
    let ids = [id];
    fx.assert_invariant(&ids, "mixed stakes slashed");
}

// ---------------------------------------------------------------- contract v4

#[contracttype]
#[derive(Clone)]
pub enum ProbeKey {
    Enabled,
    Transfers,
}

/// A scripted asset that records each transfer and emits an asset event, so the
/// test can assert the contract's terminal state and event are written before
/// the transfer legs run. Soroban forbids re-entering the active contract, so a
/// callback probe cannot read Pacta's state; the event log is the ordering trace.
#[contract]
pub struct ProbeAsset;

#[contractimpl]
impl ProbeAsset {
    pub fn enable(env: Env) {
        env.storage().instance().set(&ProbeKey::Enabled, &true);
        env.storage().instance().set(&ProbeKey::Transfers, &0u32);
    }

    pub fn transfers(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&ProbeKey::Transfers)
            .unwrap_or(0)
    }

    #[allow(deprecated)]
    pub fn transfer(env: Env, _from: Address, _to: Address, _amount: i128) {
        let enabled: bool = env
            .storage()
            .instance()
            .get(&ProbeKey::Enabled)
            .unwrap_or(false);
        if !enabled {
            return;
        }
        let count: u32 = env
            .storage()
            .instance()
            .get(&ProbeKey::Transfers)
            .unwrap_or(0);
        env.storage()
            .instance()
            .set(&ProbeKey::Transfers, &(count + 1));
        env.events()
            .publish((Symbol::new(&env, "asset_transfer"),), 0u32);
    }
}

struct ProbeFx {
    env: Env,
    contract: Address,
    asset: Address,
    client: Address,
    payee: Address,
}

impl ProbeFx {
    fn new() -> ProbeFx {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_sequence_number(START_LEDGER);
        let admin = Address::generate(&env);
        let treasury = Address::generate(&env);
        let asset = env.register(ProbeAsset, ());
        let contract = env.register(
            Pacta,
            (
                &admin,
                &asset,
                &treasury,
                FEE_BPS,
                JUROR_STAKE,
                JUROR_COUNT,
                APPROVAL_WINDOW,
                VOTE_WINDOW,
                CLAIM_EXPIRY,
            ),
        );
        let client = Address::generate(&env);
        let payee = Address::generate(&env);
        ProbeFx {
            env,
            contract,
            asset,
            client,
            payee,
        }
    }

    fn pacta(&self) -> PactaClient<'_> {
        PactaClient::new(&self.env, &self.contract)
    }

    fn probe(&self) -> ProbeAssetClient<'_> {
        ProbeAssetClient::new(&self.env, &self.asset)
    }

    fn amounts(&self, amounts: &[i128]) -> Vec<i128> {
        let mut out = Vec::new(&self.env);
        for amount in amounts {
            out.push_back(*amount);
        }
        out
    }

    fn funded(&self, amounts: &[i128]) -> u64 {
        let id = self.pacta().create_escrow(
            &self.client,
            &Payee::Address(self.payee.clone()),
            &self.amounts(amounts),
        );
        self.pacta().fund(&id);
        id
    }
}

#[test]
fn approve_persists_state_before_transfer() {
    use crate::events::MilestoneApproved;
    use soroban_sdk::Event;

    let fx = ProbeFx::new();
    let id = fx.funded(&[10_000]);
    fx.pacta().submit(&id, &0, &h32(&fx.env, 1));
    fx.probe().enable();
    let before = fx.env.events().all().events().len();
    fx.pacta().approve(&id, &0);
    let events = fx.env.events().all();
    let new_events = &events.events()[before..];
    let expected = MilestoneApproved {
        id,
        index: 0,
        released: 9_750,
        fee: 250,
    }
    .to_xdr(&fx.env, &fx.contract);
    assert_eq!(new_events[0], expected);
    let transfers = fx.probe().transfers();
    assert_eq!(transfers, 2);
    assert_eq!(new_events.len(), 1 + transfers as usize);
    assert_eq!(
        fx.pacta().get_escrow(&id).milestones.get(0).unwrap().state,
        MilestoneState::Approved(9_750)
    );
}

#[test]
fn auto_approve_persists_state_before_transfer() {
    use crate::events::MilestoneAutoApproved;
    use soroban_sdk::Event;

    let fx = ProbeFx::new();
    let id = fx.funded(&[10_000]);
    let submitted = fx.env.ledger().sequence();
    fx.pacta().submit(&id, &0, &h32(&fx.env, 2));
    fx.env
        .ledger()
        .set_sequence_number(submitted + APPROVAL_WINDOW);
    fx.probe().enable();
    let before = fx.env.events().all().events().len();
    fx.pacta().auto_approve(&id, &0);
    let events = fx.env.events().all();
    let new_events = &events.events()[before..];
    let expected = MilestoneAutoApproved {
        id,
        index: 0,
        released: 9_750,
        fee: 250,
    }
    .to_xdr(&fx.env, &fx.contract);
    assert_eq!(new_events[0], expected);
    let transfers = fx.probe().transfers();
    assert_eq!(transfers, 2);
    assert_eq!(new_events.len(), 1 + transfers as usize);
    assert_eq!(
        fx.pacta().get_escrow(&id).milestones.get(0).unwrap().state,
        MilestoneState::Approved(9_750)
    );
}

#[test]
fn settle_persists_state_and_verdict_before_transfer() {
    use crate::events::MilestoneSettled;
    use soroban_sdk::Event;

    let fx = ProbeFx::new();
    for _ in 0..3 {
        let juror = Address::generate(&fx.env);
        fx.pacta().register_juror(&juror);
    }
    let id = fx.funded(&[10_000]);
    fx.pacta().submit(&id, &0, &h32(&fx.env, 3));
    fx.pacta().dispute(&fx.client, &id, &0, &h32(&fx.env, 4));
    let panel = fx.pacta().get_dispute(&id, &0).unwrap().jurors;
    for i in 0..2 {
        let juror = panel.get(i).unwrap();
        let salt = h32(&fx.env, 5 + i as u8);
        let commit = commit_hash(&fx.env, Verdict::Release, &salt);
        fx.pacta().commit_vote(&id, &0, &juror, &commit);
        fx.pacta()
            .reveal_vote(&id, &0, &juror, &Verdict::Release, &salt);
    }
    fx.probe().enable();
    let before = fx.env.events().all().events().len();
    fx.pacta().settle(&id, &0);
    let events = fx.env.events().all();
    let new_events = &events.events()[before..];
    let expected = MilestoneSettled {
        id,
        index: 0,
        verdict: Verdict::Release,
        to_payee: 9_550,
        to_client: 0,
        juror_fee: 200,
        slashed: 1,
    }
    .to_xdr(&fx.env, &fx.contract);
    assert_eq!(new_events[0], expected);
    let transfers = fx.probe().transfers();
    assert_eq!(transfers, 5);
    assert_eq!(new_events.len(), 1 + transfers as usize);
    assert_eq!(
        fx.pacta().get_dispute(&id, &0).unwrap().verdict,
        Resolution::Release
    );
    assert_eq!(
        fx.pacta().get_escrow(&id).milestones.get(0).unwrap().state,
        MilestoneState::Settled(9_550, 0)
    );
}

#[test]
fn set_config_does_not_move_in_flight_approval_deadline() {
    let fx = Fx::new();
    for _ in 0..3 {
        fx.juror();
    }
    let pacta = fx.pacta();
    let id = fx.funded(fx.address_payee(), &[10_000, 10_000]);
    let submitted = fx.ledger();
    pacta.submit(&id, &0, &h32(&fx.env, 220));
    pacta.submit(&id, &1, &h32(&fx.env, 221));
    let deadline = submitted + APPROVAL_WINDOW;
    assert_eq!(
        fx.state(id, 0),
        MilestoneState::Submitted(h32(&fx.env, 220), submitted, deadline)
    );

    pacta.set_config(
        &fx.admin,
        &FEE_BPS,
        &JUROR_STAKE,
        &JUROR_COUNT,
        &1,
        &1,
        &1,
    );
    assert_eq!(
        fx.state(id, 0),
        MilestoneState::Submitted(h32(&fx.env, 220), submitted, deadline)
    );

    fx.set_ledger(submitted + 1);
    assert!(matches!(
        pacta.try_auto_approve(&id, &0),
        Err(Ok(Error::WindowOpen))
    ));
    // the short approval window does not close the dispute window early
    pacta.dispute(&fx.payer, &id, &1, &h32(&fx.env, 222));
    assert_eq!(fx.state(id, 1), MilestoneState::Disputed(200));
    assert_eq!(
        pacta.get_dispute(&id, &1).unwrap().vote_deadline,
        submitted + 1 + 1
    );

    fx.set_ledger(deadline - 1);
    assert!(matches!(
        pacta.try_auto_approve(&id, &0),
        Err(Ok(Error::WindowOpen))
    ));
    fx.set_ledger(deadline);
    pacta.auto_approve(&id, &0);
    assert_eq!(fx.state(id, 0), MilestoneState::Approved(9_750));
}

#[test]
fn set_config_does_not_move_in_flight_vote_deadline() {
    let fx = Fx::new();
    for _ in 0..3 {
        fx.juror();
    }
    let (id, panel) = fx.disputed(10_000);
    let pacta = fx.pacta();
    let opened = pacta.get_dispute(&id, &0).unwrap().opened_ledger;
    let deadline = opened + VOTE_WINDOW;
    assert_eq!(
        pacta.get_dispute(&id, &0).unwrap().vote_deadline,
        deadline
    );

    pacta.set_config(
        &fx.admin,
        &FEE_BPS,
        &JUROR_STAKE,
        &JUROR_COUNT,
        &1,
        &1,
        &1,
    );
    assert_eq!(
        pacta.get_dispute(&id, &0).unwrap().vote_deadline,
        deadline
    );

    fx.set_ledger(opened + 1);
    fx.vote(id, &panel.get(0).unwrap(), Verdict::Release, &h32(&fx.env, 1));
    assert!(matches!(
        pacta.try_settle(&id, &0),
        Err(Ok(Error::WindowOpen))
    ));
    fx.set_ledger(deadline - 1);
    assert!(matches!(
        pacta.try_settle(&id, &0),
        Err(Ok(Error::WindowOpen))
    ));
    fx.set_ledger(deadline);
    let late_commit = commit_hash(&fx.env, Verdict::Release, &h32(&fx.env, 2));
    assert!(matches!(
        pacta.try_commit_vote(&id, &0, &panel.get(1).unwrap(), &late_commit),
        Err(Ok(Error::WindowClosed))
    ));
    pacta.settle(&id, &0);
    assert_eq!(
        pacta.get_dispute(&id, &0).unwrap().verdict,
        Resolution::Split
    );
    assert_eq!(fx.state(id, 0), MilestoneState::Settled(4_778, 4_900));
}

#[test]
fn set_config_does_not_move_in_flight_claim_deadline() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let secret = h32(&fx.env, 230);
    let claim = Payee::Claim(sha(&fx.env, &secret.to_array()));
    let id = fx.funded(claim, &[5_000]);
    pacta.submit(&id, &0, &h32(&fx.env, 231));
    pacta.approve(&id, &0);
    let released = fx.ledger();

    let secret2 = h32(&fx.env, 232);
    let claim2 = Payee::Claim(sha(&fx.env, &secret2.to_array()));
    let id2 = fx.funded(claim2, &[5_000]);
    pacta.submit(&id2, &0, &h32(&fx.env, 233));
    pacta.approve(&id2, &0);
    let deadline = released + CLAIM_EXPIRY;
    assert_eq!(fx.claim_deadline(id, 0), Some(deadline));
    assert_eq!(fx.claim_deadline(id2, 0), Some(deadline));

    pacta.set_config(
        &fx.admin,
        &FEE_BPS,
        &JUROR_STAKE,
        &JUROR_COUNT,
        &1,
        &1,
        &1,
    );
    assert_eq!(fx.claim_deadline(id, 0), Some(deadline));
    assert_eq!(fx.claim_deadline(id2, 0), Some(deadline));

    fx.set_ledger(released + 1);
    assert!(matches!(
        pacta.try_reclaim_expired(&id2, &0),
        Err(Ok(Error::WindowOpen))
    ));
    let dest = fx.actor();
    fx.commit_claim(id, 0, &secret, &dest);
    fx.set_ledger(released + 2);
    pacta.claim(&id, &0, &secret, &dest);
    assert_eq!(fx.balance(&dest), START_BALANCE + 4_875);
    assert_eq!(fx.balance(&fx.treasury), 125);

    fx.set_ledger(deadline - 1);
    assert!(matches!(
        pacta.try_reclaim_expired(&id2, &0),
        Err(Ok(Error::WindowOpen))
    ));
    fx.set_ledger(deadline);
    pacta.reclaim_expired(&id2, &0);
    assert_eq!(fx.balance(&fx.payer), START_BALANCE - 5_000);
    assert_eq!(fx.balance(&fx.contract), 0);
}

#[test]
fn set_config_applies_new_windows_to_future_work() {
    let fx = Fx::new();
    for _ in 0..3 {
        fx.juror();
    }
    let pacta = fx.pacta();
    pacta.set_config(
        &fx.admin,
        &FEE_BPS,
        &JUROR_STAKE,
        &JUROR_COUNT,
        &1,
        &1,
        &1,
    );

    let id = fx.funded(fx.address_payee(), &[10_000]);
    let submitted = fx.ledger();
    pacta.submit(&id, &0, &h32(&fx.env, 240));
    assert_eq!(
        fx.state(id, 0),
        MilestoneState::Submitted(h32(&fx.env, 240), submitted, submitted + 1)
    );
    fx.set_ledger(submitted + 1);
    pacta.auto_approve(&id, &0);
    assert_eq!(fx.state(id, 0), MilestoneState::Approved(9_750));

    let secret = h32(&fx.env, 241);
    let claim = Payee::Claim(sha(&fx.env, &secret.to_array()));
    let claim_id = fx.funded(claim, &[5_000]);
    pacta.submit(&claim_id, &0, &h32(&fx.env, 242));
    pacta.approve(&claim_id, &0);
    let released = fx.ledger();
    assert_eq!(fx.claim_deadline(claim_id, 0), Some(released + 1));
    fx.set_ledger(released + 1);
    let dest = fx.actor();
    let commit = claim_commitment(&fx.env, &secret, &dest);
    assert!(matches!(
        pacta.try_claim_commit(&claim_id, &0, &commit),
        Err(Ok(Error::ClaimExpired))
    ));
    pacta.reclaim_expired(&claim_id, &0);

    let esc = fx.funded(fx.address_payee(), &[10_000]);
    let ledger = fx.ledger();
    pacta.submit(&esc, &0, &h32(&fx.env, 243));
    pacta.dispute(&fx.payer, &esc, &0, &h32(&fx.env, 244));
    assert_eq!(
        pacta.get_dispute(&esc, &0).unwrap().vote_deadline,
        ledger + 1
    );
    fx.set_ledger(ledger + 1);
    let panel = pacta.get_dispute(&esc, &0).unwrap().jurors;
    let commit = commit_hash(&fx.env, Verdict::Release, &h32(&fx.env, 245));
    assert!(matches!(
        pacta.try_commit_vote(&esc, &0, &panel.get(0).unwrap(), &commit),
        Err(Ok(Error::WindowClosed))
    ));
    pacta.settle(&esc, &0);
    assert_eq!(fx.state(esc, 0), MilestoneState::Settled(4_778, 4_900));
}

#[test]
fn missing_config_and_stats_return_not_initialized() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    fx.env.as_contract(&fx.contract, || {
        fx.env.storage().instance().remove(&DataKey::Config);
    });
    assert!(matches!(
        pacta.try_get_config(),
        Err(Ok(Error::NotInitialized))
    ));
    assert!(matches!(
        pacta.try_set_treasury(&fx.admin, &fx.payee),
        Err(Ok(Error::NotInitialized))
    ));
    let juror = fx.actor();
    assert!(matches!(
        pacta.try_register_juror(&juror),
        Err(Ok(Error::NotInitialized))
    ));
    assert_eq!(fx.balance(&juror), START_BALANCE);

    let fx2 = Fx::new();
    let pacta2 = fx2.pacta();
    fx2.env.as_contract(&fx2.contract, || {
        fx2.env.storage().instance().remove(&DataKey::Stats);
    });
    assert!(matches!(
        pacta2.try_get_stats(),
        Err(Ok(Error::NotInitialized))
    ));
    assert!(matches!(
        pacta2.try_escrow_count(),
        Err(Ok(Error::NotInitialized))
    ));
    assert!(matches!(
        pacta2.try_create_escrow(
            &fx2.payer,
            &fx2.address_payee(),
            &fx2.amounts(&[10_000])
        ),
        Err(Ok(Error::NotInitialized))
    ));

    assert!(matches!(
        crate::money::platform_fee(i128::MAX, u32::MAX),
        Err(Error::Overflow)
    ));
}

#[test]
fn ids_do_not_restart_when_instance_storage_is_cleared() {
    let fx = Fx::new();
    let pacta = fx.pacta();
    let config = pacta.get_config();
    let first = fx.create(fx.address_payee(), &[10_000]);
    assert_eq!(first, 1);

    fx.env.as_contract(&fx.contract, || {
        fx.env.storage().instance().remove(&DataKey::Config);
        fx.env.storage().instance().remove(&DataKey::Stats);
    });
    assert!(matches!(
        pacta.try_get_stats(),
        Err(Ok(Error::NotInitialized))
    ));
    fx.env.as_contract(&fx.contract, || {
        fx.env.storage().instance().set(&DataKey::Config, &config);
        fx.env.storage().instance().set(
            &DataKey::Stats,
            &Stats {
                escrows: 0,
                volume: 0,
                disputed: 0,
                settled: 0,
            },
        );
    });

    let second = fx.create(fx.address_payee(), &[5_000]);
    assert_eq!(second, 2);
    assert_eq!(pacta.get_stats().escrows, 2);
    assert_eq!(pacta.get_escrow(&first).total, 10_000);
    assert_eq!(pacta.get_escrow(&second).total, 5_000);
}
