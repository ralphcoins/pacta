import assert from "node:assert/strict";
import { test } from "node:test";

import { Keypair } from "@stellar/stellar-sdk";

import { claimCommitHash } from "../src/hash.js";
import { PactaClient, type TxSummary } from "../src/pacta.js";

/** The deployed testnet contract id: a valid `C...` strkey, so `new Contract()` accepts it. */
const CONTRACT_ID = "CDVWLJJK35V5ISIFYYKTPJZXKOC6HIW2CW5GN43UB5XNFDQ2M3TEWUYR";

const signer = Keypair.random();
const dest = Keypair.random().publicKey();

function secretBytes(fill: number): Uint8Array {
  return new Uint8Array(32).fill(fill);
}

function summary(hash: string, ledger: number): TxSummary {
  return { hash, ledger, explorerUrl: `https://example.test/${hash}` };
}

/**
 * A claim link is two transactions and the order is the security property: the
 * commitment must be on chain before the secret is published, and the reveal must land
 * in a later ledger. Nothing here touches the network.
 */
class LinkStub extends PactaClient {
  readonly calls: string[] = [];
  committed: Uint8Array | null = null;
  waitedFor: number | null = null;
  revealedWith: { secret: string; dest: string } | null = null;
  commitError: Error | null = null;

  constructor() {
    super({ contractId: CONTRACT_ID, source: signer.publicKey() });
  }

  override async claimCommit(
    _signer: Keypair,
    _id: number,
    _index: number,
    commit: Uint8Array,
  ): Promise<TxSummary> {
    this.calls.push("claim_commit");
    this.committed = commit;
    if (this.commitError) throw this.commitError;
    return summary("c0mmit", 500);
  }

  override async waitForNextLedger(ledger: number): Promise<number> {
    this.calls.push("wait");
    this.waitedFor = ledger;
    return ledger + 1;
  }

  override async claim(
    _signer: Keypair,
    _id: number,
    _index: number,
    secret: Uint8Array,
    destination: string,
  ): Promise<TxSummary> {
    this.calls.push("claim");
    this.revealedWith = { secret: Buffer.from(secret).toString("hex"), dest: destination };
    return summary("reveal", 502);
  }
}

test("claimLink commits, waits for a later ledger, then reveals", async () => {
  const client = new LinkStub();
  const secret = secretBytes(7);

  const link = await client.claimLink(signer, 9, 1, secret, dest);

  assert.deepEqual(client.calls, ["claim_commit", "wait", "claim"]);
  assert.equal(client.waitedFor, 500, "the wait must be for the ledger the commit landed in");
  assert.equal(
    Buffer.from(client.committed ?? new Uint8Array()).toString("hex"),
    Buffer.from(claimCommitHash(secret, dest)).toString("hex"),
    "the commitment must be sha256(secret || utf8(dest))",
  );
  assert.equal(client.revealedWith?.secret, Buffer.from(secret).toString("hex"));
  assert.equal(client.revealedWith?.dest, dest);
  assert.equal(link.commit.ledger, 500);
  assert.equal(link.reveal.ledger, 502);
});

test("a failed commit does not reveal the secret", async () => {
  const client = new LinkStub();
  client.commitError = new Error("AlreadyCommitted");

  await assert.rejects(client.claimLink(signer, 9, 1, secretBytes(8), dest), /AlreadyCommitted/);
  assert.deepEqual(client.calls, ["claim_commit"]);
  assert.equal(client.revealedWith, null);
});

test("claimLink rejects a secret that is not 32 bytes before any call", async () => {
  const client = new LinkStub();
  await assert.rejects(
    client.claimLink(signer, 9, 1, new Uint8Array(31), dest),
    /claim secret must be 32 bytes/,
  );
  assert.deepEqual(client.calls, []);
});

test("waitForNextLedger only accepts a strictly later ledger", async () => {
  class LedgerStub extends PactaClient {
    private readonly ledgers: number[];

    constructor(ledgers: number[]) {
      super({ contractId: CONTRACT_ID, source: signer.publicKey() });
      this.ledgers = ledgers;
    }

    override async latestLedger(): Promise<number> {
      return this.ledgers.length > 0 ? (this.ledgers.shift() as number) : 0;
    }
  }

  const client = new LedgerStub([77, 77, 78]);
  assert.equal(await client.waitForNextLedger(77, 10_000), 78);
  await assert.rejects(new LedgerStub([77]).waitForNextLedger(77, 50), /no ledger after 77/);
});
