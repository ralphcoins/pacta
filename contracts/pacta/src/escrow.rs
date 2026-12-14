use soroban_sdk::{token, Address, Bytes, BytesN, Env, Vec};

use crate::errors::Error;
use crate::events;
use crate::jury;
use crate::money;
use crate::types::{
    ClaimCommit, Escrow, EscrowStatus, Held, Milestone, MilestoneState, Payee,
    CLAIM_COMMIT_WINDOW, MAX_MILESTONES,
};
use crate::{
    is_claimed, load_claim_commit, load_config, load_escrow, load_escrow_counter, load_held,
    load_stats, save_escrow, save_escrow_counter, save_held, save_stats, set_claim_commit,
    set_claimed, transfer,
};

pub(crate) fn state_of(escrow: &Escrow, index: u32) -> Result<MilestoneState, Error> {
    let milestone = escrow
        .milestones
        .get(index)
        .ok_or(Error::MilestoneIndex)?;
    Ok(milestone.state)
}

fn amount_of(escrow: &Escrow, index: u32) -> Result<i128, Error> {
    let milestone = escrow
        .milestones
        .get(index)
        .ok_or(Error::MilestoneIndex)?;
    Ok(milestone.amount)
}

pub(crate) fn set_state(escrow: &mut Escrow, index: u32, state: MilestoneState) {
    let mut milestone = escrow
        .milestones
        .get(index)
        .expect("milestone index checked");
    milestone.state = state;
    escrow.milestones.set(index, milestone);
}

pub(crate) fn complete_if_done(escrow: &mut Escrow) {
    if escrow.status != EscrowStatus::Funded {
        return;
    }
    let mut all_done = true;
    for milestone in escrow.milestones.iter() {
        match &milestone.state {
            MilestoneState::Approved(_) | MilestoneState::Settled(..) => {}
            _ => all_done = false,
        }
    }
    if all_done {
        escrow.status = EscrowStatus::Completed;
    }
}

/// Records the value held for a claim-link payee, with the claim deadline
/// snapshotted from the config current when the value is held.
pub(crate) fn record_hold(
    env: &Env,
    escrow: &Escrow,
    index: u32,
    to_payee: i128,
    fee: i128,
) -> Result<(), Error> {
    if let Payee::Claim(_) = &escrow.payee {
        let gross = to_payee + fee;
        if gross > 0 {
            let config = load_config(env)?;
            let claim_deadline = env
                .ledger()
                .sequence()
                .saturating_add(config.claim_expiry);
            save_held(
                env,
                escrow.id,
                index,
                &Held {
                    gross,
                    fee,
                    claim_deadline,
                },
            );
        }
    }
    Ok(())
}

/// Pays out a milestone leg. Address payees are paid at once; a claim-link
/// payee's share is held in the contract until `claim` or `reclaim_expired`.
/// `to_payee` is net of `fee`; `fee` is the platform fee on that leg.
pub(crate) fn payout(
    env: &Env,
    escrow: &Escrow,
    to_payee: i128,
    to_client: i128,
    fee: i128,
) -> Result<(), Error> {
    let config = load_config(env)?;
    if let Payee::Address(address) = &escrow.payee {
        transfer(env, &config.asset, address, to_payee);
        transfer(env, &config.asset, &config.treasury, fee);
    }
    transfer(env, &config.asset, &escrow.client, to_client);
    Ok(())
}

