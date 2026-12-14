import { Asset, Keypair } from "@stellar/stellar-sdk";

import { ensureAssetContract, ensureTrustline, payAsset, readAssetBalance } from "./asset.js";
import { DEPLOYMENT_FILE, readJsonFile, writeJsonFile } from "./config.js";
import type { ConstructorSettings } from "./deployer.js";
import type { KeysFile } from "./keys.js";
import { DEMO_STABLECOIN_CODE, TESTNET, UNIT } from "./network.js";

/**
 * What `npm run deploy` records about the live testnet instance. The dashboard and the
 * demo read this file, so a judge who has no keys can still watch a deployed contract.
 */

export interface DeploymentAsset {
  code: string;
  issuer: string;
  sac: string;
  distributor: string;
}

export interface DeploymentRecord {
  network: "testnet";
  contractId: string;
  /** sha256 of the wasm module, the hash used on chain. */
  wasmHash: string;
  wasmSha256: string;
  wasmBytes: number;
  uploadTx: string;
  /** The transaction that created the contract and ran its constructor. */
  deployTx: string;
  /** Same transaction: Soroban runs `__constructor` inside the deploy. */
  constructorTx: string;
  ledger: number;
  createdAt: string;
  asset: DeploymentAsset;
  config: {
    admin: string;
    treasury: string;
    feeBps: number;
    jurorStake: string;
    jurorCount: number;
    approvalWindow: number;
    voteWindow: number;
    claimExpiry: number;
  };
}

export function loadDeployment(): DeploymentRecord | null {
  return readJsonFile<DeploymentRecord>(DEPLOYMENT_FILE);
}

export function saveDeployment(record: DeploymentRecord): void {
  writeJsonFile(DEPLOYMENT_FILE, record);
}

export function deploymentSettings(record: DeploymentRecord): ConstructorSettings {
  return {
    admin: record.config.admin,
    asset: record.asset.sac,
    treasury: record.config.treasury,
    feeBps: record.config.feeBps,
    jurorStake: BigInt(record.config.jurorStake),
    jurorCount: record.config.jurorCount,
    approvalWindow: record.config.approvalWindow,
    voteWindow: record.config.voteWindow,
    claimExpiry: record.config.claimExpiry,
  };
}

export function deploymentRecord(options: {
  contractId: string;
  wasmHash: string;
  wasmBytes: number;
  uploadTx: string;
  deployTx: string;
  ledger: number;
  asset: DeploymentAsset;
  settings: ConstructorSettings;
}): DeploymentRecord {
  return {
    network: "testnet",
    contractId: options.contractId,
    wasmHash: options.wasmHash,
    wasmSha256: options.wasmHash,
    wasmBytes: options.wasmBytes,
    uploadTx: options.uploadTx,
    deployTx: options.deployTx,
    constructorTx: options.deployTx,
    ledger: options.ledger,
    createdAt: new Date().toISOString(),
    asset: options.asset,
    config: {
      admin: options.settings.admin,
      treasury: options.settings.treasury,
      feeBps: options.settings.feeBps,
      jurorStake: options.settings.jurorStake.toString(),
      jurorCount: options.settings.jurorCount,
      approvalWindow: options.settings.approvalWindow,
      voteWindow: options.settings.voteWindow,
      claimExpiry: options.settings.claimExpiry,
    },
  };
}

/** The demo stablecoin's supply: enough for many runs of 50-unit juror stakes. */
const DISTRIBUTOR_TARGET = 1_000_000n * UNIT;

export interface Stablecoin {
  asset: Asset;
  sac: string;
  /** Present when this call deployed the Stellar Asset Contract instance. */
  sacDeployTx: string | null;
  /** Present when this call minted more supply. */
  mintTx: string | null;
  distributorBalance: bigint;
}

/**
 * The demo trades a self-issued stablecoin (code `PACTUSD`, 7 decimals) because no
 * testnet faucet hands out Circle USDC. The issuer holds the supply and a distributor
 * account with a trustline pays the demo actors, exactly like a real issuer would.
 */
export async function ensureStablecoin(
  keys: KeysFile,
  code = DEMO_STABLECOIN_CODE,
): Promise<Stablecoin> {
  const issuer = Keypair.fromSecret(keys.issuer.secret);
  const distributor = Keypair.fromSecret(keys.distributor.secret);
  const treasury = Keypair.fromSecret(keys.treasury.secret);
  const asset = new Asset(code, issuer.publicKey());
  const sac = asset.contractId(TESTNET.networkPassphrase);

  const sacDeployTx = await ensureAssetContract(issuer, asset);
  await ensureTrustline(distributor, asset);
  // The treasury receives every platform fee, so it needs a trustline of its own.
  await ensureTrustline(treasury, asset);
  const balance = await readAssetBalance(distributor.publicKey(), asset);
  let mintTx: string | null = null;
  if (balance < DISTRIBUTOR_TARGET) {
    mintTx = await payAsset(issuer, asset, [
      { to: distributor.publicKey(), amount: DISTRIBUTOR_TARGET - balance },
    ]);
  }
  const distributorBalance = await readAssetBalance(distributor.publicKey(), asset);
  return { asset, sac, sacDeployTx, mintTx, distributorBalance };
}

/** Top the distributor back up when a long demo run drained it. */
export async function topUpDistributor(
  keys: KeysFile,
  asset: Asset,
  minimum: bigint,
): Promise<string | null> {
  const issuer = Keypair.fromSecret(keys.issuer.secret);
  const distributor = Keypair.fromSecret(keys.distributor.secret);
  const balance = await readAssetBalance(distributor.publicKey(), asset);
  if (balance >= minimum) return null;
  return payAsset(issuer, asset, [{ to: distributor.publicKey(), amount: minimum - balance }]);
}
