import type { VerdictName } from "./types.js";

/**
 * Display-side mirror of the contract's fee math (`contracts/pacta/src/money.rs`).
 * Nothing here decides a payout: the contract does. This exists so the client and the
 * dashboard can show what the chain will pay, and the unit tests pin it to the exact
 * integers the contract tests assert.
 */

export const BPS_DENOM = 10_000n;
export const JUROR_FEE_BPS = 200n;
export const JUROR_FEE_CAP_BPS = 2_000n;

export type Amount = bigint | number;

export function toBigInt(amount: Amount): bigint {
  if (typeof amount === "bigint") return amount;
  if (!Number.isInteger(amount)) throw new Error(`amount must be an integer, got ${amount}`);
  return BigInt(amount);
}

/**
 * floor(amount * bps / 10_000), split the same way the contract splits it so it cannot
 * overflow and cannot round differently: amount = 10_000q + r.
 */
export function bpsOf(amount: Amount, bps: Amount): bigint {
  const value = toBigInt(amount);
  const rate = toBigInt(bps);
  if (value < 0n) throw new Error(`amount must not be negative: ${value}`);
  const whole = value / BPS_DENOM;
  const rem = value % BPS_DENOM;
  return whole * rate + (rem * rate) / BPS_DENOM;
}

/** The platform fee, taken only on value released to a payee. */
export function platformFee(amount: Amount, feeBps: Amount): bigint {
  return bpsOf(amount, feeBps);
}

/** `fee(amount, bps)` is the same computation under the name the spec uses. */
export function fee(amount: Amount, bps: Amount): bigint {
  return bpsOf(amount, bps);
}

/** 2% of a disputed milestone, capped at 20% (the cap never binds today). */
export function jurorFee(amount: Amount): bigint {
  const fee = bpsOf(amount, JUROR_FEE_BPS);
  const cap = bpsOf(amount, JUROR_FEE_CAP_BPS);
  return fee > cap ? cap : fee;
}

/** approve / auto_approve: what the payee receives and what the treasury takes. */
export function releasePayout(amount: Amount, feeBps: Amount): { toPayee: bigint; fee: bigint } {
  const fee = platformFee(amount, feeBps);
  return { toPayee: toBigInt(amount) - fee, fee };
}

export interface VerdictPayout {
  toPayee: bigint;
  toClient: bigint;
  fee: bigint;
}

/**
 * A settled verdict. `jurorFeePaid` is already out of `amount`; the juror fee itself is
 * distributed separately (see `shareJurorFee`).
 */
export function verdictPayout(
  amount: Amount,
  jurorFeePaid: Amount,
  feeBps: Amount,
  verdict: VerdictName,
): VerdictPayout {
  const total = toBigInt(amount);
  const fee = toBigInt(jurorFeePaid);
  switch (verdict) {
    case "Release": {
      const platform = platformFee(total, feeBps);
      return { toPayee: total - platform - fee, toClient: 0n, fee: platform };
    }
    case "Refund":
      return { toPayee: 0n, toClient: total - fee, fee: 0n };
    case "Split": {
      const pool = total - fee;
      const half = pool / 2n;
      const platform = platformFee(half, feeBps);
      return { toPayee: half - platform, toClient: pool - half, fee: platform };
    }
    default:
      throw new Error(`unknown verdict: ${String(verdict)}`);
  }
}

export interface SplitPreview extends VerdictPayout {
  jurorFee: bigint;
  pool: bigint;
  payeeHalf: bigint;
}

/** What a Split verdict would pay a milestone, for dashboards and dispute previews. */
export function splitPreview(amount: Amount, feeBps: Amount): SplitPreview {
  const fee = jurorFee(amount);
  const pool = toBigInt(amount) - fee;
  const half = pool / 2n;
  const payout = verdictPayout(amount, fee, feeBps, "Split");
  return { ...payout, jurorFee: fee, pool, payeeHalf: half };
}

/**
 * How the contract divides the juror fee among the jurors who revealed: floor share
 * each, remainder to the first revealer in draw order.
 */
export function shareJurorFee(jurorFeePaid: Amount, revealers: number): bigint[] {
  const fee = toBigInt(jurorFeePaid);
  if (!Number.isInteger(revealers) || revealers <= 0) {
    throw new Error(`revealers must be a positive integer, got ${revealers}`);
  }
  const count = BigInt(revealers);
  const share = fee / count;
  const remainder = fee % count;
  return Array.from({ length: revealers }, (_, i) => (i === 0 ? share + remainder : share));
}

/** Fixed-point (7 decimals, like USDC) → human string. */
export function formatUnits(amount: Amount, decimals = 7, minFractionDigits = 2): string {
  const value = toBigInt(amount);
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  let frac = (abs % base).toString().padStart(decimals, "0");
  frac = frac.replace(/0+$/, "");
  if (frac.length < minFractionDigits) frac = frac.padEnd(minFractionDigits, "0");
  const grouped = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${negative ? "-" : ""}${grouped}${frac ? `.${frac}` : ""}`;
}

/** Fixed-point integer → protocol amount string (no grouping, always `decimals` digits). */
export function toDecimalString(amount: Amount, decimals = 7): string {
  const value = toBigInt(amount);
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  const frac = (abs % base).toString().padStart(decimals, "0");
  return `${negative ? "-" : ""}${whole}.${frac}`;
}

/** Human string → fixed-point integer, for script arguments. */
export function parseUnits(value: string | number, decimals = 7): bigint {
  const text = typeof value === "number" ? value.toFixed(decimals) : value.trim();
  const match = /^(-)?(\d*)(?:\.(\d*))?$/.exec(text);
  if (!match) throw new Error(`not an amount: ${value}`);
  const [, sign, whole = "", fraction = ""] = match;
  if (whole === "" && fraction === "") {
    throw new Error(`not an amount: ${value}`);
  }
  if (fraction.length > decimals) {
    throw new Error(`too many decimals for ${decimals}: ${value}`);
  }
  const base = 10n ** BigInt(decimals);
  const padded = fraction.padEnd(decimals, "0");
  const total = BigInt(whole || "0") * base + BigInt(padded || "0");
  return sign ? -total : total;
}
