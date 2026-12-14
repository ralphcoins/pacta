import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { createHash } from "node:crypto";

import {
  claimCommitHash,
  claimHash,
  claimSecret,
  commitHash,
  fromHex,
  randomBytes32,
  sha256,
  sha256Hex,
  toHex,
  verdictFromTag,
  verdictTag,
} from "../src/hash.js";

describe("sha256", () => {
  test("matches the known digest of the empty string", () => {
    assert.equal(
      sha256Hex(""),
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
  });

  test("matches the known digest of 'abc'", () => {
    assert.equal(
      sha256Hex("abc"),
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  test("hashes raw bytes exactly like node:crypto", () => {
    const bytes = Uint8Array.from([0, 1, 2, 250, 255]);
    assert.equal(
      toHex(sha256(bytes)),
      createHash("sha256").update(Buffer.from(bytes)).digest("hex"),
    );
  });

  test("returns 32 bytes", () => {
    assert.equal(sha256("pacta").length, 32);
  });
});

describe("hex", () => {
  test("round-trips arbitrary bytes", () => {
    const bytes = randomBytes32();
    assert.deepEqual(fromHex(toHex(bytes)), bytes);
  });

  test("accepts a 0x prefix", () => {
    assert.deepEqual(fromHex("0x00ff"), Uint8Array.from([0, 255]));
  });

  test("rejects odd-length and non-hex input", () => {
    assert.throws(() => fromHex("abc"), /not a hex string/);
    assert.throws(() => fromHex("zz"), /not a hex string/);
  });
});

describe("claim links", () => {
  test("claimSecret returns 32 random bytes", () => {
    const first = claimSecret();
    const second = claimSecret();
    assert.equal(first.length, 32);
    assert.notDeepEqual(first, second);
  });

  test("claimHash is sha256(secret), the value the contract stores", () => {
    const secret = randomBytes32();
    assert.deepEqual(claimHash(secret), sha256(secret));
    assert.equal(claimHash(secret).length, 32);
  });

  test("claimHash rejects a secret that is not 32 bytes", () => {
    assert.throws(() => claimHash(Uint8Array.from([1, 2, 3])), /claim secret must be 32 bytes/);
  });
});

describe("claim commit hash", () => {
  const PAYEE_ADDRESS = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
  const CONTRACT_ADDRESS = "CC6YF4UTCIUEY7AKJPQI6HNKPKF4WANBUX7UQRJCGKBZBXVOUEJHPTB3";
  const FIXED_SECRET = Uint8Array.from({ length: 32 }, (_, index) => index);

  test("pins sha256(secret || utf8(dest_strkey)) for a fixed secret and G account", () => {
    assert.equal(
      toHex(claimCommitHash(FIXED_SECRET, PAYEE_ADDRESS)),
      "36738356455e551acf307407298a97d474ba64e3b8b3b5aa63299e3bc6b95433",
    );
  });

  test("the same rule holds for a C contract destination", () => {
    assert.equal(
      toHex(claimCommitHash(FIXED_SECRET, CONTRACT_ADDRESS)),
      "f843baaffd407734c6b17dee2a55f5d8de4749a0bc50b989aeb7c220f2f4e9e1",
    );
  });

  test("is sha256 over the raw 32 secret bytes followed by the UTF-8 strkey", () => {
    const secret = randomBytes32();
    const expected = createHash("sha256")
      .update(Buffer.concat([Buffer.from(secret), Buffer.from(PAYEE_ADDRESS, "utf8")]))
      .digest("hex");
    assert.equal(toHex(claimCommitHash(secret, PAYEE_ADDRESS)), expected);
  });

  test("binds the destination, so the same secret commits differently per address", () => {
    assert.notEqual(
      toHex(claimCommitHash(FIXED_SECRET, PAYEE_ADDRESS)),
      toHex(claimCommitHash(FIXED_SECRET, CONTRACT_ADDRESS)),
    );
  });

  test("rejects a secret that is not 32 bytes and an empty destination", () => {
    assert.throws(() => claimCommitHash(Uint8Array.from([1, 2, 3]), PAYEE_ADDRESS), /claim secret must be 32 bytes/);
    assert.throws(() => claimCommitHash(FIXED_SECRET, ""), /claim destination/);
  });
});

describe("commit-reveal", () => {
  test("verdict tags match the contract: Release 0, Refund 1, Split 2", () => {
    assert.equal(verdictTag("Release"), 0);
    assert.equal(verdictTag("Refund"), 1);
    assert.equal(verdictTag("Split"), 2);
    assert.equal(verdictFromTag(0), "Release");
    assert.equal(verdictFromTag(1), "Refund");
    assert.equal(verdictFromTag(2), "Split");
    assert.throws(() => verdictFromTag(3), /unknown verdict tag/);
  });

  test("commitHash is sha256(tag || salt)", () => {
    const salt = Uint8Array.from({ length: 32 }, (_, index) => index);
    const expected = createHash("sha256")
      .update(Buffer.concat([Buffer.from([1]), Buffer.from(salt)]))
      .digest("hex");
    assert.equal(toHex(commitHash("Refund", salt)), expected);
  });

  test("the tag is the first byte, so the same salt commits differently per verdict", () => {
    const salt = randomBytes32();
    const hashes = [commitHash("Release", salt), commitHash("Refund", salt), commitHash("Split", salt)];
    assert.equal(new Set(hashes.map(toHex)).size, 3);
  });

  test("a different salt gives a different commitment", () => {
    assert.notDeepEqual(commitHash("Release", randomBytes32()), commitHash("Release", randomBytes32()));
  });

  test("rejects a salt that is not 32 bytes", () => {
    assert.throws(() => commitHash("Release", Uint8Array.from([1])), /salt must be 32 bytes/);
  });
});
