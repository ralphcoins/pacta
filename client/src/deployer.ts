import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { Address, Keypair, Operation, rpc, xdr } from "@stellar/stellar-sdk";

import { ARTIFACT_WASM, REPO_ROOT } from "./config.js";
import { PactaError } from "./errors.js";
import { randomBytes32, sha256, toHex } from "./hash.js";
import { TESTNET, UNIT } from "./network.js";
import {
  addressScVal,
  i128ScVal,
  u32ScVal,
} from "./scval.js";
import { submitOperation, type TxOutcome } from "./tx.js";

/** Uploading, deploying and the constructor arguments of a Pacta instance. */

/** The default is a fresh instance; `--force` is kept as an alias, `--reuse` opts into reuse. */
export type DeployMode = "fresh" | "reuse";

export function deployMode(argv: string[]): DeployMode {
  if (argv.includes("--force")) return "fresh";
  if (argv.includes("--reuse")) return "reuse";
  return "fresh";
}

/** Only an explicit `--reuse` may keep a recorded deployment that matches the wasm and asset. */
export function canReuseExisting(options: {
  mode: DeployMode;
  existing: { wasmHash: string; asset: { sac: string } } | null;
  wasmHash: string;
  sac: string;
}): boolean {
  return (
    options.mode === "reuse" &&
    options.existing !== null &&
    options.existing.wasmHash === options.wasmHash &&
    options.existing.asset.sac === options.sac
  );
}

/** Fail before signing anything if the contract does not run the artifact's wasm. */
export function assertWasmHashMatches(expected: string, onChain: string, contractId: string): void {
  if (expected !== onChain) {
    throw new Error(
      `contract ${contractId} runs wasm sha256 ${onChain}, not the artifact sha256 ${expected}; ` +
        "run: cd client && npm run deploy && npm run demo",
    );
  }
}

export interface ConstructorSettings {
  admin: string;
  asset: string;
  treasury: string;
  feeBps: number;
  jurorStake: bigint;
  jurorCount: number;
  approvalWindow: number;
  voteWindow: number;
  claimExpiry: number;
}

/** The configuration the demo and the README are built around. */
export const DEFAULT_SETTINGS: Omit<ConstructorSettings, "admin" | "asset" | "treasury"> = {
  feeBps: 250,
  jurorStake: 50n * UNIT,
  jurorCount: 3,
  approvalWindow: 12,
  voteWindow: 24,
  claimExpiry: 17_280,
};

export function readWasm(path: string = ARTIFACT_WASM): Buffer {
  return readFileSync(path);
}

/**
 * The committed artifact is what a judge deploys (no Rust toolchain needed). When it is
 * missing but a local `stellar contract build` ran, copy the build output into place.
 */
export function ensureArtifact(): { path: string; wasm: Buffer; copiedFrom: string | null } {
  if (existsSync(ARTIFACT_WASM)) {
    return { path: ARTIFACT_WASM, wasm: readFileSync(ARTIFACT_WASM), copiedFrom: null };
  }
  const built = resolve(REPO_ROOT, "target", "wasm32v1-none", "release", "pacta.wasm");
  if (existsSync(built)) {
    mkdirSync(dirname(ARTIFACT_WASM), { recursive: true });
    copyFileSync(built, ARTIFACT_WASM);
    return { path: ARTIFACT_WASM, wasm: readFileSync(ARTIFACT_WASM), copiedFrom: built };
  }
  throw new Error(
    `no contract artifact at ${ARTIFACT_WASM} and no build output at ${built}; run "cd contracts/pacta && stellar contract build" or restore artifacts/pacta.wasm`,
  );
}

/** The hash Soroban knows a wasm by: sha256 of the module bytes. */
export function wasmHashOf(wasm: Buffer): string {
  return toHex(sha256(new Uint8Array(wasm)));
}

export function constructorArgs(settings: ConstructorSettings): xdr.ScVal[] {
  return [
    addressScVal(settings.admin),
    addressScVal(settings.asset),
    addressScVal(settings.treasury),
    u32ScVal(settings.feeBps),
    i128ScVal(settings.jurorStake),
    u32ScVal(settings.jurorCount),
    u32ScVal(settings.approvalWindow),
    u32ScVal(settings.voteWindow),
    u32ScVal(settings.claimExpiry),
  ];
}

export function server(): rpc.Server {
  return new rpc.Server(TESTNET.rpcUrl);
}

export async function uploadWasm(
  signer: Keypair,
  wasm: Buffer,
  onProgress?: (message: string) => void,
): Promise<TxOutcome> {
  return submitOperation({
    server: server(),
    networkPassphrase: TESTNET.networkPassphrase,
    signer,
    operation: Operation.uploadContractWasm({ wasm }),
    onProgress,
  });
}

/**
 * Deploy one contract instance from an uploaded wasm and run its constructor in the
 * same transaction (`CreateContractArgsV2` carries the constructor arguments, which is
 * how Soroban runs a `__constructor` at all). Returns the new contract id.
 */
export async function deployContract(options: {
  signer: Keypair;
  wasmHash: string;
  constructor: xdr.ScVal[];
  salt?: Uint8Array;
  onProgress?: (message: string) => void;
}): Promise<{ contractId: string; outcome: TxOutcome }> {
  const salt = options.salt ?? randomBytes32();
  const outcome = await submitOperation({
    server: server(),
    networkPassphrase: TESTNET.networkPassphrase,
    signer: options.signer,
    operation: Operation.createCustomContract({
      address: new Address(options.signer.publicKey()),
      wasmHash: Buffer.from(options.wasmHash, "hex"),
      salt,
      constructorArgs: options.constructor,
    }),
    onProgress: options.onProgress,
  });
  if (!outcome.returnValue) throw new PactaError("deploy transaction returned no contract id");
  return { contractId: Address.fromScVal(outcome.returnValue).toString(), outcome };
}
