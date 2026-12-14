import {
  BASE_FEE,
  Keypair,
  Transaction,
  TransactionBuilder,
  xdr,
  rpc,
} from "@stellar/stellar-sdk";

import { PactaError, errorMessage, toPactaError } from "./errors.js";
import { explorerTx } from "./network.js";

export interface TxOutcome {
  hash: string;
  ledger: number;
  explorerUrl: string;
  returnValue?: xdr.ScVal;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface RetryOptions {
  attempts?: number;
  baseDelayMs?: number;
  label?: string;
  shouldRetry?: (error: unknown) => boolean;
}

/** Transient network/RPC trouble: retried. Contract errors are not. */
export function isTransient(error: unknown): boolean {
  if (error instanceof PactaError) return false;
  const message = errorMessage(error);
  if (/Error\(Contract, #\d+\)/.test(message)) return false;
  return /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|socket hang up|fetch failed|network|timed? ?out|aborted|429|rate limit|too many requests|50[0234]|try again|temporar/i.test(
    message,
  );
}

export async function withRetry<T>(fn: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const attempts = options.attempts ?? 3;
  const shouldRetry = options.shouldRetry ?? isTransient;
  let delay = options.baseDelayMs ?? 800;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (attempt === attempts || !shouldRetry(error)) throw error;
      await sleep(delay);
      delay = Math.min(delay * 2, 8_000);
    }
  }
  throw lastError;
}

/**
 * Adds ledger keys to the read-write footprint of an assembled transaction. The SDK has
 * no public setter, so this reaches into the transaction's internal XDR, which is what
 * `toEnvelope()` and `sign()` serialise.
 */
function extendFootprint(tx: Transaction, keys: xdr.LedgerKey[]): void {
  type Footprint = { readWrite?: xdr.LedgerKey[]; read_write?: xdr.LedgerKey[] };
  type SorobanData = { resources?: { footprint?: Footprint }; v1?: { resources?: { footprint?: Footprint } } };
  const internal = (tx as unknown as { _tx?: { ext?: { sorobanData?: SorobanData } } })._tx;
  const data = internal?.ext?.sorobanData;
  const holder = data?.v1 ?? data;
  const footprint = holder?.resources?.footprint;
  const write = footprint?.readWrite ?? footprint?.read_write;
  if (!Array.isArray(write)) {
    throw new Error("the assembled transaction carries no Soroban footprint to extend");
  }
  const present = new Set(write.map((key) => Buffer.from(key.toXDR()).toString("hex")));
  for (const key of keys) {
    const id = Buffer.from(key.toXDR()).toString("hex");
    if (present.has(id)) continue;
    write.push(key);
    present.add(id);
  }
}

export interface SubmitOptions {
  server: rpc.Server;
  networkPassphrase: string;
  signer: Keypair;
  operation: xdr.Operation;
  timeoutMs?: number;
  onProgress?: (message: string) => void;
  /**
   * Footprint entries the simulation cannot know about. `dispute` draws its jury from
   * the current ledger, so the panel that executes can differ from the one simulated;
   * declaring every registered juror's lock key keeps the write inside the footprint.
   */
  extraFootprint?: xdr.LedgerKey[];
}

/**
 * Simulate (prepare), sign, send and poll a Soroban invocation to confirmation.
 * Simulation runs first so a contract error surfaces before anything is submitted.
 */
export async function submitOperation(options: SubmitOptions): Promise<TxOutcome> {
  const { server, networkPassphrase, signer, operation, onProgress } = options;
  const publicKey = signer.publicKey();

  const account = await withRetry(() => server.getAccount(publicKey), { label: "load source account" });
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase })
    .addOperation(operation)
    .setTimeout(180)
    .build();

  let prepared: Transaction;
  try {
    prepared = (await server.prepareTransaction(tx)) as Transaction;
  } catch (error) {
    throw toPactaError(error, "simulation failed");
  }
  if (options.extraFootprint && options.extraFootprint.length > 0) {
    extendFootprint(prepared, options.extraFootprint);
  }
  prepared.sign(signer);

  let sent = await withRetry(() => server.sendTransaction(prepared), { label: "send transaction" });
  if (sent.status === "TRY_AGAIN_LATER") {
    await sleep(1_500);
    sent = await withRetry(() => server.sendTransaction(prepared), { label: "resend transaction" });
  }
  if (sent.status === "ERROR") {
    const detail = sent.errorResult ? JSON.stringify(sent.errorResult).slice(0, 500) : "no detail";
    throw toPactaError(new Error(`the network rejected the transaction (${detail})`), "send failed");
  }
  onProgress?.(`sent ${sent.hash}`);

  const deadline = Date.now() + (options.timeoutMs ?? 120_000);
  let polls = 0;
  while (Date.now() < deadline) {
    const result = await withRetry(() => server.getTransaction(sent.hash), { label: "poll transaction" });
    if (result.status === "SUCCESS") {
      return {
        hash: sent.hash,
        ledger: result.ledger,
        explorerUrl: explorerTx(sent.hash),
        returnValue: result.returnValue,
      };
    }
    if (result.status === "FAILED") {
      const failure = toPactaError(
        new Error(`transaction ${sent.hash} failed on chain`),
        "confirmation failed",
        result.resultXdr ? String(result.resultXdr) : null,
      );
      throw failure;
    }
    await sleep(polls < 6 ? 600 : 1_200);
    polls += 1;
  }
  throw new PactaError(`transaction ${sent.hash} was not confirmed within the timeout`);
}
