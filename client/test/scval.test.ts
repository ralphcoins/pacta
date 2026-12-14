import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";

import {
  DecodeError,
  asBigInt,
  asBytes,
  asCase,
  asNumber,
  asOption,
  decodeAddressList,
  decodeConfig,
  decodeDispute,
  decodeDisputeOption,
  decodeEscrow,
  decodeMilestoneState,
  decodePayee,
  decodeResolution,
  decodeScVal,
  decodeStats,
  decodeVerdict,
  disputeArgs,
  payeeScVal,
  verdictScVal,
} from "../src/scval.js";

/**
 * Fixtures are built with the same encodings the Soroban SDK produces for
 * `#[contracttype]`: a struct is a map keyed by field symbol, an enum case is a vec
 * whose first element is the case symbol, and `Option<T>` is void or a one-element vec.
 */

const PAYEE_ADDRESS = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const CLIENT_ADDRESS = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const CONTRACT_ADDRESS = "CC6YF4UTCIUEY7AKJPQI6HNKPKF4WANBUX7UQRJCGKBZBXVOUEJHPTB3";

const sym = (name: string): xdr.ScVal => xdr.ScVal.scvSymbol(name);
const bytes = (fill: number, length = 32): xdr.ScVal =>
  xdr.ScVal.scvBytes(Buffer.alloc(length, fill));
const u32 = (value: number): xdr.ScVal => xdr.ScVal.scvU32(value);
const u64 = (value: bigint): xdr.ScVal => xdr.ScVal.scvU64(value);
const i128 = (value: bigint): xdr.ScVal => nativeToScVal(value, { type: "i128" });
const addr = (value: string): xdr.ScVal => new Address(value).toScVal();
const struct = (fields: Array<[string, xdr.ScVal]>): xdr.ScVal =>
  xdr.ScVal.scvMap(fields.map(([key, val]) => new xdr.ScMapEntry({ key: sym(key), val })));
const enumCase = (name: string, ...fields: xdr.ScVal[]): xdr.ScVal =>
  xdr.ScVal.scvVec([sym(name), ...fields]);

describe("MilestoneState", () => {
  test("Pending carries no value", () => {
    assert.deepEqual(decodeMilestoneState(enumCase("Pending")), { kind: "Pending" });
  });

  test("Submitted is positional: (evidence, submitted_ledger, approval_deadline)", () => {
    const decoded = decodeMilestoneState(
      enumCase("Submitted", bytes(0xab), u32(6244000), u32(6244012)),
    );
    assert.deepEqual(decoded, {
      kind: "Submitted",
      evidence: "ab".repeat(32),
      submittedLedger: 6244000,
      approvalDeadline: 6244012,
    });
  });

  test("Approved carries the net release", () => {
    assert.deepEqual(decodeMilestoneState(enumCase("Approved", i128(1_170_000_000n))), {
      kind: "Approved",
      released: 1_170_000_000n,
    });
  });

  test("Disputed carries the reserved juror fee", () => {
    assert.deepEqual(decodeMilestoneState(enumCase("Disputed", i128(20_000_000n))), {
      kind: "Disputed",
      jurorFee: 20_000_000n,
    });
  });

  test("Settled is positional: (to_payee, to_client)", () => {
    assert.deepEqual(
      decodeMilestoneState(enumCase("Settled", i128(95_500_000n), i128(0n))),
      { kind: "Settled", toPayee: 95_500_000n, toClient: 0n },
    );
  });

  test("an unknown case is a decode error, not a silently empty value", () => {
    assert.throws(() => decodeMilestoneState(enumCase("Claimed")), DecodeError);
  });

  test("asCase refuses a non-vec encoding", () => {
    assert.throws(() => asCase(sym("Pending")), /expected scvVec/);
  });
});

