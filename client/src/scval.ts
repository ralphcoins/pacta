import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";

import type {
  Config,
  Dispute,
  Escrow,
  EscrowStatusName,
  Milestone,
  MilestoneState,
  Payee,
  PayeeInput,
  ResolutionName,
  Stats,
  VerdictName,
} from "./types.js";

/**
 * Faithful ScVal codecs for the Pacta contract's types.
 *
 * Soroban encodes a `#[contracttype]` enum as a Vec whose first element is the case
 * symbol (`Vec[Symbol]` for a unit case, `Vec[Symbol, ...fields]` for a case with
 * fields), a struct as a Map keyed by field symbol, and `Option<T>` as `Void` or
 * `Vec[T]`. Decoding field by field keeps the positional `MilestoneState` cases and
 * the `Payee`/`Resolution` unions intact, which a generic ScVal-to-JSON conversion
 * would flatten away.
 */

export class DecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DecodeError";
  }
}

type ScVal = xdr.ScVal;

function typeOf(scv: ScVal): string {
  const anyScv = scv as unknown as { type?: string };
  if (typeof anyScv.type !== "string") {
    throw new DecodeError(`not an ScVal: ${String(scv)}`);
  }
  return anyScv.type;
}

function expectType(scv: ScVal, expected: string): ScVal {
  const actual = typeOf(scv);
  if (actual !== expected) {
    throw new DecodeError(`expected ${expected}, got ${actual}`);
  }
  return scv;
}

export function asVec(scv: ScVal): ScVal[] {
  const vec = (expectType(scv, "scvVec") as unknown as { vec: ScVal[] }).vec;
  if (!Array.isArray(vec)) throw new DecodeError("scvVec without elements");
  return vec;
}

export function asMap(scv: ScVal): Map<string, ScVal> {
  const entries = (expectType(scv, "scvMap") as unknown as { map: xdr.ScMapEntry[] }).map;
  if (!Array.isArray(entries)) throw new DecodeError("scvMap without entries");
  const out = new Map<string, ScVal>();
  for (const entry of entries) {
    out.set(asSymbol(entry.key), entry.val);
  }
  return out;
}

export function asSymbol(scv: ScVal): string {
  const symbol = (expectType(scv, "scvSymbol") as unknown as { sym: { toString(): string } }).sym;
  return symbol.toString();
}

export function asString(scv: ScVal): string {
  const kind = typeOf(scv);
  if (kind === "scvSymbol") return asSymbol(scv);
  if (kind === "scvString") {
    return (scv as unknown as { str: { toString(): string } }).str.toString();
  }
  throw new DecodeError(`expected a string or symbol, got ${kind}`);
}

export function asBytes(scv: ScVal): Uint8Array {
  const bytes = (expectType(scv, "scvBytes") as unknown as { bytes: { value: Uint8Array } }).bytes;
  return new Uint8Array(bytes.value);
}

export function asHex(scv: ScVal): string {
  return Buffer.from(asBytes(scv)).toString("hex");
}

export function asAddress(scv: ScVal): string {
  return Address.fromScVal(scv).toString();
}

export function asBool(scv: ScVal): boolean {
  return (expectType(scv, "scvBool") as unknown as { b: boolean }).b;
}

export function asNumber(scv: ScVal): number {
  const kind = typeOf(scv);
  if (kind === "scvU32" || kind === "scvI32") {
    return Number((scv as unknown as { u32?: number; i32?: number })[kind === "scvU32" ? "u32" : "i32"]);
  }
  if (kind === "scvU64" || kind === "scvI64") {
    return Number(asBigInt(scv));
  }
  throw new DecodeError(`expected an integer, got ${kind}`);
}

export function asBigInt(scv: ScVal): bigint {
  const kind = typeOf(scv);
  const raw = scv as unknown as Record<string, unknown>;
  switch (kind) {
    case "scvU32":
      return BigInt(raw.u32 as number);
    case "scvI32":
      return BigInt(raw.i32 as number);
    case "scvU64":
    case "scvI64":
      return BigInt(String(raw.u64 ?? raw.i64));
    case "scvU128":
    case "scvI128": {
      const parts = raw[kind === "scvU128" ? "u128" : "i128"] as { hi: bigint; lo: bigint };
      return (BigInt(parts.hi) << 64n) | BigInt(parts.lo);
    }
    default:
      throw new DecodeError(`expected an integer, got ${kind}`);
  }
}

