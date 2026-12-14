import { rpc, xdr, Account, Contract, Keypair, TransactionBuilder, BASE_FEE } from "@stellar/stellar-sdk";

import { PactaError, toPactaError } from "./errors.js";
import { claimCommitHash } from "./hash.js";
import { TESTNET } from "./network.js";
import { withRetry, submitOperation, sleep } from "./tx.js";
import {
  decodeAddressList,
  decodeConfig,
  decodeDisputeOption,
  decodeEscrow,
  decodeStats,
  decodeScVal,
  asBigInt,
  addressScVal,
  bytesScVal,
  disputeArgs,
  i128ScVal,
  i128VecScVal,
  payeeScVal,
  u32ScVal,
  u64ScVal,
  verdictScVal,
  lockedLedgerKey,
} from "./scval.js";
import type { Config, Dispute, Escrow, PayeeInput, Stats, VerdictName } from "./types.js";

export interface PactaClientOptions {
  contractId: string;
  /** A funded account used as the source for read-only simulations. */
  source: string;
  /** Default signer for the write calls. */
  signer?: Keypair;
  rpcUrl?: string;
  networkPassphrase?: string;
}

export interface CreateResult {
  hash: string;
  ledger: number;
  explorerUrl: string;
  escrowId: number;
}

export interface TxSummary {
  hash: string;
  ledger: number;
  explorerUrl: string;
}

/**
 * Typed wrapper over the Pacta contract.
 *
 * Reads are simulations only (nothing is signed or submitted). Writes are built,
 * simulated, signed with a local Keypair, sent and polled to confirmation.
 */
export class PactaClient {
  readonly contractId: string;
  readonly contract: Contract;
  readonly server: rpc.Server;
  readonly networkPassphrase: string;
  readonly source: string;
  private readonly signer?: Keypair;
  private sequence: bigint | null = null;

  constructor(options: PactaClientOptions) {
    this.contractId = options.contractId;
    this.contract = new Contract(options.contractId);
    this.server = new rpc.Server(options.rpcUrl ?? TESTNET.rpcUrl);
    this.networkPassphrase = options.networkPassphrase ?? TESTNET.networkPassphrase;
    this.source = options.source;
    this.signer = options.signer;
  }

  // ---------------------------------------------------------------- reads

  private async nextSequence(): Promise<string> {
    if (this.sequence === null) {
      const account = await withRetry(() => this.server.getAccount(this.source), { label: "load read source" });
      this.sequence = BigInt(account.sequenceNumber()) + 1n;
    } else {
      this.sequence += 1n;
    }
    return this.sequence.toString();
  }

  /** Simulate a contract call and decode its return value. Nothing is submitted. */
  async read<T>(
    contractId: string,
    method: string,
    args: xdr.ScVal[],
    decode: (scv: xdr.ScVal) => T,
  ): Promise<T> {
    try {
      return await withRetry(
        async () => {
          const sequence = await this.nextSequence();
          const tx = new TransactionBuilder(new Account(this.source, sequence), {
            fee: BASE_FEE,
            networkPassphrase: this.networkPassphrase,
          })
            .addOperation(new Contract(contractId).call(method, ...args))
            .setTimeout(60)
            .build();
          const simulation = await this.server.simulateTransaction(tx);
          if (rpc.Api.isSimulationError(simulation)) {
            throw toPactaError(new Error(simulation.error), `simulating ${method}`);
          }
          const retval = simulation.result?.retval;
          if (!retval) throw new PactaError(`simulating ${method} returned no value`);
          return decode(retval);
        },
        { label: `read ${method}` },
      );
    } catch (error) {
      throw toPactaError(error, `read ${method}`);
    }
  }

  async readConfig(): Promise<Config> {
    return this.read(this.contractId, "get_config", [], decodeConfig);
  }

  async getEscrow(id: number): Promise<Escrow> {
    return this.read(this.contractId, "get_escrow", [u64ScVal(id)], decodeEscrow);
  }

  async getDispute(id: number, index: number): Promise<Dispute | null> {
    return this.read(
      this.contractId,
      "get_dispute",
      [u64ScVal(id), u32ScVal(index)],
      decodeDisputeOption,
    );
  }

