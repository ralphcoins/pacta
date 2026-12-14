import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/** `client/`, whether this runs from `dist/src` or `dist/scripts`. */
export const CLIENT_ROOT = resolve(here, "..", "..");
export const REPO_ROOT = resolve(CLIENT_ROOT, "..");

/** The built contract artifact a judge can deploy without a Rust toolchain. */
export const ARTIFACT_WASM = resolve(REPO_ROOT, "artifacts", "pacta.wasm");
export const DEPLOYMENT_FILE = resolve(REPO_ROOT, "deployments", "testnet.json");

/** Throwaway testnet keys live outside the repository. */
export const KEYS_DIR = process.env.PACTA_KEYS_DIR ?? join(homedir(), ".pacta", "keys");
export const KEYS_FILE = join(KEYS_DIR, "testnet.json");

export function readJsonFile<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

export function writeJsonFile(path: string, value: unknown, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode });
}

export function requireJsonFile<T>(path: string, hint: string): T {
  const value = readJsonFile<T>(path);
  if (value === null) throw new Error(`${path} is missing: ${hint}`);
  return value;
}