pub fn create(
    env: &Env,
    client: Address,
    payee: Payee,
    amounts: Vec<i128>,
) -> Result<u64, Error> {
    client.require_auth();
    let count = amounts.len();
    if count == 0 || count > MAX_MILESTONES {
        return Err(Error::BadConfig);
    }
    let mut milestones: Vec<Milestone> = Vec::new(env);
    let mut total: i128 = 0;
    for amount in amounts.iter() {
        if amount <= 0 {
            return Err(Error::BadConfig);
        }
        total = total.checked_add(amount).ok_or(Error::BadConfig)?;
        milestones.push_back(Milestone {
            amount,
            state: MilestoneState::Pending,
        });
    }
    let mut stats = load_stats(env)?;
    let id = load_escrow_counter(env)
        .checked_add(1)
        .ok_or(Error::Overflow)?;
    save_escrow_counter(env, id);
    stats.escrows = id;
    save_stats(env, &stats);
    let escrow = Escrow {
        id,
        client: client.clone(),
        payee: payee.clone(),
        total,
        funded: false,
        status: EscrowStatus::Created,
        created_ledger: env.ledger().sequence(),
        milestones,
    };
    save_escrow(env, &escrow);
    events::EscrowCreated {
        id,
        client,
        payee,
        total,
        milestones: count,
    }
    .publish(env);
    Ok(id)
}

pub fn fund(env: &Env, id: u64) -> Result<(), Error> {
    let mut escrow = load_escrow(env, id)?;
    escrow.client.require_auth();
    if escrow.funded {
        return Err(Error::AlreadyFunded);
    }
    if escrow.status != EscrowStatus::Created {
        return Err(Error::WrongState);
    }
    let config = load_config(env)?;
    let total = escrow.total;
    token::Client::new(env, &config.asset).transfer(
        &escrow.client,
        &env.current_contract_address(),
        &total,
    );
    escrow.funded = true;
    escrow.status = EscrowStatus::Funded;
    save_escrow(env, &escrow);
    let mut stats = load_stats(env)?;
    stats.volume = stats.volume.checked_add(total).ok_or(Error::BadConfig)?;
    save_stats(env, &stats);
    events::EscrowFunded {
        id,
        client: escrow.client,
        total,
    }
    .publish(env);
    Ok(())
}

pub fn cancel(env: &Env, id: u64) -> Result<(), Error> {
    let mut escrow = load_escrow(env, id)?;
    escrow.client.require_auth();
    if escrow.status != EscrowStatus::Created && escrow.status != EscrowStatus::Funded {
        return Err(Error::WrongState);
    }
    for milestone in escrow.milestones.iter() {
        if milestone.state != MilestoneState::Pending {
            return Err(Error::WrongState);
        }
    }
    let refunded = if escrow.funded { escrow.total } else { 0 };
    if refunded > 0 {
        let config = load_config(env)?;
        transfer(env, &config.asset, &escrow.client, refunded);
    }
    escrow.status = EscrowStatus::Cancelled;
    save_escrow(env, &escrow);
    events::EscrowCancelled {
        id,
        client: escrow.client,
        refunded,
    }
    .publish(env);
    Ok(())
}

pub fn submit(env: &Env, id: u64, index: u32, evidence: BytesN<32>) -> Result<(), Error> {
    let mut escrow = load_escrow(env, id)?;
    if escrow.status == EscrowStatus::Created {
        return Err(Error::NotFunded);
    }
    if escrow.status != EscrowStatus::Funded {
        return Err(Error::WrongState);
    }
    if state_of(&escrow, index)? != MilestoneState::Pending {
        return Err(Error::WrongState);
    }
    match &escrow.payee {
        Payee::Address(address) => address.require_auth(),
        Payee::Claim(_) => escrow.client.require_auth(),
    }
    let submitted_ledger = env.ledger().sequence();
    let config = load_config(env)?;
    let approval_deadline = submitted_ledger.saturating_add(config.approval_window);
    set_state(
        &mut escrow,
        index,
        MilestoneState::Submitted(evidence.clone(), submitted_ledger, approval_deadline),
    );
    save_escrow(env, &escrow);
    events::MilestoneSubmitted {
        id,
        index,
        evidence,
        submitted_ledger,
    }
    .publish(env);
    Ok(())
}

