/** The contract's types, decoded into plain JavaScript. Amounts are bigint (i128). */

export type VerdictName = "Release" | "Refund" | "Split";
export type ResolutionName = "Open" | VerdictName;
export type EscrowStatusName = "Created" | "Funded" | "Completed" | "Cancelled";

/** A payee as the client sees it: an address, or a claim hash (sha256 of the secret). */
export type Payee =
  | { kind: "Address"; address: string }
  | { kind: "Claim"; hash: string };

/** What a caller supplies to create an escrow. */
export type PayeeInput =
  | { kind: "Address"; address: string }
  | { kind: "Claim"; hash: Uint8Array };

/**
 * `MilestoneState` is a positional union on chain:
 * `Pending | Submitted(evidence, submitted_ledger, approval_deadline) |`
 * `Approved(released) | Disputed(juror_fee) | Settled(to_payee, to_client)`.
 */
export type MilestoneState =
  | { kind: "Pending" }
  | { kind: "Submitted"; evidence: string; submittedLedger: number; approvalDeadline: number }
  | { kind: "Approved"; released: bigint }
  | { kind: "Disputed"; jurorFee: bigint }
  | { kind: "Settled"; toPayee: bigint; toClient: bigint };

export interface Milestone {
  amount: bigint;
  state: MilestoneState;
}

export interface Escrow {
  id: number;
  client: string;
  payee: Payee;
  total: bigint;
  funded: boolean;
  status: EscrowStatusName;
  createdLedger: number;
  milestones: Milestone[];
}

export interface Dispute {
  milestone: number;
  jurors: string[];
  votesCommitted: number;
  votesRevealed: number;
  openedLedger: number;
  voteDeadline: number;
  verdict: ResolutionName;
}

export interface Config {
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

export interface Stats {
  escrows: number;
  volume: bigint;
  disputed: number;
  settled: number;
}
