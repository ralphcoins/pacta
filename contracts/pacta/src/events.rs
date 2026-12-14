use soroban_sdk::{contractevent, Address, BytesN, Vec};

use crate::types::{Payee, Verdict};

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EscrowCreated {
    #[topic]
    pub id: u64,
    pub client: Address,
    pub payee: Payee,
    pub total: i128,
    pub milestones: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EscrowFunded {
    #[topic]
    pub id: u64,
    pub client: Address,
    pub total: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EscrowCancelled {
    #[topic]
    pub id: u64,
    pub client: Address,
    pub refunded: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MilestoneSubmitted {
    #[topic]
    pub id: u64,
    #[topic]
    pub index: u32,
    pub evidence: BytesN<32>,
    pub submitted_ledger: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MilestoneApproved {
    #[topic]
    pub id: u64,
    #[topic]
    pub index: u32,
    pub released: i128,
    pub fee: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MilestoneAutoApproved {
    #[topic]
    pub id: u64,
    #[topic]
    pub index: u32,
    pub released: i128,
    pub fee: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MilestoneDisputed {
    #[topic]
    pub id: u64,
    #[topic]
    pub index: u32,
    pub reason: BytesN<32>,
    pub juror_fee: i128,
    pub jurors: Vec<Address>,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MilestoneSettled {
    #[topic]
    pub id: u64,
    #[topic]
    pub index: u32,
    pub verdict: Verdict,
    pub to_payee: i128,
    pub to_client: i128,
    pub juror_fee: i128,
    pub slashed: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ClaimCommitted {
    #[topic]
    pub id: u64,
    #[topic]
    pub index: u32,
    pub commit: BytesN<32>,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MilestoneClaimed {
    #[topic]
    pub id: u64,
    #[topic]
    pub index: u32,
    pub dest: Address,
    pub amount: i128,
    pub fee: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MilestoneReclaimed {
    #[topic]
    pub id: u64,
    #[topic]
    pub index: u32,
    pub client: Address,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct JurorRegistered {
    #[topic]
    pub juror: Address,
    pub stake: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct JurorUnregistered {
    #[topic]
    pub juror: Address,
    pub stake: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ConfigChanged {
    pub admin: Address,
    pub treasury: Address,
    pub fee_bps: u32,
    pub juror_stake: i128,
    pub juror_count: u32,
    pub approval_window: u32,
    pub vote_window: u32,
    pub claim_expiry: u32,
}
