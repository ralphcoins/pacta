import { mkdirSync } from "node:fs";

import { Keypair } from "@stellar/stellar-sdk";

import { fundWithFriendbot, waitForAccount } from "./actors.js";
import { KEYS_DIR, KEYS_FILE, readJsonFile, writeJsonFile } from "./config.js";

/**
 * Throwaway testnet key material, kept outside the repository
 * (`~/.pacta/keys/testnet.json`, mode 600). These accounts hold nothing but
 * testnet XLM and the demo stablecoin. Never commit this file.
 */

export interface StoredAccount {
  public: string;
  secret: string;
}

export interface KeysFile {
  network: "testnet";
  createdAt: string;
  deployer: StoredAccount;
  treasury: StoredAccount;
  issuer: StoredAccount;
  distributor: StoredAccount;
  /** Demo juror accounts, reused across demo runs so a used contract can be run again. */
  demoJurors?: StoredAccount[];
}

export type RoleName = "deployer" | "treasury" | "issuer" | "distributor";

export const ROLES: RoleName[] = ["deployer", "treasury", "issuer", "distributor"];

function stored(account: Keypair): StoredAccount {
  return { public: account.publicKey(), secret: account.secret() };
}

export function loadKeys(): KeysFile | null {
  return readJsonFile<KeysFile>(KEYS_FILE);
}

export function createKeysFile(): KeysFile {
  mkdirSync(KEYS_DIR, { recursive: true, mode: 0o700 });
  const keys: KeysFile = {
    network: "testnet",
    createdAt: new Date().toISOString(),
    deployer: stored(Keypair.random()),
    treasury: stored(Keypair.random()),
    issuer: stored(Keypair.random()),
    distributor: stored(Keypair.random()),
  };
  writeJsonFile(KEYS_FILE, keys, 0o600);
  return keys;
}

export function loadOrCreateKeys(): KeysFile {
  return loadKeys() ?? createKeysFile();
}

export function keypairOf(account: StoredAccount): Keypair {
  return Keypair.fromSecret(account.secret);
}

/** Load the demo's juror keypairs, generating and storing any missing ones outside the repo. */
export function loadOrCreateDemoJurors(keys: KeysFile, count: number): Keypair[] {
  let demoJurors = keys.demoJurors ?? [];
  if (demoJurors.length < count) {
    const added = Array.from({ length: count - demoJurors.length }, () => stored(Keypair.random()));
    demoJurors = [...demoJurors, ...added];
    keys.demoJurors = demoJurors;
    writeJsonFile(KEYS_FILE, keys, 0o600);
  }
  return demoJurors.slice(0, count).map(keypairOf);
}

export function keypairsOf(keys: KeysFile): Record<RoleName, Keypair> {
  return {
    deployer: keypairOf(keys.deployer),
    treasury: keypairOf(keys.treasury),
    issuer: keypairOf(keys.issuer),
    distributor: keypairOf(keys.distributor),
  };
}

/** Friendbot-fund every role account that is not on chain yet; returns friendbot tx hashes. */
export async function ensureRolesFunded(keys: KeysFile): Promise<Record<RoleName, string | null>> {
  const entries = await Promise.all(
    ROLES.map(async (role): Promise<[RoleName, string | null]> => {
      const publicKey = keys[role].public;
      const hash = await fundWithFriendbot(publicKey);
      await waitForAccount(publicKey);
      return [role, hash];
    }),
  );
  return Object.fromEntries(entries) as Record<RoleName, string | null>;
}
