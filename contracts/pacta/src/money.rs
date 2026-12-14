use crate::errors::Error;
use crate::types::Verdict;

pub const BPS_DENOM: i128 = 10_000;
pub const JUROR_FEE_BPS: i128 = 200;
pub const JUROR_FEE_CAP_BPS: i128 = 2_000;

/// floor(amount * bps / 10_000) without overflowing for large amounts:
/// amount = 10_000q + r, so seed * bps / 10_000 = q*bps + floor(r*bps/10_000).
fn bps_of(amount: i128, bps: i128) -> Result<i128, Error> {
    let whole = amount / BPS_DENOM;
    let rem = amount % BPS_DENOM;
    let a = whole.checked_mul(bps).ok_or(Error::Overflow)?;
    let b = rem.checked_mul(bps).ok_or(Error::Overflow)? / BPS_DENOM;
    a.checked_add(b).ok_or(Error::Overflow)
}

pub fn platform_fee(amount: i128, fee_bps: u32) -> Result<i128, Error> {
    bps_of(amount, fee_bps as i128)
}

pub fn juror_fee(amount: i128) -> Result<i128, Error> {
    let fee = bps_of(amount, JUROR_FEE_BPS)?;
    let cap = bps_of(amount, JUROR_FEE_CAP_BPS)?;
    if fee > cap {
        Ok(cap)
    } else {
        Ok(fee)
    }
}

/// What a plain release (approve, auto_approve) pays: (to payee, platform fee).
pub fn release(amount: i128, fee_bps: u32) -> Result<(i128, i128), Error> {
    let fee = platform_fee(amount, fee_bps)?;
    Ok((amount - fee, fee))
}

/// Verdict payouts: (to payee before platform fee on that half, to client, platform fee).
/// The juror fee is already out of `amount` and is distributed separately.
pub fn verdict(
    amount: i128,
    juror_fee: i128,
    fee_bps: u32,
    verdict: Verdict,
) -> Result<(i128, i128, i128), Error> {
    match verdict {
        Verdict::Release => {
            let fee = platform_fee(amount, fee_bps)?;
            Ok((amount - fee - juror_fee, 0, fee))
        }
        Verdict::Refund => Ok((0, amount - juror_fee, 0)),
        Verdict::Split => {
            let pool = amount - juror_fee;
            let half = pool / 2;
            let fee = platform_fee(half, fee_bps)?;
            Ok((half - fee, pool - half, fee))
        }
    }
}
