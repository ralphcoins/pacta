#![no_std]
use soroban_sdk::{contract, contractimpl, token, Address, BytesN, Env, Vec};

mod errors;
mod escrow;
mod events;
mod jury;
mod money;
mod types;

pub use errors::Error;
pub use types::{
    ClaimCommit, Config, DataKey, Dispute, Escrow, EscrowStatus, Held, Milestone, MilestoneState,
    Payee, Resolution, Stats, Verdict,
};

use types::{MAX_FEE_BPS, MAX_PANEL_JURORS, MIN_JURORS, TTL_EXTEND, TTL_THRESHOLD};

#[contract]
pub struct Pacta;

#[contractimpl]
impl Pacta {
    #[allow(clippy::too_many_arguments)]
    pub fn __constructor(
        env: Env,
        admin: Address,
        asset: Address,
        treasury: Address,
        fee_bps: u32,
        juror_stake: i128,
        juror_count: u32,
        approval_window: u32,
        vote_window: u32,
        claim_expiry: u32,
    ) -> Result<(), Error> {
        let config = Config {
            admin,
            asset,
            treasury,
            fee_bps,
            juror_stake,
            juror_count,
            approval_window,
            vote_window,
            claim_expiry,
        };
        check_config(&config)?;
        bump(&env);
        env.storage().instance().set(&DataKey::Config, &config);
        env.storage().instance().set(
            &DataKey::Stats,
            &Stats {
                escrows: 0,
                volume: 0,
                disputed: 0,
                settled: 0,
            },
        );
        env.storage()
            .persistent()
            .set(&DataKey::EscrowCounter, &0u64);
        touch_max(&env, &DataKey::EscrowCounter);
        events::ConfigChanged {
            admin: config.admin,
            treasury: config.treasury,
            fee_bps: config.fee_bps,
            juror_stake: config.juror_stake,
            juror_count: config.juror_count,
            approval_window: config.approval_window,
            vote_window: config.vote_window,
            claim_expiry: config.claim_expiry,
        }
        .publish(&env);
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn set_config(
        env: Env,
        caller: Address,
        fee_bps: u32,
        juror_stake: i128,
        juror_count: u32,
        approval_window: u32,
        vote_window: u32,
        claim_expiry: u32,
    ) -> Result<(), Error> {
        bump(&env);
        let mut config = load_config(&env)?;
        caller.require_auth();
        if caller != config.admin {
            return Err(Error::NotAdmin);
        }
        if fee_bps > MAX_FEE_BPS {
            return Err(Error::FeeTooHigh);
        }
        config.fee_bps = fee_bps;
        config.juror_stake = juror_stake;
        config.juror_count = juror_count;
        config.approval_window = approval_window;
        config.vote_window = vote_window;
        config.claim_expiry = claim_expiry;
        check_config(&config)?;
        save_config(&env, &config);
        events::ConfigChanged {
            admin: config.admin,
            treasury: config.treasury,
            fee_bps: config.fee_bps,
            juror_stake: config.juror_stake,
            juror_count: config.juror_count,
            approval_window: config.approval_window,
            vote_window: config.vote_window,
            claim_expiry: config.claim_expiry,
        }
        .publish(&env);
        Ok(())
    }

    pub fn set_treasury(env: Env, caller: Address, treasury: Address) -> Result<(), Error> {
        bump(&env);
        let mut config = load_config(&env)?;
        caller.require_auth();
        if caller != config.admin {
            return Err(Error::NotAdmin);
        }
        config.treasury = treasury;
        save_config(&env, &config);
        events::ConfigChanged {
            admin: config.admin,
            treasury: config.treasury,
            fee_bps: config.fee_bps,
            juror_stake: config.juror_stake,
            juror_count: config.juror_count,
            approval_window: config.approval_window,
            vote_window: config.vote_window,
            claim_expiry: config.claim_expiry,
        }
        .publish(&env);
        Ok(())
    }

    pub fn register_juror(env: Env, juror: Address) -> Result<(), Error> {
        bump(&env);
        jury::register(&env, juror)
    }

    pub fn unregister_juror(env: Env, juror: Address) -> Result<(), Error> {
        bump(&env);
        jury::unregister(&env, juror)
    }

    pub fn create_escrow(
        env: Env,
        client: Address,
        payee: Payee,
        amounts: Vec<i128>,
    ) -> Result<u64, Error> {
        bump(&env);
        escrow::create(&env, client, payee, amounts)
    }

    pub fn fund(env: Env, id: u64) -> Result<(), Error> {
        bump(&env);
        escrow::fund(&env, id)
    }

    pub fn cancel(env: Env, id: u64) -> Result<(), Error> {
        bump(&env);
        escrow::cancel(&env, id)
    }

    pub fn submit(env: Env, id: u64, index: u32, evidence: BytesN<32>) -> Result<(), Error> {
        bump(&env);
        escrow::submit(&env, id, index, evidence)
    }

    pub fn approve(env: Env, id: u64, index: u32) -> Result<(), Error> {
        bump(&env);
        escrow::approve(&env, id, index)
    }

    pub fn auto_approve(env: Env, id: u64, index: u32) -> Result<(), Error> {
        bump(&env);
        escrow::auto_approve(&env, id, index)
    }

    pub fn dispute(
        env: Env,
        caller: Address,
        id: u64,
        index: u32,
        reason: BytesN<32>,
    ) -> Result<(), Error> {
        bump(&env);
        escrow::dispute(&env, caller, id, index, reason)
    }

    pub fn commit_vote(
        env: Env,
        id: u64,
        index: u32,
        juror: Address,
        commit: BytesN<32>,
    ) -> Result<(), Error> {
        bump(&env);
        jury::commit(&env, id, index, juror, commit)
    }

    pub fn reveal_vote(
        env: Env,
        id: u64,
        index: u32,
        juror: Address,
        verdict: Verdict,
        salt: BytesN<32>,
    ) -> Result<(), Error> {
        bump(&env);
        jury::reveal(&env, id, index, juror, verdict, salt)
    }

    pub fn settle(env: Env, id: u64, index: u32) -> Result<(), Error> {
        bump(&env);
        jury::settle(&env, id, index)
    }

    pub fn claim_commit(
        env: Env,
        id: u64,
        index: u32,
        commit: BytesN<32>,
    ) -> Result<(), Error> {
        bump(&env);
        escrow::claim_commit(&env, id, index, commit)
    }

    pub fn claim(
        env: Env,
        id: u64,
        index: u32,
        secret: BytesN<32>,
        dest: Address,
    ) -> Result<(), Error> {
        bump(&env);
        escrow::claim(&env, id, index, secret, dest)
    }

    pub fn reclaim_expired(env: Env, id: u64, index: u32) -> Result<(), Error> {
        bump(&env);
        escrow::reclaim_expired(&env, id, index)
    }

    pub fn get_config(env: Env) -> Result<Config, Error> {
        bump(&env);
        load_config(&env)
    }

    pub fn get_escrow(env: Env, id: u64) -> Result<Escrow, Error> {
        bump(&env);
        load_escrow(&env, id)
    }

    pub fn get_dispute(env: Env, id: u64, index: u32) -> Result<Option<Dispute>, Error> {
        bump(&env);
        Ok(crate::load_dispute(&env, id, index))
    }

    pub fn get_jurors(env: Env) -> Result<Vec<Address>, Error> {
        bump(&env);
        Ok(jury::jurors(&env))
    }

    pub fn get_stats(env: Env) -> Result<Stats, Error> {
        bump(&env);
        load_stats(&env)
    }

    pub fn escrow_count(env: Env) -> Result<u64, Error> {
        bump(&env);
        Ok(load_stats(&env)?.escrows)
    }
}

fn check_config(config: &Config) -> Result<(), Error> {
    if config.fee_bps > MAX_FEE_BPS {
        return Err(Error::FeeTooHigh);
    }
    if config.juror_count < MIN_JURORS || config.juror_count > MAX_PANEL_JURORS || config.juror_count % 2 == 0 {
        return Err(Error::BadConfig);
    }
    if config.juror_stake <= 0
        || config.approval_window == 0
        || config.vote_window == 0
        || config.claim_expiry == 0
    {
        return Err(Error::BadConfig);
    }
    Ok(())
}

pub(crate) fn bump(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND);
}

