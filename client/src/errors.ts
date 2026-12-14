/** The contract's `Error` variants (`contracts/pacta/src/errors.rs`), 1..25. */
export const CONTRACT_ERRORS: Readonly<Record<number, string>> = {
  1: "NotAdmin",
  2: "FeeTooHigh",
  3: "BadConfig",
  4: "NotClient",
  5: "NotPayee",
  6: "EscrowNotFound",
  7: "MilestoneIndex",
  8: "WrongState",
  9: "AlreadyFunded",
  10: "NotFunded",
  11: "WindowClosed",
  12: "WindowOpen",
  13: "NotJuror",
  14: "AlreadyCommitted",
  15: "NotCommitted",
  16: "BadReveal",
  17: "NotAssigned",
  18: "StakeLocked",
  19: "ClaimExpired",
  20: "AlreadyClaimed",
  21: "BadSecret",
  22: "NoJurors",
  23: "JurorLimit",
  24: "NotInitialized",
  25: "Overflow",
} as const;

export class PactaError extends Error {
  readonly code: number | null;
  readonly contractError: string | null;
  readonly detail: string | null;

  constructor(message: string, options: { code?: number | null; detail?: string | null } = {}) {
    const code = options.code ?? null;
    const contractError = code === null ? null : (CONTRACT_ERRORS[code] ?? `Unknown(${code})`);
    super(contractError ? `${message} [${contractError} #${code}]` : message);
    this.name = "PactaError";
    this.code = code;
    this.contractError = contractError;
    this.detail = options.detail ?? null;
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

/** Pulls the contract error number out of a host error (`Error(Contract, #11)`). */
export function contractErrorCode(message: string): number | null {
  const match = /Error\(Contract,\s*#?(\d+)\)/.exec(message);
  if (match) return Number(match[1]);
  const fallback = /contract error:\s*(\d+)/i.exec(message);
  return fallback ? Number(fallback[1]) : null;
}

export function toPactaError(error: unknown, context: string, detail?: string | null): PactaError {
  if (error instanceof PactaError) return error;
  const message = errorMessage(error);
  return new PactaError(`${context}: ${message}`, { code: contractErrorCode(message), detail: detail ?? null });
}