pub fn approve(env: &Env, id: u64, index: u32) -> Result<(), Error> {
    let mut escrow = load_escrow(env, id)?;
    escrow.client.require_auth();
    if !matches!(state_of(&escrow, index)?, MilestoneState::Submitted(..)) {
        return Err(Error::WrongState);
    }
    let amount = amount_of(&escrow, index)?;
    let config = load_config(env)?;
    let (released, fee) = money::release(amount, config.fee_bps)?;
    record_hold(env, &escrow, index, released, fee)?;
    set_state(&mut escrow, index, MilestoneState::Approved(released));
    complete_if_done(&mut escrow);
    save_escrow(env, &escrow);
    events::MilestoneApproved {
        id,
        index,
        released,
        fee,
    }
    .publish(env);
    payout(env, &escrow, released, 0, fee)?;
    Ok(())
}

pub fn auto_approve(env: &Env, id: u64, index: u32) -> Result<(), Error> {
    let mut escrow = load_escrow(env, id)?;
    let approval_deadline = match state_of(&escrow, index)? {
        MilestoneState::Submitted(_, _, deadline) => deadline,
        _ => return Err(Error::WrongState),
    };
    let config = load_config(env)?;
    let ledger = env.ledger().sequence();
    if ledger < approval_deadline {
        return Err(Error::WindowOpen);
    }
    let amount = amount_of(&escrow, index)?;
    let (released, fee) = money::release(amount, config.fee_bps)?;
    record_hold(env, &escrow, index, released, fee)?;
    set_state(&mut escrow, index, MilestoneState::Approved(released));
    complete_if_done(&mut escrow);
    save_escrow(env, &escrow);
    events::MilestoneAutoApproved {
        id,
        index,
        released,
        fee,
    }
    .publish(env);
    payout(env, &escrow, released, 0, fee)?;
    Ok(())
}

pub fn dispute(
    env: &Env,
    caller: Address,
    id: u64,
    index: u32,
    reason: BytesN<32>,
) -> Result<(), Error> {
    let mut escrow = load_escrow(env, id)?;
    caller.require_auth();
    match &escrow.payee {
        Payee::Address(payee) => {
            if caller != escrow.client && &caller != payee {
                return Err(Error::NotPayee);
            }
        }
        Payee::Claim(_) => {
            if caller != escrow.client {
                return Err(Error::NotClient);
            }
        }
    }
    let approval_deadline = match state_of(&escrow, index)? {
        MilestoneState::Submitted(_, _, deadline) => deadline,
        _ => return Err(Error::WrongState),
    };
    let config = load_config(env)?;
    let ledger = env.ledger().sequence();
    if ledger >= approval_deadline {
        return Err(Error::WindowClosed);
    }
    let registered = jury::jurors(env);
    if registered.len() < config.juror_count {
        return Err(Error::NoJurors);
    }
    let vote_deadline = ledger.saturating_add(config.vote_window);
    let panel = jury::select(env, id, index, &registered, config.juror_count);
    let amount = amount_of(&escrow, index)?;
    let juror_fee = money::juror_fee(amount)?;
    jury::open(env, id, index, &panel, ledger, vote_deadline);
    set_state(&mut escrow, index, MilestoneState::Disputed(juror_fee));
    save_escrow(env, &escrow);
    let mut stats = load_stats(env)?;
    stats.disputed += 1;
    save_stats(env, &stats);
    events::MilestoneDisputed {
        id,
        index,
        reason,
        juror_fee,
        jurors: panel,
    }
    .publish(env);
    Ok(())
}

/// `sha256(secret || utf8(strkey(dest)))`: the commitment a claim-link holder
/// publishes before revealing. A successful reveal cannot be redirected because
/// the destination is bound into the hash; a failed claim reverts and publishes
/// the secret, so once the commit slot is stale a leaked secret can be bound to
/// another destination.
pub(crate) fn claim_commitment(env: &Env, secret: &BytesN<32>, dest: &Address) -> BytesN<32> {
    let mut preimage = Bytes::from_array(env, &secret.to_array());
    preimage.append(&dest.to_string().to_bytes());
    env.crypto().sha256(&preimage).to_bytes()
}