pub(crate) fn touch(env: &Env, key: &DataKey) {
    env.storage()
        .persistent()
        .extend_ttl(key, TTL_THRESHOLD, TTL_EXTEND);
}

/// Writes extend the entry to the network's maximum TTL: a judged escrow, a
/// dispute and a juror's stake must not archive out from under a demo. Reads use
/// the shorter `touch`, so a read-heavy call does not push every entry it touches
/// to the maximum.
pub(crate) fn touch_max(env: &Env, key: &DataKey) {
    let max = env.storage().max_ttl();
    env.storage().persistent().extend_ttl(key, TTL_THRESHOLD, max);
}

pub(crate) fn load_config(env: &Env) -> Result<Config, Error> {
    env.storage()
        .instance()
        .get(&DataKey::Config)
        .ok_or(Error::NotInitialized)
}

pub(crate) fn save_config(env: &Env, config: &Config) {
    env.storage().instance().set(&DataKey::Config, config);
}

pub(crate) fn load_stats(env: &Env) -> Result<Stats, Error> {
    env.storage()
        .instance()
        .get(&DataKey::Stats)
        .ok_or(Error::NotInitialized)
}

pub(crate) fn save_stats(env: &Env, stats: &Stats) {
    env.storage().instance().set(&DataKey::Stats, stats);
}

