import { createHash, randomBytes } from "node:crypto";

import type { VerdictName } from "./types.js";

/** sha256 over arbitrary bytes (or a UTF-8 string). */
export function sha256(data: Uint8Array | string): Uint8Array {
  const input = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
  return new Uint8Array(createHash("sha256").update(input).digest());
}

export function sha256Hex(data: Uint8Array | string): string {
  return toHex(sha256(data));
}

export function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

export function fromHex(hex: string): Uint8Array {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (clean.length % 2 !== 0 || /[^0-9a-fA-F]/.test(clean)) {
    throw new Error(`not a hex string: ${hex}`);
  }
  return new Uint8Array(Buffer.from(clean, "hex"));
}

/** 32 random bytes from the platform CSPRNG. */
export function randomBytes32(): Uint8Array {
  return new Uint8Array(randomBytes(32));
}

/**
 * The secret behind a claim link. The client keeps it, funds an escrow whose payee is
 * `claimHash(secret)`, and hands the secret to the payee however it likes.
 */
export function claimSecret(): Uint8Array {
  return randomBytes32();
}

export function claimHash(secret: Uint8Array): Uint8Array {
  assertBytes32(secret, "claim secret");
  return sha256(secret);
}

/**
 * The commitment a claim-link holder publishes before revealing:
 * `sha256(secret || utf8(dest_strkey))`, matching `escrow::claim_commitment` in the
 * contract. The destination is inside the hash, so a copied reveal transaction cannot
 * be redirected to another address, and the commit reveals neither half.
 */
export function claimCommitHash(secret: Uint8Array, dest: string): Uint8Array {
  assertBytes32(secret, "claim secret");
  if (typeof dest !== "string" || dest.length === 0) {
    throw new Error("claim destination must be a Stellar address string");
  }
  const destBytes = Buffer.from(dest, "utf8");
  const preimage = new Uint8Array(secret.length + destBytes.length);
  preimage.set(secret, 0);
  preimage.set(destBytes, secret.length);
  return sha256(preimage);
}

/** Verdict tags on chain: 0 = Release, 1 = Refund, 2 = Split. */
export function verdictTag(verdict: VerdictName): number {
  switch (verdict) {
    case "Release":
      return 0;
    case "Refund":
      return 1;
    case "Split":
      return 2;
    default:
      throw new Error(`unknown verdict: ${String(verdict)}`);
  }
}

export function verdictFromTag(tag: number): VerdictName {
  switch (tag) {
    case 0:
      return "Release";
    case 1:
      return "Refund";
    case 2:
      return "Split";
    default:
      throw new Error(`unknown verdict tag: ${tag}`);
  }
}

/**
 * Commit value for a jury vote: `sha256(tag || salt)`, matching `jury::commit_hash`
 * in the contract. The salt is 32 bytes and stays with the juror until the reveal.
 */
export function commitHash(verdict: VerdictName, salt: Uint8Array): Uint8Array {
  assertBytes32(salt, "salt");
  const preimage = new Uint8Array(33);
  preimage[0] = verdictTag(verdict);
  preimage.set(salt, 1);
  return sha256(preimage);
}

function assertBytes32(bytes: Uint8Array, what: string): void {
  if (!(bytes instanceof Uint8Array) || bytes.length !== 32) {
    throw new Error(`${what} must be 32 bytes, got ${bytes?.length ?? "nothing"}`);
  }
}
