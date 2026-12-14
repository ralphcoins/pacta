import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  bpsOf,
  fee,
  formatUnits,
  jurorFee,
  parseUnits,
  platformFee,
  releasePayout,
  shareJurorFee,
  splitPreview,
  toDecimalString,
  verdictPayout,
} from "../src/money.js";

/**
 * These are the exact integers `contracts/pacta/src/test.rs` asserts, so the client's
 * preview cannot drift from the contract's payout.
 */
describe("platform fee", () => {
  test("10_000 at 250 bps is 250 (fee_math_approve_is_exact)", () => {
    assert.equal(platformFee(10_000n, 250), 250n);
  });

  test("1 at 250 bps floors to 0 (fee_math_approve_is_exact)", () => {
    assert.equal(platformFee(1n, 250), 0n);
  });

  test("333 at 250 bps floors 8.325 to 8 (fee_math_approve_is_exact)", () => {
    assert.equal(platformFee(333n, 250), 8n);
  });

  test("7_777 at 250 bps floors 194.425 to 194 (fee_math_auto_approve_is_exact)", () => {
    assert.equal(platformFee(7_777n, 250), 194n);
  });

  test("5_000 at 250 bps is 125 (fee_math_claim_is_exact)", () => {
    assert.equal(platformFee(5_000n, 250), 125n);
  });

  test("never rounds up and never overflows on a large amount", () => {
    const amount = 123_456_789_012_345_678_901n;
    assert.equal(platformFee(amount, 500), bpsOf(amount, 500n));
    assert.equal(platformFee(amount, 500), (amount * 500n) / 10_000n);
  });

  test("a zero rate takes nothing", () => {
    assert.equal(platformFee(1_000_000n, 0), 0n);
  });

  test("fee(amount, bps) is the same function under the spec's name", () => {
    assert.equal(fee(10_000n, 250), 250n);
    assert.equal(fee(333n, 250), platformFee(333n, 250));
  });
});

describe("release payout", () => {
  test("approve: 10_000 with 250 bps pays 9_750 and takes 250", () => {
    assert.deepEqual(releasePayout(10_000n, 250), { toPayee: 9_750n, fee: 250n });
  });

  test("120 units at 250 bps pays 117 and takes 3", () => {
    const unit = 10_000_000n;
    assert.deepEqual(releasePayout(120n * unit, 250), { toPayee: 117n * unit, fee: 3n * unit });
  });

  test("90 units at 250 bps pays 87.75 and takes 2.25", () => {
    const unit = 10_000_000n;
    assert.deepEqual(releasePayout(90n * unit, 250), { toPayee: 877_500_000n, fee: 22_500_000n });
  });
});

describe("juror fee", () => {
  test("2% of the disputed milestone", () => {
    assert.equal(jurorFee(10_000n), 200n);
    assert.equal(jurorFee(10_001n), 200n);
    assert.equal(jurorFee(5_000n), 100n);
    assert.equal(jurorFee(100n), 2n);
  });

  test("is the 2% figure, below the 20% cap", () => {
    const amount = 987_654_321n;
    assert.equal(jurorFee(amount), (amount * 200n) / 10_000n);
    assert.ok(jurorFee(amount) < (amount * 2_000n) / 10_000n);
  });
});

describe("verdict payouts", () => {
  test("Release: 10_000 pays 9_550 with a 200 juror fee and 250 platform fee", () => {
    assert.deepEqual(verdictPayout(10_000n, 200n, 250, "Release"), {
      toPayee: 9_550n,
      toClient: 0n,
      fee: 250n,
    });
  });

  test("Refund: the client gets the amount minus the juror fee, no platform fee", () => {
    assert.deepEqual(verdictPayout(10_000n, 200n, 250, "Refund"), {
      toPayee: 0n,
      toClient: 9_800n,
      fee: 0n,
    });
  });

  test("Split: pool 9_800, payee half 4_900 less a 122 fee, client 4_900", () => {
    assert.deepEqual(verdictPayout(10_000n, 200n, 250, "Split"), {
      toPayee: 4_778n,
      toClient: 4_900n,
      fee: 122n,
    });
  });

  test("Split rounds the payee half down (10_001)", () => {
    assert.deepEqual(verdictPayout(10_001n, 200n, 250, "Split"), {
      toPayee: 4_778n,
      toClient: 4_901n,
      fee: 122n,
    });
  });

  test("splitPreview adds the pool and half it was computed from", () => {
    const preview = splitPreview(10_000n, 250);
    assert.equal(preview.jurorFee, 200n);
    assert.equal(preview.pool, 9_800n);
    assert.equal(preview.payeeHalf, 4_900n);
    assert.equal(preview.toPayee, 4_778n);
    assert.equal(preview.toClient, 4_900n);
    assert.equal(preview.fee, 122n);
  });

  test("every verdict conserves the milestone amount", () => {
    const amount = 33_333_333n;
    for (const verdict of ["Release", "Refund", "Split"] as const) {
      const fee = jurorFee(amount);
      const payout = verdictPayout(amount, fee, 250, verdict);
      assert.equal(payout.toPayee + payout.toClient + fee + payout.fee, amount, verdict);
    }
  });
});

describe("juror fee shares", () => {
  test("200 across three revealers: remainder to the first", () => {
    assert.deepEqual(shareJurorFee(200n, 3), [68n, 66n, 66n]);
  });

  test("200 across two revealers splits evenly", () => {
    assert.deepEqual(shareJurorFee(200n, 2), [100n, 100n]);
  });

  test("20 units across three revealers (the demo's dispute)", () => {
    assert.deepEqual(shareJurorFee(20_000_000n, 3), [6_666_668n, 6_666_666n, 6_666_666n]);
  });

  test("shares always add up to the fee", () => {
    for (const fee of [0n, 1n, 7n, 200n, 6_666_667n]) {
      for (const count of [1, 2, 3, 5]) {
        const total = shareJurorFee(fee, count).reduce((sum, share) => sum + share, 0n);
        assert.equal(total, fee);
      }
    }
  });

  test("rejects a zero revealer count", () => {
    assert.throws(() => shareJurorFee(200n, 0), /positive integer/);
  });
});

describe("unit formatting", () => {
  test("formats stroops with two decimals by default", () => {
    assert.equal(formatUnits(117_0000000n), "117.00");
    assert.equal(formatUnits(0n), "0.00");
    assert.equal(formatUnits(7n), "0.0000007");
    assert.equal(formatUnits(1_234_567_890_123n), "123,456.7890123");
  });

  test("protocol amount strings always carry seven decimals", () => {
    assert.equal(toDecimalString(117_0000000n), "117.0000000");
    assert.equal(toDecimalString(1n), "0.0000001");
  });

  test("parses human amounts into stroops", () => {
    assert.equal(parseUnits("120"), 120_0000000n);
    assert.equal(parseUnits("0.0000001"), 1n);
    assert.equal(parseUnits("87.75"), 877_500_000n);
    assert.equal(parseUnits(toDecimalString(987_654_321n)), 987_654_321n);
  });

  test("rejects too many decimals", () => {
    assert.throws(() => parseUnits("1.00000001"), /too many decimals/);
  });

  test("rejects input with no digits", () => {
    for (const value of ["", " ", ".", "-", "-."]) {
      assert.throws(() => parseUnits(value), /not an amount/);
    }
  });
});