pub(crate) fn load_escrow_counter(env: &Env) -> u64 {
    env.storage()
        .persistent()
        .get(&DataKey::EscrowCounter)
        .unwrap_or(0)
}

pub(crate) fn save_escrow_counter(env: &Env, value: u64) {
    let key = DataKey::EscrowCounter;
    env.storage().persistent().set(&key, &value);
    touch_max(env, &key);
}

pub(crate) fn load_escrow(env: &Env, id: u64) -> Result<Escrow, Error> {
    let key = DataKey::Escrow(id);
    let stored: Option<Escrow> = env.storage().persistent().get(&key);
    let escrow = stored.ok_or(Error::EscrowNotFound)?;
    touch(env, &key);
    Ok(escrow)
}

pub(crate) fn save_escrow(env: &Env, escrow: &Escrow) {
    let key = DataKey::Escrow(escrow.id);
    env.storage().persistent().set(&key, escrow);
    touch_max(env, &key);
}

pub(crate) fn load_dispute(env: &Env, id: u64, index: u32) -> Option<Dispute> {
    let key = DataKey::Dispute(id, index);
    let stored: Option<Dispute> = env.storage().persistent().get(&key);
    if stored.is_some() {
        touch(env, &key);
    }
    stored
}

pub(crate) fn save_dispute(env: &Env, id: u64, index: u32, dispute: &Dispute) {
    let key = DataKey::Dispute(id, index);
    env.storage().persistent().set(&key, dispute);
    touch_max(env, &key);
}

pub(crate) fn load_held(env: &Env, id: u64, index: u32) -> Option<Held> {
    let key = DataKey::Held(id, index);
    let stored: Option<Held> = env.storage().persistent().get(&key);
    if stored.is_some() {
        touch(env, &key);
    }
    stored
}

pub(crate) fn save_held(env: &Env, id: u64, index: u32, held: &Held) {
    let key = DataKey::Held(id, index);
    env.storage().persistent().set(&key, held);
    touch_max(env, &key);
}

pub(crate) fn is_claimed(env: &Env, id: u64, index: u32) -> bool {
    let key = DataKey::Claimed(id, index);
    let claimed = env.storage().persistent().has(&key);
    if claimed {
        touch(env, &key);
    }
    claimed
}

pub(crate) fn set_claimed(env: &Env, id: u64, index: u32) {
    let key = DataKey::Claimed(id, index);
    env.storage().persistent().set(&key, &true);
    touch_max(env, &key);
}

pub(crate) fn load_claim_commit(env: &Env, id: u64, index: u32) -> Option<ClaimCommit> {
    let key = DataKey::ClaimCommit(id, index);
    let stored: Option<ClaimCommit> = env.storage().persistent().get(&key);
    if stored.is_some() {
        touch(env, &key);
    }
    stored
}

pub(crate) fn set_claim_commit(env: &Env, id: u64, index: u32, lock: &ClaimCommit) {
    let key = DataKey::ClaimCommit(id, index);
    env.storage().persistent().set(&key, lock);
    touch_max(env, &key);
}

pub(crate) fn transfer(env: &Env, asset: &Address, to: &Address, amount: i128) {
    if amount > 0 {
        token::Client::new(env, asset).transfer(&env.current_contract_address(), to, &amount);
    }
}

#[cfg(test)]
mod test;