  async getJurors(): Promise<string[]> {
    return this.read(this.contractId, "get_jurors", [], decodeAddressList);
  }

  async getStats(): Promise<Stats> {
    return this.read(this.contractId, "get_stats", [], decodeStats);
  }

  async escrowCount(): Promise<number> {
    return this.read(this.contractId, "escrow_count", [], (scv) => Number(asBigInt(scv)));
  }

  /** The SAC balance of any address, including a contract's own address. */
  async tokenBalance(sac: string, address: string): Promise<bigint> {
    return this.read(sac, "balance", [addressScVal(address)], asBigInt);
  }

  async latestLedger(): Promise<number> {
    const ledger = await withRetry(() => this.server.getLatestLedger(), { label: "latest ledger" });
    return ledger.sequence;
  }

  /**
   * Poll until the network has closed a ledger after `ledger`. A claim commit and its
   * reveal must land in different ledgers, and the reveal has 30 from the commit.
   */
  async waitForNextLedger(ledger: number, timeoutMs = 60_000): Promise<number> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const current = await this.latestLedger();
      if (current > ledger) return current;
      if (Date.now() >= deadline) {
        throw new PactaError(`no ledger after ${ledger} within ${timeoutMs} ms`);
      }
      await sleep(1_000);
    }
  }

  /** Decode an arbitrary return value; used by scripts for values with no dedicated type. */
  async raw(method: string, args: xdr.ScVal[]): Promise<unknown> {
    return this.read(this.contractId, method, args, decodeScVal);
  }

  // --------------------------------------------------------------- writes

  private signerOr(signer?: Keypair): Keypair {
    const chosen = signer ?? this.signer;
    if (!chosen) throw new Error("PactaClient has no signer; pass one to this call");
    return chosen;
  }

  private async invoke(
    method: string,
    args: xdr.ScVal[],
    signer?: Keypair,
    onProgress?: (message: string) => void,
    extraFootprint?: xdr.LedgerKey[],
  ): Promise<{ hash: string; ledger: number; explorerUrl: string; returnValue?: xdr.ScVal }> {
    return submitOperation({
      server: this.server,
      networkPassphrase: this.networkPassphrase,
      signer: this.signerOr(signer),
      operation: this.contract.call(method, ...args),
      onProgress,
      extraFootprint,
    });
  }

  async create(
    client: Keypair,
    payee: PayeeInput,
    amounts: bigint[],
    onProgress?: (message: string) => void,
  ): Promise<CreateResult> {
    if (amounts.length === 0) throw new Error("an escrow needs at least one milestone");
    const outcome = await this.invoke("create_escrow", [addressScVal(client.publicKey()), payeeScVal(payee), i128VecScVal(amounts)], client, onProgress);
    if (!outcome.returnValue) throw new PactaError("create_escrow returned no escrow id");
    return {
      hash: outcome.hash,
      ledger: outcome.ledger,
      explorerUrl: outcome.explorerUrl,
      escrowId: Number(asBigInt(outcome.returnValue)),
    };
  }

  async fund(client: Keypair, id: number, onProgress?: (message: string) => void): Promise<TxSummary> {
    const outcome = await this.invoke("fund", [u64ScVal(id)], client, onProgress);
    return { hash: outcome.hash, ledger: outcome.ledger, explorerUrl: outcome.explorerUrl };
  }

  /** `signer` is the payee for an address payee, or the client for a claim-link payee. */
  async submit(
    signer: Keypair,
    id: number,
    index: number,
    evidence: Uint8Array,
    onProgress?: (message: string) => void,
  ): Promise<TxSummary> {
    if (evidence.length !== 32) throw new Error(`evidence must be 32 bytes, got ${evidence.length}`);
    const outcome = await this.invoke("submit", [u64ScVal(id), u32ScVal(index), bytesScVal(evidence)], signer, onProgress);
    return { hash: outcome.hash, ledger: outcome.ledger, explorerUrl: outcome.explorerUrl };
  }

  async approve(client: Keypair, id: number, index: number, onProgress?: (message: string) => void): Promise<TxSummary> {
    const outcome = await this.invoke("approve", [u64ScVal(id), u32ScVal(index)], client, onProgress);
    return { hash: outcome.hash, ledger: outcome.ledger, explorerUrl: outcome.explorerUrl };
  }

  /** Permissionless: anyone may release a milestone whose approval window has passed. */
  async autoApprove(signer: Keypair, id: number, index: number, onProgress?: (message: string) => void): Promise<TxSummary> {
    const outcome = await this.invoke("auto_approve", [u64ScVal(id), u32ScVal(index)], signer, onProgress);
    return { hash: outcome.hash, ledger: outcome.ledger, explorerUrl: outcome.explorerUrl };
  }

  /**
   * Open a dispute. `caller` is the signer and the on-chain caller: the escrow client,
   * or an `Address` payee. A claim-link payee has no signer, so only the client may
   * dispute such an escrow.
   */
  async dispute(
    caller: Keypair,
    id: number,
    index: number,
    reason: Uint8Array,
    onProgress?: (message: string) => void,
  ): Promise<TxSummary> {
    const args = disputeArgs(caller.publicKey(), id, index, reason);
    const footprintFor = (jurors: string[]): xdr.LedgerKey[] =>
      jurors.map((juror) => lockedLedgerKey(this.contractId, juror));
    // The jury draw is seeded by the current ledger, so the panel that executes can
    // differ from the panel the simulation saw. Cover every registered juror.
    const first = footprintFor(await this.getJurors());
    try {
      const outcome = await this.invoke("dispute", args, caller, onProgress, first);
      return { hash: outcome.hash, ledger: outcome.ledger, explorerUrl: outcome.explorerUrl };
    } catch (error) {
      if (!/outside of the footprint|exceeded_limit/i.test(String(error))) throw error;
      const retry = footprintFor(await this.getJurors());
      const outcome = await this.invoke("dispute", args, caller, onProgress, retry);
      return { hash: outcome.hash, ledger: outcome.ledger, explorerUrl: outcome.explorerUrl };
    }
  }

  async commitVote(
    juror: Keypair,
    id: number,
    index: number,
    commit: Uint8Array,
    onProgress?: (message: string) => void,
  ): Promise<TxSummary> {
    if (commit.length !== 32) throw new Error(`commit must be 32 bytes, got ${commit.length}`);
    const outcome = await this.invoke("commit_vote", [u64ScVal(id), u32ScVal(index), addressScVal(juror.publicKey()), bytesScVal(commit)], juror, onProgress);
    return { hash: outcome.hash, ledger: outcome.ledger, explorerUrl: outcome.explorerUrl };
  }

  async revealVote(
    juror: Keypair,
    id: number,
    index: number,
    verdict: VerdictName,
    salt: Uint8Array,
    onProgress?: (message: string) => void,
  ): Promise<TxSummary> {
    if (salt.length !== 32) throw new Error(`salt must be 32 bytes, got ${salt.length}`);
    const outcome = await this.invoke("reveal_vote", [u64ScVal(id), u32ScVal(index), addressScVal(juror.publicKey()), verdictScVal(verdict), bytesScVal(salt)], juror, onProgress);
    return { hash: outcome.hash, ledger: outcome.ledger, explorerUrl: outcome.explorerUrl };
  }

  async settle(signer: Keypair, id: number, index: number, onProgress?: (message: string) => void): Promise<TxSummary> {
    const outcome = await this.invoke("settle", [u64ScVal(id), u32ScVal(index)], signer, onProgress);
    return { hash: outcome.hash, ledger: outcome.ledger, explorerUrl: outcome.explorerUrl };
  }

  /**
   * Reserve the claim slot: permissionless, and it publishes only
   * `sha256(secret || utf8(dest))`. A live commit owns the slot for 30 ledgers; a
   * stale one is overwritten by the next commit.
   */
  async claimCommit(
    signer: Keypair,
    id: number,
    index: number,
    commit: Uint8Array,
    onProgress?: (message: string) => void,
  ): Promise<TxSummary> {
    if (commit.length !== 32) throw new Error(`commit must be 32 bytes, got ${commit.length}`);
    const outcome = await this.invoke("claim_commit", [u64ScVal(id), u32ScVal(index), bytesScVal(commit)], signer, onProgress);
    return { hash: outcome.hash, ledger: outcome.ledger, explorerUrl: outcome.explorerUrl };
  }

  /** `signer` pays the fee; `dest` receives. The claim secret is the authorisation. */
  async claim(
    signer: Keypair,
    id: number,
    index: number,
    secret: Uint8Array,
    dest: string,
    onProgress?: (message: string) => void,
  ): Promise<TxSummary> {
    if (secret.length !== 32) throw new Error(`secret must be 32 bytes, got ${secret.length}`);
    const outcome = await this.invoke("claim", [u64ScVal(id), u32ScVal(index), bytesScVal(secret), addressScVal(dest)], signer, onProgress);
    return { hash: outcome.hash, ledger: outcome.ledger, explorerUrl: outcome.explorerUrl };
  }

  /**
   * Redeem a claim link in the two transactions the contract requires: commit
   * `sha256(secret || utf8(dest))`, wait for the next ledger, then reveal
   * `claim(secret, dest)`. Both land inside the commit's 30-ledger window.
   */
  async claimLink(
    signer: Keypair,
    id: number,
    index: number,
    secret: Uint8Array,
    dest: string,
    onProgress?: (message: string) => void,
  ): Promise<{ commit: TxSummary; reveal: TxSummary }> {
    const commitHash = claimCommitHash(secret, dest);
    const commit = await this.claimCommit(signer, id, index, commitHash, onProgress);
    await this.waitForNextLedger(commit.ledger);
    const reveal = await this.claim(signer, id, index, secret, dest, onProgress);
    return { commit, reveal };
  }

  async reclaimExpired(client: Keypair, id: number, index: number, onProgress?: (message: string) => void): Promise<TxSummary> {
    const outcome = await this.invoke("reclaim_expired", [u64ScVal(id), u32ScVal(index)], client, onProgress);
    return { hash: outcome.hash, ledger: outcome.ledger, explorerUrl: outcome.explorerUrl };
  }

  async registerJuror(juror: Keypair, onProgress?: (message: string) => void): Promise<TxSummary> {
    const outcome = await this.invoke("register_juror", [addressScVal(juror.publicKey())], juror, onProgress);
    return { hash: outcome.hash, ledger: outcome.ledger, explorerUrl: outcome.explorerUrl };
  }

  async unregisterJuror(juror: Keypair, onProgress?: (message: string) => void): Promise<TxSummary> {
    const outcome = await this.invoke("unregister_juror", [addressScVal(juror.publicKey())], juror, onProgress);
    return { hash: outcome.hash, ledger: outcome.ledger, explorerUrl: outcome.explorerUrl };
  }

  async setConfig(
    admin: Keypair,
    settings: {
      feeBps: number;
      jurorStake: bigint;
      jurorCount: number;
      approvalWindow: number;
      voteWindow: number;
      claimExpiry: number;
    },
    onProgress?: (message: string) => void,
  ): Promise<TxSummary> {
    const outcome = await this.invoke(
      "set_config",
      [
        addressScVal(admin.publicKey()),
        u32ScVal(settings.feeBps),
        i128ScVal(settings.jurorStake),
        u32ScVal(settings.jurorCount),
        u32ScVal(settings.approvalWindow),
        u32ScVal(settings.voteWindow),
        u32ScVal(settings.claimExpiry),
      ],
      admin,
      onProgress,
    );
    return { hash: outcome.hash, ledger: outcome.ledger, explorerUrl: outcome.explorerUrl };
  }

  async setTreasury(admin: Keypair, treasury: string, onProgress?: (message: string) => void): Promise<TxSummary> {
    const outcome = await this.invoke(
      "set_treasury",
      [addressScVal(admin.publicKey()), addressScVal(treasury)],
      admin,
      onProgress,
    );
    return { hash: outcome.hash, ledger: outcome.ledger, explorerUrl: outcome.explorerUrl };
  }
}