/// Permissionless, and the slot is exclusive while it is live: a commitment owns
/// the claim for `CLAIM_COMMIT_WINDOW` ledgers. It binds a secret and a
/// destination without revealing either, so the slot cannot be redirected while
/// it is live. A commitment that is `CLAIM_COMMIT_WINDOW` ledgers old and still
/// unrevealed is dead, and the next one overwrites it, so a junk commit cannot
/// keep a link shut for longer than the window it spent. A failed `claim` still
/// reverts and publishes the secret; clients simulate first so a doomed claim is
/// not broadcast.
pub fn claim_commit(env: &Env, id: u64, index: u32, commit: BytesN<32>) -> Result<(), Error> {
    let escrow = load_escrow(env, id)?;
    if !matches!(&escrow.payee, Payee::Claim(_)) {
        return Err(Error::NotPayee);
    }
    let held = load_held(env, id, index).ok_or(Error::WrongState)?;
    if is_claimed(env, id, index) {
        return Err(Error::AlreadyClaimed);
    }
    let ledger = env.ledger().sequence();
    if ledger >= held.claim_deadline {
        return Err(Error::ClaimExpired);
    }
    if let Some(lock) = load_claim_commit(env, id, index) {
        // A live commitment owns the slot: replacing it would let any observer
        // hold the link shut at will and lengthen the window at no cost. Once it
        // is stale the slot lapses back to open and this commit takes it.
        if ledger < lock.committed_ledger.saturating_add(CLAIM_COMMIT_WINDOW) {
            return Err(Error::AlreadyCommitted);
        }
    }
    set_claim_commit(
        env,
        id,
        index,
        &ClaimCommit {
            commit: commit.clone(),
            committed_ledger: ledger,
        },
    );
    events::ClaimCommitted { id, index, commit }.publish(env);
    Ok(())
}

pub fn claim(env: &Env, id: u64, index: u32, secret: BytesN<32>, dest: Address) -> Result<(), Error> {
    let escrow = load_escrow(env, id)?;
    let hash = match &escrow.payee {
        Payee::Claim(hash) => hash.clone(),
        Payee::Address(_) => return Err(Error::NotPayee),
    };
    let held = load_held(env, id, index).ok_or(Error::WrongState)?;
    if is_claimed(env, id, index) {
        return Err(Error::AlreadyClaimed);
    }
    let lock = load_claim_commit(env, id, index).ok_or(Error::NotCommitted)?;
    let digest = env
        .crypto()
        .sha256(&Bytes::from_array(env, &secret.to_array()))
        .to_bytes();
    if digest != hash {
        return Err(Error::BadSecret);
    }
    if claim_commitment(env, &secret, &dest) != lock.commit {
        return Err(Error::BadSecret);
    }
    let config = load_config(env)?;
    let ledger = env.ledger().sequence();
    if ledger >= held.claim_deadline {
        return Err(Error::ClaimExpired);
    }
    if ledger >= lock.committed_ledger.saturating_add(CLAIM_COMMIT_WINDOW) {
        return Err(Error::WindowClosed);
    }
    let amount = held.gross - held.fee;
    set_claimed(env, id, index);
    transfer(env, &config.asset, &dest, amount);
    transfer(env, &config.asset, &config.treasury, held.fee);
    events::MilestoneClaimed {
        id,
        index,
        dest,
        amount,
        fee: held.fee,
    }
    .publish(env);
    Ok(())
}

pub fn reclaim_expired(env: &Env, id: u64, index: u32) -> Result<(), Error> {
    let escrow = load_escrow(env, id)?;
    escrow.client.require_auth();
    if !matches!(&escrow.payee, Payee::Claim(_)) {
        return Err(Error::NotPayee);
    }
    let held = load_held(env, id, index).ok_or(Error::WrongState)?;
    if is_claimed(env, id, index) {
        return Err(Error::AlreadyClaimed);
    }
    if env.ledger().sequence() < held.claim_deadline {
        return Err(Error::WindowOpen);
    }
    let config = load_config(env)?;
    set_claimed(env, id, index);
    transfer(env, &config.asset, &escrow.client, held.gross);
    events::MilestoneReclaimed {
        id,
        index,
        client: escrow.client,
        amount: held.gross,
    }
    .publish(env);
    Ok(())
}
