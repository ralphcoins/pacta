use soroban_sdk::{token, Address, Bytes, BytesN, Env, Vec};

use crate::errors::Error;
use crate::escrow;
use crate::events;
use crate::money;
use crate::types::{DataKey, Dispute, MilestoneState, Resolution, Verdict, MAX_JURORS};
use crate::{
    load_config, load_dispute, load_escrow, load_stats, save_dispute, save_escrow, save_stats,
    touch, touch_max, transfer,
};

pub(crate) fn jurors(env: &Env) -> Vec<Address> {
    let key = DataKey::Jurors;
    let stored: Option<Vec<Address>> = env.storage().persistent().get(&key);
    match stored {
        Some(list) => {
            touch(env, &key);
            list
        }
        None => Vec::new(env),
    }
}

fn save_jurors(env: &Env, list: &Vec<Address>) {
    let key = DataKey::Jurors;
    env.storage().persistent().set(&key, list);
    touch_max(env, &key);
}

pub(crate) fn stake_of(env: &Env, juror: &Address) -> Option<i128> {
    let key = DataKey::Stake(juror.clone());
    let stored: Option<i128> = env.storage().persistent().get(&key);
    if stored.is_some() {
        touch(env, &key);
    }
    stored
}

fn set_stake(env: &Env, juror: &Address, stake: i128) {
    let key = DataKey::Stake(juror.clone());
    env.storage().persistent().set(&key, &stake);
    touch_max(env, &key);
}

fn remove_stake(env: &Env, juror: &Address) {
    env.storage()
        .persistent()
        .remove(&DataKey::Stake(juror.clone()));
}

pub(crate) fn locked_of(env: &Env, juror: &Address) -> u32 {
    let key = DataKey::Locked(juror.clone());
    let stored: Option<u32> = env.storage().persistent().get(&key);
    match stored {
        Some(lock) => {
            touch(env, &key);
            lock
        }
        None => 0,
    }
}

fn set_locked(env: &Env, juror: &Address, lock: u32) {
    let key = DataKey::Locked(juror.clone());
    env.storage().persistent().set(&key, &lock);
    touch_max(env, &key);
}

fn get_commit(env: &Env, id: u64, index: u32, juror: &Address) -> Option<BytesN<32>> {
    let key = DataKey::Commit(id, index, juror.clone());
    let stored: Option<BytesN<32>> = env.storage().persistent().get(&key);
    if stored.is_some() {
        touch(env, &key);
    }
    stored
}

fn set_commit(env: &Env, id: u64, index: u32, juror: &Address, commit: &BytesN<32>) {
    let key = DataKey::Commit(id, index, juror.clone());
    env.storage().persistent().set(&key, commit);
    touch_max(env, &key);
}

fn get_reveal(env: &Env, id: u64, index: u32, juror: &Address) -> Option<Verdict> {
    let key = DataKey::Reveal(id, index, juror.clone());
    let stored: Option<Verdict> = env.storage().persistent().get(&key);
    if stored.is_some() {
        touch(env, &key);
    }
    stored
}