describe("Payee", () => {
  test("Address payee", () => {
    assert.deepEqual(decodePayee(enumCase("Address", addr(PAYEE_ADDRESS))), {
      kind: "Address",
      address: PAYEE_ADDRESS,
    });
  });

  test("Claim payee holds the sha256 of the secret as hex", () => {
    assert.deepEqual(decodePayee(enumCase("Claim", bytes(0x11))), {
      kind: "Claim",
      hash: "11".repeat(32),
    });
  });

  test("encoding round-trips, so the demo sends what the decoder expects", () => {
    const hash = Uint8Array.from({ length: 32 }, (_, index) => index);
    const encoded = payeeScVal({ kind: "Claim", hash });
    assert.deepEqual(decodePayee(encoded), { kind: "Claim", hash: Buffer.from(hash).toString("hex") });
    assert.deepEqual(decodePayee(payeeScVal({ kind: "Address", address: PAYEE_ADDRESS })), {
      kind: "Address",
      address: PAYEE_ADDRESS,
    });
  });

  test("a short claim hash is refused before it reaches the network", () => {
    assert.throws(() => payeeScVal({ kind: "Claim", hash: Uint8Array.from([1, 2]) }), /32 bytes/);
  });

  test("an unknown payee case is a decode error", () => {
    assert.throws(() => decodePayee(enumCase("Escrow")), /unknown Payee case/);
  });
});

describe("Resolution and verdict", () => {
  test("Open means no verdict yet", () => {
    assert.equal(decodeResolution(enumCase("Open")), "Open");
  });

  test("the three verdicts decode positionally", () => {
    assert.equal(decodeResolution(enumCase("Release")), "Release");
    assert.equal(decodeResolution(enumCase("Refund")), "Refund");
    assert.equal(decodeResolution(enumCase("Split")), "Split");
  });

  test("verdict encoding round-trips", () => {
    assert.equal(decodeVerdict(verdictScVal("Release")), "Release");
    assert.equal(decodeVerdict(verdictScVal("Refund")), "Refund");
    assert.equal(decodeVerdict(verdictScVal("Split")), "Split");
  });

  test("Open is not a verdict a juror can reveal", () => {
    assert.throws(() => decodeVerdict(enumCase("Open")), /not a verdict/);
  });
});

describe("Config", () => {
  test("decodes every constructor field", () => {
    const config = decodeConfig(
      struct([
        ["admin", addr(CLIENT_ADDRESS)],
        ["asset", addr(CONTRACT_ADDRESS)],
        ["treasury", addr(PAYEE_ADDRESS)],
        ["fee_bps", u32(250)],
        ["juror_stake", i128(500_000_000n)],
        ["juror_count", u32(3)],
        ["approval_window", u32(12)],
        ["vote_window", u32(24)],
        ["claim_expiry", u32(17_280)],
      ]),
    );
    assert.deepEqual(config, {
      admin: CLIENT_ADDRESS,
      asset: CONTRACT_ADDRESS,
      treasury: PAYEE_ADDRESS,
      feeBps: 250,
      jurorStake: 500_000_000n,
      jurorCount: 3,
      approvalWindow: 12,
      voteWindow: 24,
      claimExpiry: 17_280,
    });
  });

  test("a missing field is a decode error rather than a zero", () => {
    assert.throws(
      () => decodeConfig(struct([["admin", addr(CLIENT_ADDRESS)]])),
      /missing field asset/,
    );
  });
});

