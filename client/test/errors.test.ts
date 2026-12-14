import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  CONTRACT_ERRORS,
  PactaError,
  contractErrorCode,
  toPactaError,
} from "../src/errors.js";

/**
 * The contract's error numbers are part of the ABI (`contracts/pacta/src/errors.rs`):
 * 1..23 are frozen, and NotInitialized (24) and Overflow (25) appended in v4.
 */

const NAMES = [
  "NotAdmin",
  "FeeTooHigh",
  "BadConfig",
  "NotClient",
  "NotPayee",
  "EscrowNotFound",
  "MilestoneIndex",
  "WrongState",
  "AlreadyFunded",
  "NotFunded",
  "WindowClosed",
  "WindowOpen",
  "NotJuror",
  "AlreadyCommitted",
  "NotCommitted",
  "BadReveal",
  "NotAssigned",
  "StakeLocked",
  "ClaimExpired",
  "AlreadyClaimed",
  "BadSecret",
  "NoJurors",
  "JurorLimit",
  "NotInitialized",
  "Overflow",
];

describe("contract error mapping", () => {
  test("codes 1..25 map to the contract's variants, in order", () => {
    assert.deepEqual(Object.keys(CONTRACT_ERRORS).map(Number), NAMES.map((_, index) => index + 1));
    assert.deepEqual(
      NAMES.map((_, index) => CONTRACT_ERRORS[index + 1]),
      NAMES,
    );
  });

  test("JurorLimit is 23, NotInitialized 24 and Overflow 25", () => {
    assert.equal(CONTRACT_ERRORS[22], "NoJurors");
    assert.equal(CONTRACT_ERRORS[23], "JurorLimit");
    assert.equal(CONTRACT_ERRORS[24], "NotInitialized");
    assert.equal(CONTRACT_ERRORS[25], "Overflow");
  });

  test("the new error renders its name and code once", () => {
    const error = new PactaError("register_juror failed", { code: 23 });
    assert.equal(error.message, "register_juror failed [JurorLimit #23]");
    assert.equal(error.contractError, "JurorLimit");
    assert.equal(error.code, 23);
  });

  test("v4 errors render their names and codes once", () => {
    const notInitialized = new PactaError("get_config failed", { code: 24 });
    assert.equal(notInitialized.message, "get_config failed [NotInitialized #24]");
    assert.equal(notInitialized.contractError, "NotInitialized");
    const overflow = new PactaError("settle failed", { code: 25 });
    assert.equal(overflow.message, "settle failed [Overflow #25]");
    assert.equal(overflow.contractError, "Overflow");
    assert.equal(overflow.code, 25);
  });

  test("an unknown code is labelled, not dropped", () => {
    const error = new PactaError("future", { code: 99 });
    assert.equal(error.message, "future [Unknown(99) #99]");
    assert.equal(error.contractError, "Unknown(99)");
  });

  test("reads the code out of a host error", () => {
    assert.equal(contractErrorCode("HostError: Error(Contract, #23)"), 23);
    assert.equal(contractErrorCode("HostError: Error(Contract, #24)"), 24);
    assert.equal(contractErrorCode("HostError: Error(Contract, #25)"), 25);
    assert.equal(contractErrorCode("Error(Contract, #11)"), 11);
    assert.equal(contractErrorCode("contract error: 14"), 14);
    assert.equal(contractErrorCode("something else"), null);
  });

  test("toPactaError attaches the code and keeps the original context", () => {
    const converted = toPactaError(new Error("simulation failed: Error(Contract, #23)"), "dispute");
    assert.ok(converted instanceof PactaError);
    assert.equal(converted.code, 23);
    assert.match(converted.message, /^dispute: simulation failed.*\[JurorLimit #23\]$/);
  });
});
