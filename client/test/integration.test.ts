import assert from "node:assert/strict";
import { test } from "node:test";

import { Asset } from "@stellar/stellar-sdk";

import { createActor } from "../src/actors.js";
import { ensureTrustline, payAsset, readAssetBalance } from "../src/asset.js";
import { loadDeployment } from "../src/deployment.js";
import { claimHash, claimSecret, sha256 } from "../src/hash.js";
import { keypairOf, loadKeys } from "../src/keys.js";
import { releasePayout } from "../src/money.js";
import { UNIT } from "../src/network.js";
import { PactaClient } from "../src/pacta.js";

/**
 * The smallest end-to-end flow against the deployed testnet contract.
 *
 * Run with: PACTA_NETWORK=testnet npm test
 * It creates two throwaway accounts, funds them with the demo stablecoin and spends
 * testnet value, so it stays opt-in.
 */

const enabled = process.env.PACTA_NETWORK === "testnet";
const gated = enabled ? test : test.skip;

gated("create, fund, submit and approve against the deployed contract", { timeout: 300_000 }, async () => {
  const deployment = loadDeployment();
  assert.ok(deployment, "deployments/testnet.json is missing; run npm run deploy first");
  const keys = loadKeys();
  assert.ok(keys, "~/.pacta/keys/testnet.json is missing; run npm run deploy first");

  const asset = new Asset(deployment.asset.code, keys.issuer.public);
  const distributor = keypairOf(keys.distributor);
  const deployer = keypairOf(keys.deployer);

  const clientActor = await createActor("integration client");
  const payeeActor = await createActor("integration payee");
  await ensureTrustline(clientActor.keypair, asset);
  await ensureTrustline(payeeActor.keypair, asset);
  await payAsset(distributor, asset, [
    { to: clientActor.publicKey, amount: 20n * UNIT },
    { to: payeeActor.publicKey, amount: 0n },
  ]);

  const pacta = new PactaClient({
    contractId: deployment.contractId,
    source: deployer.publicKey(),
  });

  const amount = 10n * UNIT;
  const created = await pacta.create(clientActor.keypair, {
    kind: "Address",
    address: payeeActor.publicKey,
  }, [amount]);
  assert.ok(created.escrowId > 0, "create_escrow returned no id");

  await pacta.fund(clientActor.keypair, created.escrowId);
  await pacta.submit(payeeActor.keypair, created.escrowId, 0, sha256("integration evidence"));

  const config = await pacta.readConfig();
  const before = await readAssetBalance(payeeActor.publicKey, asset);
  await pacta.approve(clientActor.keypair, created.escrowId, 0);

  const escrow = await pacta.getEscrow(created.escrowId);
  const expected = releasePayout(amount, config.feeBps);
  const state = escrow.milestones[0]?.state;
  assert.equal(state?.kind, "Approved");
  assert.equal(state?.kind === "Approved" ? state.released : 0n, expected.toPayee);

  const after = await readAssetBalance(payeeActor.publicKey, asset);
  assert.equal(after - before, expected.toPayee);

  // Claim link: commit sha256(secret || dest), wait one ledger, reveal to a fresh account.
  const destActor = await createActor("integration claim destination");
  await ensureTrustline(destActor.keypair, asset);
  const secret = claimSecret();
  const linkAmount = 5n * UNIT;
  const linkEscrow = await pacta.create(
    clientActor.keypair,
    { kind: "Claim", hash: claimHash(secret) },
    [linkAmount],
  );
  await pacta.fund(clientActor.keypair, linkEscrow.escrowId);
  await pacta.submit(clientActor.keypair, linkEscrow.escrowId, 0, sha256("integration claim evidence"));
  await pacta.approve(clientActor.keypair, linkEscrow.escrowId, 0);

  const destBefore = await readAssetBalance(destActor.publicKey, asset);
  const link = await pacta.claimLink(destActor.keypair, linkEscrow.escrowId, 0, secret, destActor.publicKey);
  const destAfter = await readAssetBalance(destActor.publicKey, asset);
  assert.ok(link.commit.hash && link.reveal.hash, "claimLink did not return both transaction hashes");
  assert.ok(link.reveal.ledger > link.commit.ledger, "the reveal did not land in a later ledger than its commit");
  assert.ok(link.reveal.ledger < link.commit.ledger + 30, "the reveal landed outside the 30-ledger claim window");
  assert.equal(
    destAfter - destBefore,
    releasePayout(linkAmount, config.feeBps).toPayee,
    "the fresh account did not receive the net claim amount",
  );
});
