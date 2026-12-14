import { DEPLOYMENT_FILE, KEYS_FILE } from "../src/config.js";
import {
  deploymentRecord,
  ensureStablecoin,
  loadDeployment,
  saveDeployment,
} from "../src/deployment.js";
import {
  DEFAULT_SETTINGS,
  canReuseExisting,
  constructorArgs,
  deployContract,
  deployMode,
  ensureArtifact,
  uploadWasm,
  wasmHashOf,
  type ConstructorSettings,
} from "../src/deployer.js";
import { ensureRolesFunded, keypairOf, loadOrCreateKeys } from "../src/keys.js";
import { explorerContract, explorerTx } from "../src/network.js";
import { PactaClient } from "../src/pacta.js";
import { formatUnits } from "../src/money.js";
import { assert, formatDuration, log, renderTable } from "../src/util.js";

/**
 * Deploy Pacta to Stellar testnet.
 *
 *   1. ensure a demo stablecoin exists (issuer + trustline-holding distributor),
 *   2. upload artifacts/pacta.wasm and deploy an instance with the constructor args,
 *   3. record the deployment in deployments/testnet.json and read the config back.
 *
 * Every run deploys a fresh instance and rewrites the record. `--force` is accepted as
 * an alias for the default; `--reuse` keeps a matching recorded instance instead.
 */
async function main(): Promise<void> {
  const started = Date.now();
  const mode = deployMode(process.argv.slice(2));

  const keys = loadOrCreateKeys();
  log(`keys: ${KEYS_FILE}`);
  log("funding the throwaway deploy/issuer/treasury/distributor accounts from friendbot");
  await ensureRolesFunded(keys);

  log("ensuring the demo stablecoin (PACTUSD) exists");
  const stable = await ensureStablecoin(keys);
  if (stable.sacDeployTx) {
    log(`deployed the Stable Asset Contract instance for ${stable.asset.getCode()}: ${explorerTx(stable.sacDeployTx)}`);
  }
  if (stable.mintTx) {
    log(`minted demo supply: ${explorerTx(stable.mintTx)}`);
  }
  log(
    `asset ${stable.asset.getCode()}:${stable.asset.getIssuer()} · distributor holds ${formatUnits(stable.distributorBalance)}`,
  );

  const artifact = ensureArtifact();
  if (artifact.copiedFrom) {
    log(`copied the built wasm from ${artifact.copiedFrom} to ${artifact.path}`);
  }
  const wasmHash = wasmHashOf(artifact.wasm);
  log(`artifact ${artifact.path} · ${artifact.wasm.length} bytes · sha256 ${wasmHash}`);

  const settings: ConstructorSettings = {
    admin: keys.deployer.public,
    asset: stable.sac,
    treasury: keys.treasury.public,
    ...DEFAULT_SETTINGS,
  };

  const existing = loadDeployment();
  if (existing && canReuseExisting({ mode, existing, wasmHash, sac: stable.sac })) {
    const probe = new PactaClient({ contractId: existing.contractId, source: settings.admin });
    try {
      const config = await probe.readConfig();
      log(`reusing the recorded deployment at ${existing.contractId} (--reuse; omit it to deploy a fresh instance)`);
      printConfig(config);
      return;
    } catch (error) {
      log(`the recorded contract does not answer (${String(error).slice(0, 160)}); deploying a fresh instance`);
    }
  }

  const signer = keypairOf(keys.deployer);
  log("uploading the wasm module");
  const upload = await uploadWasm(signer, artifact.wasm);
  log(`uploaded in tx ${explorerTx(upload.hash)} (ledger ${upload.ledger})`);

  log("deploying the contract and running its constructor in the deploy transaction");
  const deployed = await deployContract({
    signer,
    wasmHash,
    constructor: constructorArgs(settings),
  });
  log(`deployed ${deployed.contractId} in tx ${explorerTx(deployed.outcome.hash)}`);
  log(`contract page: ${explorerContract(deployed.contractId)}`);

  const record = deploymentRecord({
    contractId: deployed.contractId,
    wasmHash,
    wasmBytes: artifact.wasm.length,
    uploadTx: upload.hash,
    deployTx: deployed.outcome.hash,
    ledger: deployed.outcome.ledger,
    asset: {
      code: stable.asset.getCode(),
      issuer: keys.issuer.public,
      sac: stable.sac,
      distributor: keys.distributor.public,
    },
    settings,
  });
  saveDeployment(record);
  log(`wrote ${DEPLOYMENT_FILE}`);

  const config = await new PactaClient({
    contractId: deployed.contractId,
    source: settings.admin,
  }).readConfig();
  printConfig(config);

  assert(config.admin === settings.admin, "get_config admin does not match the deployer");
  assert(config.asset === settings.asset, "get_config asset does not match the stablecoin SAC");
  assert(config.treasury === settings.treasury, "get_config treasury does not match");
  assert(config.feeBps === settings.feeBps, "get_config fee_bps does not match");
  assert(config.jurorStake === settings.jurorStake, "get_config juror_stake does not match");
  assert(config.jurorCount === settings.jurorCount, "get_config juror_count does not match");
  assert(config.approvalWindow === settings.approvalWindow, "get_config approval_window does not match");
  assert(config.voteWindow === settings.voteWindow, "get_config vote_window does not match");
  assert(config.claimExpiry === settings.claimExpiry, "get_config claim_expiry does not match");

  console.log("");
  log(`PASS deploy: get_config read back from RPC matches every constructor argument`);
  log(`contract id ${deployed.contractId}`);
  log(`wasm sha256 ${wasmHash}`);
  log(`done in ${formatDuration(Date.now() - started)}`);
}

function printConfig(config: {
  admin: string;
  asset: string;
  treasury: string;
  feeBps: number;
  jurorStake: bigint;
  jurorCount: number;
  approvalWindow: number;
  voteWindow: number;
  claimExpiry: number;
}): void {
  console.log(
    renderTable(
      ["config", "value"],
      [
        ["admin", config.admin],
        ["asset (SAC)", config.asset],
        ["treasury", config.treasury],
        ["fee_bps", `${config.feeBps} (${config.feeBps / 100}%)`],
        ["juror_stake", `${formatUnits(config.jurorStake)} PACTUSD`],
        ["juror_count", String(config.jurorCount)],
        ["approval_window", `${config.approvalWindow} ledgers (~${config.approvalWindow * 5}s)`],
        ["vote_window", `${config.voteWindow} ledgers (~${config.voteWindow * 5}s)`],
        ["claim_expiry", `${config.claimExpiry} ledgers`],
      ],
    ),
  );
}

main().catch((error) => {
  console.error("");
  console.error(`deploy failed: ${error instanceof Error ? error.message : String(error)}`);
  if (error instanceof Error && error.stack && process.env.PACTA_DEBUG) console.error(error.stack);
  process.exitCode = 1;
});