/**
 * `Option<T>`: `Void` for None and the value itself for Some (the SDK encodes
 * `Some(v)` as `v`). A one-element vec is also accepted, because that is how the SDK
 * used to wrap `Some` and it costs nothing to tolerate.
 */
export function asOption<T>(scv: ScVal, decode: (inner: ScVal) => T): T | null {
  const kind = typeOf(scv);
  if (kind === "scvVoid") return null;
  if (kind === "scvVec") {
    const items = asVec(scv);
    if (items.length === 0) return null;
    if (items.length === 1 && items[0]) return decode(items[0]);
  }
  return decode(scv);
}

/** A `#[contracttype]` enum case: `Vec[Symbol, ...fields]`. */
export function asCase(scv: ScVal): { name: string; fields: ScVal[] } {
  const items = asVec(scv);
  if (items.length === 0) throw new DecodeError("empty enum case");
  return { name: asSymbol(items[0]), fields: items.slice(1) };
}

function requireField(fields: Map<string, ScVal>, name: string): ScVal {
  const value = fields.get(name);
  if (value === undefined) throw new DecodeError(`missing field ${name}`);
  return value;
}

// ------------------------------------------------------------------ decoding

export function decodeConfig(scv: ScVal): Config {
  const fields = asMap(scv);
  return {
    admin: asAddress(requireField(fields, "admin")),
    asset: asAddress(requireField(fields, "asset")),
    treasury: asAddress(requireField(fields, "treasury")),
    feeBps: asNumber(requireField(fields, "fee_bps")),
    jurorStake: asBigInt(requireField(fields, "juror_stake")),
    jurorCount: asNumber(requireField(fields, "juror_count")),
    approvalWindow: asNumber(requireField(fields, "approval_window")),
    voteWindow: asNumber(requireField(fields, "vote_window")),
    claimExpiry: asNumber(requireField(fields, "claim_expiry")),
  };
}

export function decodePayee(scv: ScVal): Payee {
  const { name, fields } = asCase(scv);
  switch (name) {
    case "Address":
      return { kind: "Address", address: asAddress(fields[0]) };
    case "Claim":
      return { kind: "Claim", hash: asHex(fields[0]) };
    default:
      throw new DecodeError(`unknown Payee case: ${name}`);
  }
}

export function decodeEscrowStatus(scv: ScVal): EscrowStatusName {
  const { name, fields } = asCase(scv);
  if (fields.length !== 0) throw new DecodeError(`EscrowStatus.${name} should carry no value`);
  if (name === "Created" || name === "Funded" || name === "Completed" || name === "Cancelled") {
    return name;
  }
  throw new DecodeError(`unknown EscrowStatus: ${name}`);
}

export function decodeMilestoneState(scv: ScVal): MilestoneState {
  const { name, fields } = asCase(scv);
  switch (name) {
    case "Pending":
      return { kind: "Pending" };
    case "Submitted":
      return {
        kind: "Submitted",
        evidence: asHex(fields[0]),
        submittedLedger: asNumber(fields[1]),
        approvalDeadline: asNumber(fields[2]),
      };
    case "Approved":
      return { kind: "Approved", released: asBigInt(fields[0]) };
    case "Disputed":
      return { kind: "Disputed", jurorFee: asBigInt(fields[0]) };
    case "Settled":
      return {
        kind: "Settled",
        toPayee: asBigInt(fields[0]),
        toClient: asBigInt(fields[1]),
      };
    default:
      throw new DecodeError(`unknown MilestoneState: ${name}`);
  }
}

export function decodeMilestone(scv: ScVal): Milestone {
  const fields = asMap(scv);
  return {
    amount: asBigInt(requireField(fields, "amount")),
    state: decodeMilestoneState(requireField(fields, "state")),
  };
}

export function decodeEscrow(scv: ScVal): Escrow {
  const fields = asMap(scv);
  return {
    id: Number(asBigInt(requireField(fields, "id"))),
    client: asAddress(requireField(fields, "client")),
    payee: decodePayee(requireField(fields, "payee")),
    total: asBigInt(requireField(fields, "total")),
    funded: asBool(requireField(fields, "funded")),
    status: decodeEscrowStatus(requireField(fields, "status")),
    createdLedger: asNumber(requireField(fields, "created_ledger")),
    milestones: asVec(requireField(fields, "milestones")).map(decodeMilestone),
  };
}

export function decodeResolution(scv: ScVal): ResolutionName {
  const { name, fields } = asCase(scv);
  if (fields.length !== 0) throw new DecodeError(`Resolution.${name} should carry no value`);
  if (name === "Open" || name === "Release" || name === "Refund" || name === "Split") {
    return name;
  }
  throw new DecodeError(`unknown Resolution: ${name}`);
}