describe("Escrow", () => {
  const escrow = (): xdr.ScVal =>
    struct([
      ["id", u64(7n)],
      ["client", addr(CLIENT_ADDRESS)],
      ["payee", enumCase("Address", addr(PAYEE_ADDRESS))],
      ["total", i128(300_0000000n)],
      ["funded", xdr.ScVal.scvBool(true)],
      ["status", enumCase("Funded")],
      ["created_ledger", u32(6244000)],
      [
        "milestones",
        xdr.ScVal.scvVec([
          struct([["amount", i128(120_0000000n)], ["state", enumCase("Approved", i128(1_170_000_000n))]]),
          struct([["amount", i128(180_0000000n)], ["state", enumCase("Pending")]]),
        ]),
      ],
    ]);

  test("decodes the escrow and its milestones", () => {
    const decoded = decodeEscrow(escrow());
    assert.equal(decoded.id, 7);
    assert.equal(decoded.client, CLIENT_ADDRESS);
    assert.deepEqual(decoded.payee, { kind: "Address", address: PAYEE_ADDRESS });
    assert.equal(decoded.total, 300_0000000n);
    assert.equal(decoded.funded, true);
    assert.equal(decoded.status, "Funded");
    assert.equal(decoded.createdLedger, 6244000);
    assert.equal(decoded.milestones.length, 2);
    assert.equal(decoded.milestones[0]?.amount, 120_0000000n);
    assert.deepEqual(decoded.milestones[0]?.state, { kind: "Approved", released: 1_170_000_000n });
    assert.deepEqual(decoded.milestones[1]?.state, { kind: "Pending" });
  });

  test("a Submitted milestone carries its stored approval deadline", () => {
    const submittedEscrow = struct([
      ["id", u64(9n)],
      ["client", addr(CLIENT_ADDRESS)],
      ["payee", enumCase("Address", addr(PAYEE_ADDRESS))],
      ["total", i128(100_0000000n)],
      ["funded", xdr.ScVal.scvBool(true)],
      ["status", enumCase("Funded")],
      ["created_ledger", u32(6244000)],
      [
        "milestones",
        xdr.ScVal.scvVec([
          struct([
            ["amount", i128(100_0000000n)],
            ["state", enumCase("Submitted", bytes(0xcd), u32(6244050), u32(6244062))],
          ]),
        ]),
      ],
    ]);
    const decoded = decodeEscrow(submittedEscrow);
    assert.deepEqual(decoded.milestones[0]?.state, {
      kind: "Submitted",
      evidence: "cd".repeat(32),
      submittedLedger: 6244050,
      approvalDeadline: 6244062,
    });
  });

  test("a claim-link escrow keeps the hash, not an address", () => {
    const claimEscrow = struct([
      ["id", u64(8n)],
      ["client", addr(CLIENT_ADDRESS)],
      ["payee", enumCase("Claim", bytes(0x22))],
      ["total", i128(800_000_000n)],
      ["funded", xdr.ScVal.scvBool(true)],
      ["status", enumCase("Completed")],
      ["created_ledger", u32(6244100)],
      ["milestones", xdr.ScVal.scvVec([])],
    ]);
    const decoded = decodeEscrow(claimEscrow);
    assert.deepEqual(decoded.payee, { kind: "Claim", hash: "22".repeat(32) });
    assert.equal(decoded.status, "Completed");
    assert.deepEqual(decoded.milestones, []);
  });
});

describe("Dispute and Option", () => {
  const dispute = (): xdr.ScVal =>
    struct([
      ["milestone", u32(0)],
      ["jurors", xdr.ScVal.scvVec([addr(CLIENT_ADDRESS), addr(PAYEE_ADDRESS)])],
      ["votes_committed", u32(2)],
      ["votes_revealed", u32(1)],
      ["opened_ledger", u32(6244200)],
      ["vote_deadline", u32(6244224)],
      ["verdict", enumCase("Open")],
    ]);

  test("decodes the panel, the counters and the stored vote deadline", () => {
    const decoded = decodeDispute(dispute());
    assert.equal(decoded.milestone, 0);
    assert.deepEqual(decoded.jurors, [CLIENT_ADDRESS, PAYEE_ADDRESS]);
    assert.equal(decoded.votesCommitted, 2);
    assert.equal(decoded.votesRevealed, 1);
    assert.equal(decoded.openedLedger, 6244200);
    assert.equal(decoded.voteDeadline, 6244224);
    assert.equal(decoded.verdict, "Open");
  });

  test("a Dispute with a settled verdict keeps its vote deadline", () => {
    const settled = decodeDispute(
      struct([
        ["milestone", u32(1)],
        ["jurors", xdr.ScVal.scvVec([addr(PAYEE_ADDRESS)])],
        ["votes_committed", u32(3)],
        ["votes_revealed", u32(3)],
        ["opened_ledger", u32(6245000)],
        ["vote_deadline", u32(6245024)],
        ["verdict", enumCase("Release")],
      ]),
    );
    assert.equal(settled.milestone, 1);
    assert.equal(settled.openedLedger, 6245000);
    assert.equal(settled.voteDeadline, 6245024);
    assert.equal(settled.verdict, "Release");
  });

  test("Option<Dispute>: void is None", () => {
    assert.equal(decodeDisputeOption(xdr.ScVal.scvVoid()), null);
    assert.equal(asOption(xdr.ScVal.scvVoid(), () => "x"), null);
  });

  test("Option<Dispute>: the value itself is Some, as the contract returns it", () => {
    const decoded = decodeDisputeOption(dispute());
    assert.equal(decoded?.votesCommitted, 2);
  });

  test("Option<Dispute>: a one-element vec is also accepted", () => {
    const decoded = decodeDisputeOption(xdr.ScVal.scvVec([dispute()]));
    assert.equal(decoded?.votesCommitted, 2);
  });
});