fn set_reveal(env: &Env, id: u64, index: u32, juror: &Address, verdict: Verdict) {
    let key = DataKey::Reveal(id, index, juror.clone());
    env.storage().persistent().set(&key, &verdict);
    touch_max(env, &key);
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

pub fn register(env: &Env, juror: Address) -> Result<(), Error> {
    juror.require_auth();
    if stake_of(env, &juror).is_some() {
        return Err(Error::WrongState);
    }
    let mut list = jurors(env);
    if list.len() >= MAX_JURORS {
        return Err(Error::JurorLimit);
    }
    let config = load_config(env)?;
    token::Client::new(env, &config.asset).transfer(
        &juror,
        &env.current_contract_address(),
        &config.juror_stake,
    );
    set_stake(env, &juror, config.juror_stake);
    let len = list.len();
    let mut at = len;
    for i in 0..len {
        if list.get(i).unwrap() > juror {
            at = i;
            break;
        }
    }
    if at == len {
        list.push_back(juror.clone());
    } else {
        list.insert(at, juror.clone());
    }
    save_jurors(env, &list);
    events::JurorRegistered {
        juror,
        stake: config.juror_stake,
    }
    .publish(env);
    Ok(())
}

pub fn unregister(env: &Env, juror: Address) -> Result<(), Error> {
    juror.require_auth();
    let stake = stake_of(env, &juror).ok_or(Error::NotJuror)?;
    if locked_of(env, &juror) > 0 {
        return Err(Error::StakeLocked);
    }
    let config = load_config(env)?;
    transfer(env, &config.asset, &juror, stake);
    remove_stake(env, &juror);
    let list = jurors(env);
    let mut kept: Vec<Address> = Vec::new(env);
    for i in 0..list.len() {
        let entry = list.get(i).unwrap();
        if entry != juror {
            kept.push_back(entry);
        }
    }
    save_jurors(env, &kept);
    events::JurorUnregistered { juror, stake }.publish(env);
    Ok(())
}

/// Deterministic jury draw: sorted juror list, seed = sha256(ledger || id || index),
/// walk from seed[0] with the offset from seed[2k], probing forward on collision.
pub(crate) fn select(env: &Env, id: u64, index: u32, list: &Vec<Address>, count: u32) -> Vec<Address> {
    let size = list.len();
    let mut material = Bytes::new(env);
    material.extend_from_array(&env.ledger().sequence().to_le_bytes());
    material.extend_from_array(&id.to_le_bytes());
    material.extend_from_array(&index.to_le_bytes());
    let seed = env.crypto().sha256(&material).to_array();
    let start = (seed[0] as u32) % size;
    let mut chosen: Vec<Address> = Vec::new(env);
    for k in 0..count {
        let at = ((k as usize) * 2) % 32;
        let offset = ((seed[at] as u32) << 8) | (seed[at + 1] as u32);
        let mut slot = (start + offset) % size;
        while chosen.contains(list.get(slot).unwrap()) {
            slot = (slot + 1) % size;
        }
        chosen.push_back(list.get(slot).unwrap());
    }
    chosen
}

pub(crate) fn open(
    env: &Env,
    id: u64,
    index: u32,
    panel: &Vec<Address>,
    ledger: u32,
    vote_deadline: u32,
) {
    for juror in panel.iter() {
        let lock = locked_of(env, &juror);
        set_locked(env, &juror, lock + 1);
    }
    let dispute = Dispute {
        milestone: index,
        jurors: panel.clone(),
        votes_committed: 0,
        votes_revealed: 0,
        opened_ledger: ledger,
        vote_deadline,
        verdict: Resolution::Open,
    };
    save_dispute(env, id, index, &dispute);
}

pub fn commit(env: &Env, id: u64, index: u32, juror: Address, commit_hash_value: BytesN<32>) -> Result<(), Error> {
    juror.require_auth();
    let mut dispute = load_dispute(env, id, index).ok_or(Error::WrongState)?;
    if dispute.verdict.settled().is_some() {
        return Err(Error::WrongState);
    }
    if !dispute.jurors.contains(juror.clone()) {
        return Err(Error::NotAssigned);
    }
    if get_commit(env, id, index, &juror).is_some() {
        return Err(Error::AlreadyCommitted);
    }
    let ledger = env.ledger().sequence();
    if ledger >= dispute.vote_deadline {
        return Err(Error::WindowClosed);
    }
    set_commit(env, id, index, &juror, &commit_hash_value);
    dispute.votes_committed += 1;
    save_dispute(env, id, index, &dispute);
    Ok(())
}

pub fn reveal(
    env: &Env,
    id: u64,
    index: u32,
    juror: Address,
    verdict: Verdict,
    salt: BytesN<32>,
) -> Result<(), Error> {
    juror.require_auth();
    let mut dispute = load_dispute(env, id, index).ok_or(Error::WrongState)?;
    if dispute.verdict.settled().is_some() {
        return Err(Error::WrongState);
    }
    if !dispute.jurors.contains(juror.clone()) {
        return Err(Error::NotAssigned);
    }
    let commit_value = get_commit(env, id, index, &juror).ok_or(Error::NotCommitted)?;
    if get_reveal(env, id, index, &juror).is_some() {
        return Err(Error::WrongState);
    }
    if commit_hash(env, verdict, &salt) != commit_value {
        return Err(Error::BadReveal);
    }
    set_reveal(env, id, index, &juror, verdict);
    dispute.votes_revealed += 1;
    save_dispute(env, id, index, &dispute);
    Ok(())
}

pub fn settle(env: &Env, id: u64, index: u32) -> Result<(), Error> {
    let mut escrow = load_escrow(env, id)?;
    let mut dispute = load_dispute(env, id, index).ok_or(Error::WrongState)?;
    if dispute.verdict.settled().is_some() {
        return Err(Error::WrongState);
    }
    let juror_fee = match escrow::state_of(&escrow, index)? {
        MilestoneState::Disputed(fee) => fee,
        _ => return Err(Error::WrongState),
    };
    let size = dispute.jurors.len();
    let mut release = 0u32;
    let mut refund = 0u32;
    let mut split = 0u32;
    for juror in dispute.jurors.iter() {
        match get_reveal(env, id, index, &juror) {
            Some(Verdict::Release) => release += 1,
            Some(Verdict::Refund) => refund += 1,
            Some(Verdict::Split) => split += 1,
            None => {}
        }
    }
    let majority = size / 2;
    let decided = if release > majority && release >= refund && release >= split {
        Some(Verdict::Release)
    } else if refund > majority && refund >= release && refund >= split {
        Some(Verdict::Refund)
    } else if split > majority && split >= release && split >= refund {
        Some(Verdict::Split)
    } else {
        None
    };
    let config = load_config(env)?;
    let ledger = env.ledger().sequence();
    let verdict = match decided {
        Some(verdict) => verdict,
        None => {
            if ledger < dispute.vote_deadline {
                return Err(Error::WindowOpen);
            }
            Verdict::Split
        }
    };

    // Juror fee roster, in draw order.
    let mut revealers: Vec<Address> = Vec::new(env);
    for juror in dispute.jurors.iter() {
        if get_reveal(env, id, index, &juror).is_some() {
            revealers.push_back(juror);
        }
    }

    // A juror who never committed loses their stake to the treasury and leaves the
    // jury pool. A juror who committed but did not reveal keeps their stake and
    // earns no fee: the commitment is what earns the benefit of the doubt, so an
    // early settle does not punish a juror who still had time to reveal.
    // A juror can sit on two panels at once, so the slash takes whatever stake
    // this juror actually paid and is skipped once it is gone; otherwise a
    // juror staking once could be slashed twice out of other people's funds.
    let mut slashed: Vec<Address> = Vec::new(env);
    let mut slash_amounts: Vec<i128> = Vec::new(env);
    for juror in dispute.jurors.iter() {
        if get_commit(env, id, index, &juror).is_none() {
            if let Some(stake) = stake_of(env, &juror) {
                slashed.push_back(juror.clone());
                slash_amounts.push_back(stake);
            }
        }
    }

    let amount = match escrow.milestones.get(index) {
        Some(milestone) => milestone.amount,
        None => return Err(Error::MilestoneIndex),
    };
    let (to_payee, to_client, fee) =
        money::verdict(amount, juror_fee, config.fee_bps, verdict)?;

    // Persist the terminal state, verdict and claim deadline before any transfer
    // so a reentrant asset cannot observe the milestone or dispute still open.
    escrow::record_hold(env, &escrow, index, to_payee, fee)?;
    escrow::set_state(
        &mut escrow,
        index,
        MilestoneState::Settled(to_payee, to_client),
    );
    escrow::complete_if_done(&mut escrow);
    save_escrow(env, &escrow);

    dispute.verdict = Resolution::of(verdict);
    save_dispute(env, id, index, &dispute);

    for juror in dispute.jurors.iter() {
        let lock = locked_of(env, &juror);
        set_locked(env, &juror, lock.saturating_sub(1));
    }
    for juror in slashed.iter() {
        remove_stake(env, &juror);
    }
    if slashed.len() > 0 {
        let list = jurors(env);
        let mut kept: Vec<Address> = Vec::new(env);
        for i in 0..list.len() {
            let entry = list.get(i).unwrap();
            if !slashed.contains(entry.clone()) {
                kept.push_back(entry);
            }
        }
        save_jurors(env, &kept);
    }

    let mut stats = load_stats(env)?;
    stats.settled += 1;
    save_stats(env, &stats);

    let slashed_count = slashed.len();
    events::MilestoneSettled {
        id,
        index,
        verdict,
        to_payee,
        to_client,
        juror_fee,
        slashed: slashed_count,
    }
    .publish(env);

    // Transfers run last, against already-persisted terminal state.
    let revealer_count = revealers.len();
    if juror_fee > 0 {
        if revealer_count == 0 {
            transfer(env, &config.asset, &config.treasury, juror_fee);
        } else {
            let share = juror_fee / (revealer_count as i128);
            let remainder = juror_fee % (revealer_count as i128);
            for i in 0..revealer_count {
                let juror = revealers.get(i).unwrap();
                let amount = if i == 0 { share + remainder } else { share };
                transfer(env, &config.asset, &juror, amount);
            }
        }
    }
    for stake in slash_amounts.iter() {
        transfer(env, &config.asset, &config.treasury, stake);
    }

    escrow::payout(env, &escrow, to_payee, to_client, fee)?;
    Ok(())
}
