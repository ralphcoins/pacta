import { Keypair } from "@stellar/stellar-sdk";

import { TESTNET } from "./network.js";
import { sleep, withRetry } from "./tx.js";

export interface Actor {
  label: string;
  keypair: Keypair;
  publicKey: string;
  friendbotTx: string | null;
}

/**
 * Fund an account from friendbot. Returns the friendbot tx hash when the service
 * reports one; `null` when the account was already funded. Retries transient trouble
 * (friendbot rate-limits) with exponential backoff.
 */
export async function fundWithFriendbot(
  publicKey: string,
  friendbotUrl: string = TESTNET.friendbotUrl,
): Promise<string | null> {
  return withRetry(
    async () => {
      const response = await fetch(`${friendbotUrl}/?addr=${encodeURIComponent(publicKey)}`);
      const body = await response.text();
      if (response.ok) {
        try {
          const parsed = JSON.parse(body) as { hash?: string };
          return parsed.hash ?? null;
        } catch {
          return null;
        }
      }
      if (/already|exists|funded/i.test(body)) return null;
      throw new Error(`friendbot responded ${response.status}: ${body.slice(0, 200)}`);
    },
    { attempts: 4, baseDelayMs: 2_000, label: "friendbot" },
  );
}

/** Poll horizon until the account exists (friendbot funding is asynchronous). */
export async function waitForAccount(
  publicKey: string,
  timeoutMs = 90_000,
  horizonUrl: string = TESTNET.horizonUrl,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const response = await fetch(`${horizonUrl}/accounts/${publicKey}`);
    if (response.ok) return;
    await sleep(1_000);
  }
  throw new Error(`account ${publicKey} did not appear on horizon within ${timeoutMs} ms`);
}

/** Friendbot-fund a known keypair if needed and wait until horizon sees the account. */
export async function activateActor(keypair: Keypair, label: string): Promise<Actor> {
  const publicKey = keypair.publicKey();
  const friendbotTx = await fundWithFriendbot(publicKey);
  await waitForAccount(publicKey);
  return { label, keypair, publicKey, friendbotTx };
}

/** A throwaway testnet account: fresh Keypair, friendbot funding, visible on horizon. */
export async function createActor(label: string): Promise<Actor> {
  return activateActor(Keypair.random(), label);
}

export async function createActors(labels: string[], concurrency = 4): Promise<Actor[]> {
  const actors: Actor[] = new Array(labels.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, labels.length) }, async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= labels.length) return;
      actors[index] = await createActor(labels[index] as string);
    }
  });
  await Promise.all(workers);
  return actors;
}