describe("Stats and lists", () => {
  test("decodes the counters", () => {
    const stats = decodeStats(
      struct([
        ["escrows", u64(12n)],
        ["volume", i128(3_600_0000000n)],
        ["disputed", u32(1)],
        ["settled", u32(1)],
      ]),
    );
    assert.deepEqual(stats, { escrows: 12, volume: 3_600_0000000n, disputed: 1, settled: 1 });
  });

  test("decodes a juror address vector", () => {
    const jurors = decodeAddressList(
      xdr.ScVal.scvVec([addr(CLIENT_ADDRESS), addr(PAYEE_ADDRESS)]),
    );
    assert.deepEqual(jurors, [CLIENT_ADDRESS, PAYEE_ADDRESS]);
  });
});

describe("generic decoder", () => {
  test("maps a struct to a plain object", () => {
    const value = decodeScVal(struct([["amount", i128(5n)], ["state", enumCase("Pending")]]));
    assert.deepEqual(value, { amount: 5n, state: ["Pending"] });
  });

  test("reads big and small integers as bigint and number", () => {
    assert.equal(decodeScVal(u64(9_007_199_254_740_993n)), 9_007_199_254_740_993n);
    assert.equal(decodeScVal(u32(42)), 42);
    assert.equal(decodeScVal(i128(123_456_789_012_345_678_901n)), 123_456_789_012_345_678_901n);
  });

  test("reads bytes as hex", () => {
    assert.equal(decodeScVal(bytes(0xff, 2)), "ffff");
  });
});

describe("dispute arguments", () => {
  const reason = Uint8Array.from({ length: 32 }, (_, index) => 0xff - index);
  const typeName = (scv: xdr.ScVal): string => (scv as unknown as { type: string }).type;

  test("encodes caller first, then id, index and the 32-byte reason", () => {
    const args = disputeArgs(PAYEE_ADDRESS, 42, 1, reason);
    assert.equal(args.length, 4);
    assert.equal(typeName(args[0]!), "scvAddress");
    assert.equal(Address.fromScVal(args[0]!).toString(), PAYEE_ADDRESS);
    assert.equal(typeName(args[1]!), "scvU64");
    assert.equal(asBigInt(args[1]!), 42n);
    assert.equal(typeName(args[2]!), "scvU32");
    assert.equal(asNumber(args[2]!), 1);
    assert.equal(typeName(args[3]!), "scvBytes");
    assert.deepEqual(asBytes(args[3]!), reason);
  });

  test("the payee encoder differs from the client encoder only by the caller address", () => {
    const asPayee = disputeArgs(PAYEE_ADDRESS, 7, 0, reason);
    const asClient = disputeArgs(CLIENT_ADDRESS, 7, 0, reason);
    assert.equal(Address.fromScVal(asPayee[0]!).toString(), PAYEE_ADDRESS);
    assert.equal(Address.fromScVal(asClient[0]!).toString(), CLIENT_ADDRESS);
    assert.deepEqual(asPayee.slice(1), asClient.slice(1));
  });

  test("rejects a reason that is not 32 bytes before it reaches the network", () => {
    assert.throws(() => disputeArgs(PAYEE_ADDRESS, 1, 0, Uint8Array.from([1, 2, 3])), /32 bytes/);
  });
});
