use soroban_sdk::{contracttype, Address, BytesN, Vec};

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Payee {
    Address(Address),
    Claim(BytesN<32>),
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum Verdict {
    Release,
    Refund,
    Split,
}

/// How a dispute stands. The spec writes this as `Option<Verdict>`, which a
/// Soroban contract type cannot express (an enum nested in an `Option` has no
/// ScVal conversion), so `Open` stands in for `None`.
#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum Resolution {
    Open,
    Release,
    Refund,
    Split,
}

impl Resolution {
    pub(crate) fn settled(&self) -> Option<Verdict> {
        match self {
            Resolution::Open => None,
            Resolution::Release => Some(Verdict::Release),
            Resolution::Refund => Some(Verdict::Refund),
            Resolution::Split => Some(Verdict::Split),
        }
    }

    pub(crate) fn of(verdict: Verdict) -> Resolution {
        match verdict {
            Verdict::Release => Resolution::Release,
            Verdict::Refund => Resolution::Refund,
            Verdict::Split => Resolution::Split,
        }
    }
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum MilestoneState {
    Pending,
    /// (evidence hash, ledger the milestone was submitted at, approval deadline)
    Submitted(BytesN<32>, u32, u32),
    /// (net amount released to the payee, platform fee already taken)
    Approved(i128),
    /// (juror fee reserved out of the milestone amount)
    Disputed(i128),
    /// (net to the payee, amount to the client)
    Settled(i128, i128),
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum EscrowStatus {
    Created,
    Funded,
    Completed,
    Cancelled,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Milestone {
    pub amount: i128,
    pub state: MilestoneState,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Escrow {
    pub id: u64,
    pub client: Address,
    pub payee: Payee,
    pub total: i128,
    pub funded: bool,
    pub status: EscrowStatus,
    pub created_ledger: u32,
    pub milestones: Vec<Milestone>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Dispute {
    pub milestone: u32,
    pub jurors: Vec<Address>,
    pub votes_committed: u32,
    pub votes_revealed: u32,
    pub opened_ledger: u32,
    pub vote_deadline: u32,
    pub verdict: Resolution,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub admin: Address,
    pub asset: Address,
    pub treasury: Address,
    pub fee_bps: u32,
    pub juror_stake: i128,
    pub juror_count: u32,
    pub approval_window: u32,
    pub vote_window: u32,
    pub claim_expiry: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Stats {
    pub escrows: u64,
    pub volume: i128,
    pub disputed: u32,
    pub settled: u32,
}

/// The value still sitting in the contract for a claim-link payee: `gross` is
/// the whole amount held, `fee` the platform fee taken from it at claim time.
/// `gross - fee` is what the link holder receives, `gross` what the client is
/// refunded by `reclaim_expired`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Held {
    pub gross: i128,
    pub fee: i128,
    pub claim_deadline: u32,
}

/// A claim link's commit slot, held by exactly one commitment at a time:
/// `commit` is `sha256(secret || utf8(dest))`, `committed_ledger` the ledger it
/// was recorded at. The reveal must land inside `CLAIM_COMMIT_WINDOW` ledgers of
/// it. Once it is that old and still unrevealed the slot lapses, and the next
/// commit overwrites it.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ClaimCommit {
    pub commit: BytesN<32>,
    pub committed_ledger: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    Config,
    Stats,
    EscrowCounter,
    Escrow(u64),
    Dispute(u64, u32),
    Jurors,
    Stake(Address),
    Locked(Address),
    Commit(u64, u32, Address),
    Reveal(u64, u32, Address),
    Held(u64, u32),
    Claimed(u64, u32),
    ClaimCommit(u64, u32),
}

pub const DAY_LEDGERS: u32 = 17_280;
pub const TTL_THRESHOLD: u32 = 15 * DAY_LEDGERS;
pub const TTL_EXTEND: u32 = 60 * DAY_LEDGERS;

pub const MAX_MILESTONES: u32 = 32;
pub const MAX_FEE_BPS: u32 = 500;
pub const MIN_JURORS: u32 = 3;
/// Largest panel `juror_count` may be configured to.
pub const MAX_PANEL_JURORS: u32 = 9;
/// Largest number of jurors that may sit in the registry at once. `dispute`
/// reads the whole sorted registry and the client covers every juror's stake
/// lock in its transaction footprint, so the registry is bounded to keep both
/// cheap.
pub const MAX_JURORS: u32 = 64;
/// Ledgers a claim-link commit stays revealable for.
pub const CLAIM_COMMIT_WINDOW: u32 = 30;
