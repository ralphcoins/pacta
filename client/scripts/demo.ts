import { Asset, Keypair } from "@stellar/stellar-sdk";

import { activateActor, createActors, type Actor } from "../src/actors.js";
import { ensureTrustline, payAsset, readAssetBalance } from "../src/asset.js";
import { DEPLOYMENT_FILE, KEYS_FILE } from "../src/config.js";
import { DEMO_JUROR_TARGET, friendbotCalls, panelHasMajority, planDemoJurors } from "../src/demo.js";
import { loadDeployment, topUpDistributor, type DeploymentRecord } from "../src/deployment.js";
import { assertWasmHashMatches, ensureArtifact, server, wasmHashOf } from "../src/deployer.js";
import { PactaError } from "../src/errors.js";
import {
  claimCommitHash,
  claimHash,
  claimSecret,
  commitHash,
  randomBytes32,
  sha256,
  toHex,
} from "../src/hash.js";
import { keypairOf, loadKeys, loadOrCreateDemoJurors } from "../src/keys.js";
import { formatUnits, jurorFee, platformFee, shareJurorFee } from "../src/money.js";
import { explorerTx, UNIT } from "../src/network.js";
import { PactaClient } from "../src/pacta.js";
import { assert, formatDuration, log, mapLimit, renderTable, shortAddress } from "../src/util.js";
import { sleep } from "../src/tx.js";

/**
 * The judge-facing run: five acts against the deployed testnet contract, every
 * transaction printed with an explorer link, one assertion per act, and a summary.
 *
 * This run deploys nothing. It reads `deployments/testnet.json`, verifies the contract
 * runs the committed artifact's wasm, signs contract calls and classic payments, reuses
 * enough already-registered jurors when the contract has been used before, and creates
 * fresh escrows every time. If a dispute panel is not majority-controlled by this key
 * file, the dispute runs to its vote deadline and settles Split instead of early. Nothing
 * is simulated except the refusals: balances are read back from horizon and the Stellar
 * Asset Contract, and the approval window is waited out for real.
 */

const txs: Array<{ act: string; label: string; hash: string }> = [];
const balancesAtEnd = new Map<string, bigint>();
const actorsByAddress = new Map<string, string>();
const counts = { soroban: 0, classic: 0, friendbot: 0 };

function act(title: string): void {
  console.log("");
  console.log("─".repeat(96));
  console.log(title);
  console.log("─".repeat(96));
}

function note(message: string): void {
  console.log(`  ${message}`);
}

function recordTx(actName: string, label: string, hash: string): void {
  txs.push({ act: actName, label, hash });
  counts.soroban += 1;
  console.log(`  tx ${label.padEnd(30)} ${explorerTx(hash)}`);
}

async function waitForLedger(client: PactaClient, target: number, label: string): Promise<number> {
  let last = 0;
  for (;;) {
    const current = await client.latestLedger();
    if (current >= target) {
      log(`${label}: ledger ${current} reached (target ${target})`);
      return current;
    }
    if (current !== last) {
      log(`${label}: ledger ${current}, waiting for ${target} (~${(target - current) * 5}s)`);
      last = current;
    }
    await sleep(4_000);
  }
}

interface FundedActor extends Actor {
  label: string;
}

/** Create or activate accounts with friendbot, add their trustline, then pay them the asset. */
async function fundActors(
  labels: string[],
  amounts: bigint[],
  asset: Asset,
  distributor: Keypair,
  keypairs?: Keypair[],
): Promise<FundedActor[]> {
  const created = keypairs
    ? await mapLimit(keypairs, 4, async (keypair, index) => activateActor(keypair, labels[index] ?? "actor"))
    : await createActors(labels);
  counts.friendbot += friendbotCalls(created);
  for (const actor of created) actorsByAddress.set(actor.publicKey, actor.label);

  await mapLimit(created, 3, async (actor) => {
    const hash = await ensureTrustline(actor.keypair, asset);
    if (hash) counts.classic += 1;
  });

  const payments = created
    .map((actor, index) => ({ to: actor.publicKey, amount: amounts[index] ?? 0n }))
    .filter((payment) => payment.amount > 0n);
  const paymentTx = await payAsset(distributor, asset, payments);
  if (paymentTx) {
    counts.classic += 1;
    log(`paid ${payments.map((p) => formatUnits(p.amount)).join(", ")} PACTUSD to ${payments.length} account(s) in one transaction`);
  }
  return created.map((actor) => ({ ...actor, label: actor.label }));
}

