import {
  Asset,
  Horizon,
  Keypair,
  Operation,
  TransactionBuilder,
  BASE_FEE,
  rpc,
} from "@stellar/stellar-sdk";

import { errorMessage } from "./errors.js";
import { parseUnits, toDecimalString } from "./money.js";
import { TESTNET } from "./network.js";
import { PactaClient } from "./pacta.js";
import { decodeScVal } from "./scval.js";
import { sleep, submitOperation, withRetry } from "./tx.js";

/**
 * Classic Stellar asset operations, used only to stand up the demo stablecoin and to
 * read balances. The escrow itself never uses these: the contract holds the SAC.
 */

export function horizonServer(url: string = TESTNET.horizonUrl): Horizon.Server {
  return new Horizon.Server(url);
}

/**
 * A Stellar Asset Contract has no instance until it is deployed once. Until then every
 * SAC call inside a contract fails with `Error(Storage, MissingValue)`, so the demo
 * deploys the instance up front (the asset's issuer authorises it). Idempotent.
 */
export async function ensureAssetContract(issuer: Keypair, asset: Asset): Promise<string | null> {
  const sac = asset.contractId(TESTNET.networkPassphrase);
  const reader = new PactaClient({ contractId: sac, source: issuer.publicKey() });
  try {
    await reader.read(sac, "admin", [], decodeScVal);
    return null;
  } catch (error) {
    const message = errorMessage(error);
    if (!/MissingValue|non-existing value for contract instance/i.test(message)) throw error;
  }
  const outcome = await submitOperation({
    server: new rpc.Server(TESTNET.rpcUrl),
    networkPassphrase: TESTNET.networkPassphrase,
    signer: issuer,
    operation: Operation.createStellarAssetContract({ asset }),
  });
  return outcome.hash;
}

export async function accountExists(address: string, url?: string): Promise<boolean> {
  const response = await fetch(`${url ?? TESTNET.horizonUrl}/accounts/${address}`);
  return response.ok;
}

/** The account's balance of `asset` in stroops; 0n when it has no trustline. */
export async function readAssetBalance(
  address: string,
  asset: Asset,
  url?: string,
): Promise<bigint> {
  const account = await withRetry(() => horizonServer(url).loadAccount(address), {
    label: `load ${address}`,
  });
  const line = account.balances.find(
    (entry) =>
      "asset_code" in entry &&
      entry.asset_code === asset.getCode() &&
      entry.asset_issuer === asset.getIssuer(),
  );
  if (!line) return 0n;
  return parseUnits(line.balance, 7);
}

async function submitClassic(
  signer: Keypair,
  build: (builder: TransactionBuilder) => TransactionBuilder,
  operations: number,
): Promise<string> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      const server = horizonServer();
      const account = await server.loadAccount(signer.publicKey());
      const fee = String(Number(BASE_FEE) * Math.max(1, operations) * 10);
      const builder = build(
        new TransactionBuilder(account, { fee, networkPassphrase: TESTNET.networkPassphrase }).setTimeout(120),
      );
      const tx = builder.build();
      tx.sign(signer);
      const result = await server.submitTransaction(tx);
      return result.hash;
    } catch (error) {
      lastError = error;
      const message = errorMessage(error);
      const badSequence = /tx_bad_seq/.test(message);
      if (attempt === 4 || (!badSequence && !/timeout|429|50[0234]|network|ECONN|fetch failed/i.test(message))) {
        throw new Error(`classic transaction failed: ${message.slice(0, 400)}`);
      }
      await sleep(1_500 * attempt);
    }
  }
  throw lastError;
}

/** Idempotent: adds the trustline only when the account does not already hold one. */
export async function ensureTrustline(
  signer: Keypair,
  asset: Asset,
  url?: string,
): Promise<string | null> {
  const account = await withRetry(() => horizonServer(url).loadAccount(signer.publicKey()), {
    label: `load ${signer.publicKey()}`,
  });
  const has = account.balances.some(
    (entry) =>
      "asset_code" in entry &&
      entry.asset_code === asset.getCode() &&
      entry.asset_issuer === asset.getIssuer(),
  );
  if (has) return null;
  return submitClassic(
    signer,
    (builder) => builder.addOperation(Operation.changeTrust({ asset })),
    1,
  );
}

/**
 * One transaction, many payments. `from` signs; the issuer of the asset mints by
 * paying, a distributor spends its balance.
 */
export async function payAsset(
  from: Keypair,
  asset: Asset,
  payments: Array<{ to: string; amount: bigint }>,
): Promise<string | null> {
  const paid = payments.filter((payment) => payment.amount > 0n);
  if (paid.length === 0) return null;
  return submitClassic(
    from,
    (builder) => {
      for (const payment of paid) {
        builder.addOperation(
          Operation.payment({
            destination: payment.to,
            asset,
            amount: toDecimalString(payment.amount, 7),
          }),
        );
      }
      return builder;
    },
    paid.length,
  );
}