export function decodeVerdict(scv: ScVal): VerdictName {
  const resolution = decodeResolution(scv);
  if (resolution === "Open") throw new DecodeError("Open is not a verdict");
  return resolution;
}

export function decodeDispute(scv: ScVal): Dispute {
  const fields = asMap(scv);
  return {
    milestone: asNumber(requireField(fields, "milestone")),
    jurors: asVec(requireField(fields, "jurors")).map(asAddress),
    votesCommitted: asNumber(requireField(fields, "votes_committed")),
    votesRevealed: asNumber(requireField(fields, "votes_revealed")),
    openedLedger: asNumber(requireField(fields, "opened_ledger")),
    voteDeadline: asNumber(requireField(fields, "vote_deadline")),
    verdict: decodeResolution(requireField(fields, "verdict")),
  };
}

export function decodeDisputeOption(scv: ScVal): Dispute | null {
  return asOption(scv, decodeDispute);
}

export function decodeStats(scv: ScVal): Stats {
  const fields = asMap(scv);
  return {
    escrows: Number(asBigInt(requireField(fields, "escrows"))),
    volume: asBigInt(requireField(fields, "volume")),
    disputed: asNumber(requireField(fields, "disputed")),
    settled: asNumber(requireField(fields, "settled")),
  };
}

export function decodeAddressList(scv: ScVal): string[] {
  return asVec(scv).map(asAddress);
}

/** Generic, lossy fallback used only for diagnostics and return values we do not type. */
export function decodeScVal(scv: ScVal): unknown {
  const kind = typeOf(scv);
  switch (kind) {
    case "scvVoid":
      return null;
    case "scvBool":
      return asBool(scv);
    case "scvU32":
    case "scvI32":
      return asNumber(scv);
    case "scvU64":
    case "scvI64":
    case "scvU128":
    case "scvI128":
      return asBigInt(scv);
    case "scvBytes":
      return asHex(scv);
    case "scvString":
    case "scvSymbol":
      return asString(scv);
    case "scvAddress":
      return asAddress(scv);
    case "scvVec":
      return asVec(scv).map(decodeScVal);
    case "scvMap": {
      const out: Record<string, unknown> = {};
      for (const [key, value] of asMap(scv)) out[key] = decodeScVal(value);
      return out;
    }
    default:
      return `<${kind}>`;
  }
}

// ------------------------------------------------------------------ encoding

export function addressScVal(address: string): ScVal {
  return new Address(address).toScVal();
}

export function bytesScVal(bytes: Uint8Array): ScVal {
  return nativeToScVal(bytes, { type: "bytes" });
}

export function u32ScVal(value: number): ScVal {
  return nativeToScVal(value, { type: "u32" });
}

export function u64ScVal(value: number | bigint): ScVal {
  return nativeToScVal(BigInt(value), { type: "u64" });
}

export function i128ScVal(value: bigint): ScVal {
  return nativeToScVal(value, { type: "i128" });
}

export function i128VecScVal(values: bigint[]): ScVal {
  return xdr.ScVal.scvVec(values.map(i128ScVal));
}

export function payeeScVal(payee: PayeeInput): ScVal {
  switch (payee.kind) {
    case "Address":
      return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Address"), addressScVal(payee.address)]);
    case "Claim": {
      if (payee.hash.length !== 32) {
        throw new Error(`claim hash must be 32 bytes, got ${payee.hash.length}`);
      }
      return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Claim"), bytesScVal(payee.hash)]);
    }
    default:
      throw new Error(`unknown payee: ${JSON.stringify(payee)}`);
  }
}

export function verdictScVal(verdict: VerdictName): ScVal {
  return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(verdict)]);
}

/**
 * `dispute(caller, id, index, reason)`: the caller's address is the first argument,
 * because either the client or an `Address` payee may open the dispute.
 */
export function disputeArgs(caller: string, id: number, index: number, reason: Uint8Array): ScVal[] {
  if (reason.length !== 32) {
    throw new Error(`dispute reason must be 32 bytes, got ${reason.length}`);
  }
  return [addressScVal(caller), u64ScVal(id), u32ScVal(index), bytesScVal(reason)];
}

/** The temporary lock a dispute takes on a juror's stake: `DataKey::Locked(Address)`. */
export function lockedLedgerKey(contractId: string, juror: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contractId).toScAddress(),
      key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Locked"), new Address(juror).toScVal()]),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
}
