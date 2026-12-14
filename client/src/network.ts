/** Testnet endpoints and network constants. Testnet only: nothing here touches mainnet. */
export const TESTNET = {
  rpcUrl: "https://soroban-testnet.stellar.org",
  networkPassphrase: "Test SDF Network ; September 2015",
  horizonUrl: "https://horizon-testnet.stellar.org",
  friendbotUrl: "https://friendbot.stellar.org",
} as const;

export function explorerTx(hash: string): string {
  return `https://stellar.expert/explorer/testnet/tx/${hash}`;
}

export function explorerContract(id: string): string {
  return `https://stellar.expert/explorer/testnet/contract/${id}`;
}

export function explorerAccount(address: string): string {
  return `https://stellar.expert/explorer/testnet/account/${address}`;
}

/** Seven decimals, like USDC on Stellar. */
export const STABLECOIN_DECIMALS = 7;

export const DEMO_STABLECOIN_CODE = "PACTUSD";

/** One whole stablecoin unit in stroops. */
export const UNIT = 10n ** BigInt(STABLECOIN_DECIMALS);
