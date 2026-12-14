use soroban_sdk::contracterror;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    NotAdmin = 1,
    FeeTooHigh = 2,
    BadConfig = 3,
    NotClient = 4,
    NotPayee = 5,
    EscrowNotFound = 6,
    MilestoneIndex = 7,
    WrongState = 8,
    AlreadyFunded = 9,
    NotFunded = 10,
    WindowClosed = 11,
    WindowOpen = 12,
    NotJuror = 13,
    AlreadyCommitted = 14,
    NotCommitted = 15,
    BadReveal = 16,
    NotAssigned = 17,
    StakeLocked = 18,
    ClaimExpired = 19,
    AlreadyClaimed = 20,
    BadSecret = 21,
    NoJurors = 22,
    JurorLimit = 23,
    NotInitialized = 24,
    Overflow = 25,
}