async function balanceOf(address: string, asset: Asset): Promise<bigint> {
  return readAssetBalance(address, asset);
}

function evidence(label: string): Uint8Array {
  return sha256(`pacta-demo:${label}`);
}

function requireDeployment(): DeploymentRecord {
  const deployment = loadDeployment();
  if (!deployment) {
    throw new Error(
      `no deployment at ${DEPLOYMENT_FILE}. Run: cd client && npm run deploy && npm run demo`,
    );
  }
  return deployment;
}

async function main(): Promise<void> {
  const started = Date.now();
  const deployment = requireDeployment();
  const keys = loadKeys();
  if (!keys) {
    throw new Error(
      `no testnet keys at ${KEYS_FILE}. Run: cd client && npm run deploy && npm run demo`,
    );
  }
  const deployer = keypairOf(keys.deployer);
  const distributor = keypairOf(keys.distributor);
  const asset = new Asset(deployment.asset.code, keys.issuer.public);
  const sac = deployment.asset.sac;

  const artifact = ensureArtifact();
  const artifactHash = wasmHashOf(artifact.wasm);
  const onChainWasm = Buffer.from(
    await server().getContractWasmByContractId(deployment.contractId),
  );
  assertWasmHashMatches(artifactHash, wasmHashOf(onChainWasm), deployment.contractId);

  console.log("Pacta · milestone escrow on Stellar testnet");
  console.log(`contract   ${deployment.contractId}`);
  console.log(`asset      ${asset.getCode()} · SAC ${sac}`);
  console.log(`wasm       sha256 ${artifactHash} (${artifact.wasm.length} bytes, matches the on-chain wasm)`);
  console.log("this run deploys nothing; it signs contract calls and classic payments only");

  const contractId = deployment.contractId;
  const client = new PactaClient({ contractId, source: deployer.publicKey() });
  const config = await client.readConfig();
  console.log(
    `config     fee ${config.feeBps / 100}% · jury ${config.jurorCount} · approval ${config.approvalWindow} ledgers · vote ${config.voteWindow} ledgers · claim expiry ${config.claimExpiry} ledgers`,
  );
  console.log(`treasury   ${config.treasury}`);

  // The treasury is paid every platform fee, and the SAC refuses a transfer to an
  // account without a trustline. Both steps are idempotent.
  const treasuryKeypair = keypairOf(keys.treasury);
  await ensureTrustline(treasuryKeypair, asset);
  const treasuryStart = await balanceOf(config.treasury, asset);
  const escrowsStart = await client.escrowCount();
  await topUpDistributor(keys, asset, 5_000n * UNIT);

  // ------------------------------------------------------------------ act A
  const targetJurors = Math.max(DEMO_JUROR_TARGET, config.jurorCount);
  const demoJurorKeys = loadOrCreateDemoJurors(keys, targetJurors);
  const demoByAddress = new Map(
    demoJurorKeys.map((keypair, index) => [
      keypair.publicKey(),
      { keypair, label: `juror ${index + 1}` },
    ]),
  );
  const registeredBefore = await client.getJurors();
  const plan = planDemoJurors({
    registered: registeredBefore,
    demoJurors: demoJurorKeys.map((keypair) => keypair.publicKey()),
    target: targetJurors,
  });
  const reusedCount = plan.reuseRegistered.length;
  const addedCount = plan.toRegister.length;
  const stakeLabel = config.jurorStake === 50n * UNIT ? "50" : formatUnits(config.jurorStake);
  if (reusedCount === 0) {
    act(
      targetJurors === 4
        ? `ACT A · a jury of four registers, each staking ${stakeLabel} PACTUSD`
        : `ACT A · a jury of ${targetJurors} registers, each staking ${stakeLabel} PACTUSD`,
    );
  } else if (addedCount === 0) {
    act(`ACT A · reusing the ${reusedCount} jurors already registered`);
  } else {
    act(`ACT A · reusing ${reusedCount} registered jurors and adding ${addedCount}`);
  }
  note("Anyone can become a juror by posting a stake. A dispute later draws a panel of");
  note(`${config.jurorCount} from this registry, seeded by the ledger, escrow and milestone.`);
  if (reusedCount > 0) {
    note(
      `${reusedCount} juror${reusedCount === 1 ? "" : "s"} already registered on this contract, so this run reuses ${reusedCount === 1 ? "it" : "them"} instead of registering replacements`,
    );
  }
  if (addedCount > 0) {
    const entries = plan.toRegister.map((address) => {
      const entry = demoByAddress.get(address);
      assert(entry !== undefined, `missing demo key for juror ${address}`);
      return entry;
    });
    const added = await fundActors(
      entries.map((entry) => entry.label),
      entries.map(() => 60n * UNIT),
      asset,
      distributor,
      entries.map((entry) => entry.keypair),
    );
    for (const juror of added) {
      const tx = await client.registerJuror(juror.keypair);
      recordTx("A", `register_juror ${shortAddress(juror.publicKey)}`, tx.hash);
    }
  }

  const jurorList = await client.getJurors();
  const jurorRows: string[][] = [];
  for (const address of jurorList) {
    const owned = demoByAddress.get(address);
    jurorRows.push([
      owned?.label ?? "reused",
      shortAddress(address, 6),
      formatUnits(config.jurorStake),
      formatUnits(await balanceOf(address, asset)),
    ]);
  }
  console.log(renderTable(["juror", "address", "stake", "balance"], jurorRows));
  const registered = new Set(jurorList);
  assert(
    plan.toRegister.every((address) => registered.has(address)),
    "the registry does not list every juror this run registered",
  );
  assert(jurorList.length >= config.jurorCount, "the registry has fewer jurors than the panel size");
  const contractBalanceA = await client.tokenBalance(sac, contractId);
  assert(
    contractBalanceA >= config.jurorStake * BigInt(jurorList.length),
    "the contract does not hold the jurors' stakes",
  );
  if (reusedCount === 0) {
    log(`PASS act A: ${jurorList.length} jurors registered, ${formatUnits(contractBalanceA)} PACTUSD held against their stakes`);
  } else {
    log(
      `PASS act A: ${jurorList.length} jurors registered (${reusedCount} reused, ${addedCount} added), ${formatUnits(contractBalanceA)} PACTUSD held against their stakes`,
    );
  }
  const allRegistryControlled = jurorList.every((address) => demoByAddress.has(address));

  // ------------------------------------------------------------------ act B
  act("ACT B · client funds two milestones, the freelancer submits, the client approves");
  note("The client locks 300 PACTUSD against two milestones (120 + 180). The freelancer");
  note("delivers milestone 0 with an evidence hash; the client approves and the contract");
  note("pays out net of the 2.5% platform fee, which goes to the treasury.");

  const [clientB, payeeB] = await fundActors(
    ["client B (agency)", "payee B (freelancer)"],
    [400n * UNIT, 0n],
    asset,
    distributor,
  );
  const escrowB = await client.create(
    clientB.keypair,
    { kind: "Address", address: payeeB.publicKey },
    [120n * UNIT, 180n * UNIT],
  );
  recordTx("B", `create_escrow #${escrowB.escrowId}`, escrowB.hash);
  const fundB = await client.fund(clientB.keypair, escrowB.escrowId);
  recordTx("B", "fund", fundB.hash);
  const submitB = await client.submit(payeeB.keypair, escrowB.escrowId, 0, evidence("B/0"));
  recordTx("B", "submit milestone 0", submitB.hash);

  const payeeBeforeB = await balanceOf(payeeB.publicKey, asset);
  const treasuryBeforeB = await balanceOf(config.treasury, asset);
  const approveB = await client.approve(clientB.keypair, escrowB.escrowId, 0);
  recordTx("B", "approve milestone 0", approveB.hash);

  const escrowBAfter = await client.getEscrow(escrowB.escrowId);
  const stateB = escrowBAfter.milestones[0]?.state;
  const expectedFee = platformFee(120n * UNIT, config.feeBps);
  const payeeAfterB = await balanceOf(payeeB.publicKey, asset);
  const treasuryAfterB = await balanceOf(config.treasury, asset);
  note(`milestone 0 state: ${stateB?.kind} · 120.00 released, ${formatUnits(expectedFee)} fee to the treasury`);
  note(`payee balance ${formatUnits(payeeBeforeB)} → ${formatUnits(payeeAfterB)} · treasury ${formatUnits(treasuryBeforeB)} → ${formatUnits(treasuryAfterB)}`);
  assert(
    stateB?.kind === "Approved" && stateB.released === 120n * UNIT - expectedFee,
    "milestone 0 is not Approved with the net release the fee math predicts",
  );
  assert(payeeAfterB - payeeBeforeB === 120n * UNIT - expectedFee, "the freelancer was not paid the net amount");
  assert(treasuryAfterB - treasuryBeforeB === expectedFee, "the treasury did not receive the platform fee");
  log(`PASS act B: the freelancer received ${formatUnits(payeeAfterB - payeeBeforeB)} PACTUSD, the treasury ${formatUnits(treasuryAfterB - treasuryBeforeB)}`);
  balancesAtEnd.set(clientB.label, await balanceOf(clientB.publicKey, asset));
  balancesAtEnd.set(payeeB.label, payeeAfterB);

  // ------------------------------------------------------------------ act C
  act(
    allRegistryControlled && config.jurorCount === 3
      ? "ACT C · the freelancer disputes: three jurors commit, reveal Release, settle early"
      : "ACT C · the freelancer disputes: the drawn jury votes and the milestone settles",
  );
  note("The same client opens a 100 PACTUSD escrow and the freelancer submits. The client");
  note("goes quiet, so the FREELANCER — an Address payee — opens the dispute itself: the");
  note("worker-side escalation path. The contract draws a jury from the registry, each");
  if (allRegistryControlled) {
    note("demo-owned juror commits sha256(tag||salt), then reveals. Two matching reveals");
    note("are a majority, so settle fires before the vote window closes.");
  } else {
    note("juror owned by this key file commits sha256(tag||salt) and reveals Release. A");
    note("controlled majority settles early; otherwise the dispute settles Split at the deadline.");
  }

  const escrowC = await client.create(
    clientB.keypair,
    { kind: "Address", address: payeeB.publicKey },
    [100n * UNIT],
  );
  recordTx("C", `create_escrow #${escrowC.escrowId}`, escrowC.hash);
  recordTx("C", "fund", (await client.fund(clientB.keypair, escrowC.escrowId)).hash);
  recordTx(
    "C",
    "submit milestone 0",
    (await client.submit(payeeB.keypair, escrowC.escrowId, 0, evidence("C/0"))).hash,
  );
  note(`disputing caller ${shortAddress(payeeB.publicKey, 6)} (the payee), client ${shortAddress(clientB.publicKey, 6)} signed nothing after funding`);
  recordTx(
    "C",
    "dispute milestone 0 (by the payee)",
    (await client.dispute(payeeB.keypair, escrowC.escrowId, 0, evidence("C/reason"))).hash,
  );

  const disputeOpen = await client.getDispute(escrowC.escrowId, 0);
  assert(disputeOpen !== null, "the contract kept no dispute record");
  note(`panel: ${disputeOpen.jurors.map((address) => shortAddress(address, 6)).join(", ")}`);
  note(`dispute opened at ledger ${disputeOpen.openedLedger}; stored vote deadline ${disputeOpen.voteDeadline}`);
  assert(
    disputeOpen.voteDeadline === disputeOpen.openedLedger + config.voteWindow,
    "the stored vote deadline does not match opened_ledger + vote_window",
  );

  const panel = disputeOpen.jurors;
  const controlled = panel
    .map((address) => ({ address, entry: demoByAddress.get(address) }))
    .filter(
      (item): item is { address: string; entry: { keypair: Keypair; label: string } } =>
        item.entry !== undefined,
    );
  const canSettleEarly = panelHasMajority(controlled.length, panel.length);
  if (controlled.length < panel.length) {
    note(
      `${controlled.length} of ${panel.length} panel jurors are owned by this key file; ${panel.length - controlled.length} were reused from an earlier run`,
    );
    if (!canSettleEarly) {
      note("that is not a majority, so the dispute runs the full vote window and settles Split");
    }
  }

  const salts = new Map<string, Uint8Array>();
  for (const { address, entry } of controlled) {
    const salt = randomBytes32();
    salts.set(address, salt);
    const tx = await client.commitVote(
      entry.keypair,
      escrowC.escrowId,
      0,
      commitHash("Release", salt),
    );
    recordTx("C", `commit_vote ${shortAddress(address, 6)}`, tx.hash);
  }

  if (controlled.length > 0) {
    await waitForLedger(client, disputeOpen.openedLedger + 1, "vote window open");
  }

  const jurorBalancesBefore = new Map<string, bigint>();
  for (const { address } of controlled) {
    jurorBalancesBefore.set(address, await balanceOf(address, asset));
  }
  for (const { address, entry } of controlled) {
    const salt = salts.get(address);
    if (!salt) throw new Error("missing salt");
    const tx = await client.revealVote(entry.keypair, escrowC.escrowId, 0, "Release", salt);
    recordTx("C", `reveal_vote Release ${shortAddress(address, 6)}`, tx.hash);
  }

  if (controlled.length > 0) {
    const disputeRevealed = await client.getDispute(escrowC.escrowId, 0);
    assert(disputeRevealed?.votesRevealed === controlled.length, "not every reveal landed");
  }
  if (!canSettleEarly) {
    await waitForLedger(client, disputeOpen.voteDeadline, "vote window closed");
  }
  const settleC = await client.settle(clientB.keypair, escrowC.escrowId, 0);
  recordTx("C", "settle", settleC.hash);

  const escrowCAfter = await client.getEscrow(escrowC.escrowId);
  const disputeSettled = await client.getDispute(escrowC.escrowId, 0);
  const stateC = escrowCAfter.milestones[0]?.state;
  const feeC = jurorFee(100n * UNIT);
  const revealers = controlled.map((item) => item.address);
  const shares = revealers.length > 0 ? shareJurorFee(feeC, revealers.length) : [];
  const jurorDeltas = await Promise.all(
    revealers.map(
      async (address) => (await balanceOf(address, asset)) - (jurorBalancesBefore.get(address) ?? 0n),
    ),
  );
  const expectedVerdict = canSettleEarly ? "Release" : "Split";
  note(`verdict: ${disputeSettled?.verdict} · milestone state: ${stateC?.kind}`);
  if (revealers.length > 0) {
    note(`juror fee pool ${formatUnits(feeC)} PACTUSD, split ${shares.map((share) => formatUnits(share)).join(" / ")}`);
    note(`each revealer received ${jurorDeltas.map((delta) => formatUnits(delta)).join(" / ")}`);
  } else {
    note(`no juror owned by this key file sat on the panel; the ${formatUnits(feeC)} PACTUSD juror fee goes to the treasury`);
  }
  note(`settled at ledger ${settleC.ledger}; the stored vote deadline was ${disputeOpen.voteDeadline}`);
  assert(disputeSettled?.verdict === expectedVerdict, `the verdict is not ${expectedVerdict}`);
  assert(stateC?.kind === "Settled", "the milestone is not Settled");
  assert(disputeSettled?.voteDeadline === disputeOpen.voteDeadline, "the settled dispute lost its stored vote deadline");
  if (canSettleEarly) {
    assert(settleC.ledger < disputeOpen.voteDeadline, "the settlement was not early");
  } else {
    assert(settleC.ledger >= disputeOpen.voteDeadline, "the Split settled before the vote deadline");
  }
  if (revealers.length > 0) {
    assert(
      jurorDeltas.reduce((total, delta) => total + delta, 0n) === feeC,
      "the juror fees paid do not add up to the juror fee",
    );
    assert(jurorDeltas.every((delta) => delta > 0n), "a revealing juror was not paid");
  }
  if (canSettleEarly) {
    log(`PASS act C: Release verdict settled early at ledger ${settleC.ledger}, ${formatUnits(feeC)} split between ${revealers.length} revealers`);
  } else {
    log(`PASS act C: Split verdict settled at the vote deadline ledger ${settleC.ledger} with ${revealers.length} controlled revealer(s)`);
  }
  const firstRevealer = revealers[0] ?? config.treasury;
  balancesAtEnd.set(
    `juror (${shortAddress(firstRevealer, 4)}, ${revealers.length > 0 ? "revealer" : "treasury"})`,
    await balanceOf(firstRevealer, asset),
  );

  // ------------------------------------------------------------------ act D
  act("ACT D · silence is approval: the client never acts and the freelancer is paid");
  note(`A client funds 150 PACTUSD in two milestones and then goes quiet. ${config.approvalWindow} ledgers`);
  note("(~1 minute) after the freelancer submits, anyone may call auto_approve. The demo");
  note("waits out real ledger closes and the freelancer releases the milestone itself.");

  const [silentClient, freelancer] = await fundActors(
    ["client D (silent)", "payee D (freelancer)"],
    [300n * UNIT, 0n],
    asset,
    distributor,
  );
  const escrowD = await client.create(
    silentClient.keypair,
    { kind: "Address", address: freelancer.publicKey },
    [90n * UNIT, 60n * UNIT],
  );
  recordTx("D", `create_escrow #${escrowD.escrowId}`, escrowD.hash);
  recordTx("D", "fund", (await client.fund(silentClient.keypair, escrowD.escrowId)).hash);
  const submitD = await client.submit(freelancer.keypair, escrowD.escrowId, 0, evidence("D/0"));
  recordTx("D", "submit milestone 0", submitD.hash);

  const escrowDSubmitted = await client.getEscrow(escrowD.escrowId);
  const stateD = escrowDSubmitted.milestones[0]?.state;
  assert(stateD?.kind === "Submitted", "milestone 0 was not submitted");
  const submittedLedger = stateD.submittedLedger;
  const target = stateD.approvalDeadline;
  assert(
    target === submittedLedger + config.approvalWindow,
    "the stored approval deadline does not match submitted_ledger + approval_window",
  );
  note(`submitted at ledger ${submittedLedger}; stored approval deadline ${target}, auto-approval opens there`);
  await waitForLedger(client, target, "approval window");

  const freelancerBeforeD = await balanceOf(freelancer.publicKey, asset);
  const treasuryBeforeD = await balanceOf(config.treasury, asset);
  const autoTx = await client.autoApprove(freelancer.keypair, escrowD.escrowId, 0);
  recordTx("D", "auto_approve (by the freelancer)", autoTx.hash);
  const escrowDAfter = await client.getEscrow(escrowD.escrowId);
  const stateDAfter = escrowDAfter.milestones[0]?.state;
  const feeD = platformFee(90n * UNIT, config.feeBps);
  const freelancerAfterD = await balanceOf(freelancer.publicKey, asset);
  const treasuryAfterD = await balanceOf(config.treasury, asset);
  note(`client D signed nothing after funding; milestone 0 is now ${stateDAfter?.kind}`);
  note(`freelancer ${formatUnits(freelancerBeforeD)} → ${formatUnits(freelancerAfterD)} · treasury +${formatUnits(treasuryAfterD - treasuryBeforeD)}`);
  assert(
    stateDAfter?.kind === "Approved" && stateDAfter.released === 90n * UNIT - feeD,
    "the milestone was not auto-approved at the expected net amount",
  );
  assert(freelancerAfterD - freelancerBeforeD === 90n * UNIT - feeD, "the freelancer was not paid");
  assert(treasuryAfterD - treasuryBeforeD === feeD, "the platform fee was not charged");
  log(`PASS act D: auto_approve paid the freelancer ${formatUnits(freelancerAfterD - freelancerBeforeD)} PACTUSD without the client acting`);
  balancesAtEnd.set(silentClient.label, await balanceOf(silentClient.publicKey, asset));
  balancesAtEnd.set(freelancer.label, freelancerAfterD);

  // ------------------------------------------------------------------ act E
  act("ACT E · a claim link pays a brand-new account in two transactions");
  note("The client funds an escrow whose payee is Claim(sha256(secret)): the contract holds");
  note("the value. The holder first commits sha256(secret || utf8(dest)), which reveals");
  note("neither the secret nor the address, then reveals (secret, dest) one ledger later.");
  note("The destination is inside the commitment, so a copied reveal cannot be redirected.");

  const [clientE] = await fundActors(["client E (claim link)"], [200n * UNIT], asset, distributor);
  const secret = claimSecret();
  const hash = claimHash(secret);
  note(`secret ${Buffer.from(secret).toString("hex")}`);
  note(`claim hash sha256(secret) ${Buffer.from(hash).toString("hex")}`);

  const heldBeforeFund = await client.tokenBalance(sac, contractId);
  const escrowE = await client.create(
    clientE.keypair,
    { kind: "Claim", hash },
    [80n * UNIT],
  );
  recordTx("E", `create_escrow #${escrowE.escrowId}`, escrowE.hash);
  recordTx("E", "fund", (await client.fund(clientE.keypair, escrowE.escrowId)).hash);
  recordTx("E", "submit milestone 0", (await client.submit(clientE.keypair, escrowE.escrowId, 0, evidence("E/0"))).hash);

  const heldAfterFund = await client.tokenBalance(sac, contractId);
  const treasuryBeforeE = await balanceOf(config.treasury, asset);
  const approveE = await client.approve(clientE.keypair, escrowE.escrowId, 0);
  recordTx("E", "approve milestone 0 (the contract holds it)", approveE.hash);
  const heldAfterApprove = await client.tokenBalance(sac, contractId);
  const treasuryAfterApproveE = await balanceOf(config.treasury, asset);
  note(`contract balance ${formatUnits(heldBeforeFund)} → ${formatUnits(heldAfterFund)} on funding, unchanged at ${formatUnits(heldAfterApprove)} on approval: the 80.00 is held, not paid`);
  assert(heldAfterFund - heldBeforeFund === 80n * UNIT, "the contract did not take custody of the funded amount");
  assert(heldAfterApprove === heldAfterFund, "approving a claim-link milestone moved funds");
  assert(treasuryAfterApproveE === treasuryBeforeE, "the platform fee was taken before the link was claimed");

  const [dest] = await fundActors(["payee E (brand-new claim account)"], [0n], asset, distributor);
  const destBefore = await balanceOf(dest.publicKey, asset);
  const commit = claimCommitHash(secret, dest.publicKey);
  note(`claim commit sha256(secret || utf8(dest)) ${toHex(commit)}`);
  note(`claimant ${shortAddress(dest.publicKey, 6)} balance before the link ${formatUnits(destBefore)}`);
  const link = await client.claimLink(dest.keypair, escrowE.escrowId, 0, secret, dest.publicKey);
  recordTx("E", "claim_commit (permissionless)", link.commit.hash);
  recordTx("E", "claim (reveal secret + dest)", link.reveal.hash);
  const destAfter = await balanceOf(dest.publicKey, asset);
  const feeE = platformFee(80n * UNIT, config.feeBps);
  note(`commit landed in ledger ${link.commit.ledger}, reveal in ledger ${link.reveal.ledger} (window closes at ${link.commit.ledger + 30})`);
  note(`claimant ${shortAddress(dest.publicKey, 6)} balance ${formatUnits(destBefore)} → ${formatUnits(destAfter)}`);
  assert(link.reveal.ledger > link.commit.ledger, "the reveal did not land in a later ledger than its commit");
  assert(link.reveal.ledger < link.commit.ledger + 30, "the reveal landed outside the 30-ledger claim window");
  assert(destAfter - destBefore === 80n * UNIT - feeE, "the claimant did not receive the net amount");
  assert(
    (await balanceOf(config.treasury, asset)) - treasuryBeforeE === feeE,
    "the platform fee was not taken at claim time",
  );
  const heldAfterClaim = await client.tokenBalance(sac, contractId);
  note(`contract balance after the claim ${formatUnits(heldAfterClaim)} (the held 80.00 has left)`);
  assert(heldAfterClaim === heldBeforeFund, "the contract still holds the claimed value");

  let refusal: PactaError | null = null;
  try {
    await client.claim(clientE.keypair, escrowE.escrowId, 0, secret, dest.publicKey);
  } catch (error) {
    refusal = error instanceof PactaError ? error : new PactaError(String(error));
  }
  assert(refusal !== null && refusal.code === 20, "a second claim was not refused with AlreadyClaimed");
  note(`second claim refused by the contract: ${refusal?.contractError} (#${refusal?.code})`);
  log(`PASS act E: a new account claimed ${formatUnits(destAfter - destBefore)} PACTUSD through the two-transaction link; the link is single-use`);
  balancesAtEnd.set(dest.label, destAfter);
  balancesAtEnd.set(clientE.label, await balanceOf(clientE.publicKey, asset));

  // ------------------------------------------------------------- summary
  act("SUMMARY");
  const treasuryEnd = await balanceOf(config.treasury, asset);
  const stats = await client.getStats();
  const escrowsCreated = stats.escrows - escrowsStart;
  const elapsed = Date.now() - started;

  const rows: string[][] = [];
  for (const [label, balance] of balancesAtEnd) {
    rows.push([label, formatUnits(balance)]);
  }
  rows.push(["treasury balance", formatUnits(treasuryEnd)]);
  console.log(renderTable(["account", "PACTUSD"], rows));

  console.log("");
  console.log(
    renderTable(
      ["metric", "value"],
      [
        ["contract", contractId],
        ["asset", `${asset.getCode()} · ${sac}`],
        ["fees collected", `${formatUnits(treasuryEnd - treasuryStart)} PACTUSD`],
        ["escrows created", String(escrowsCreated)],
        ["stats (escrows / volume / disputed / settled)", `${stats.escrows} / ${formatUnits(stats.volume)} / ${stats.disputed} / ${stats.settled}`],
        ["transactions", `${counts.soroban} soroban · ${counts.classic} classic · ${counts.friendbot} friendbot = ${counts.soroban + counts.classic + counts.friendbot}`],
        ["total wall time", formatDuration(elapsed)],
      ],
    ),
  );

  console.log("");
  console.log(
    `All five acts passed. ${txs.length} contract transactions are linked above; the ${counts.classic} classic funding transactions and ${counts.friendbot} friendbot calls are counted in the table.`,
  );
  log(`PASS demo: five acts, ${escrowsCreated} escrows, ${formatUnits(treasuryEnd - treasuryStart)} PACTUSD of fees`);
}

main().catch((error) => {
  console.error("");
  console.error(`DEMO FAILED: ${error instanceof Error ? error.message : String(error)}`);
  if (error instanceof Error && process.env.PACTA_DEBUG) console.error(error.stack);
  process.exitCode = 1;
});
