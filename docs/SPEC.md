# Pacta — product spec v1 (written 2026-12-14)

## What it is
Pacta is milestone escrow for contract work, settled in Stellar stablecoins. A client locks funds against milestones; the freelancer delivers work (an evidence hash) per milestone; the client approves, or the milestone auto-approves after an approval window, so silence never traps a worker. Either party can then put the milestone to a randomly selected, stake-backed jury of Pacta jurors, which votes commit-reveal and settles by majority: release, refund, or split. A juror who never commits is slashed; a juror who committed keeps their stake even when the panel settles before they reveal. A client can also fund an escrow whose payee has no Stellar wallet yet: funds lock against a claim link (a secret whose hash is on-chain) and the link holder claims them to any Stellar address through a commit-then-reveal claim, so a successful reveal cannot be redirected (a failed claim is a known limitation, stated below).

## Who it is for
- Agencies and studios paying subcontractors in USDC across borders.
- Freelance marketplaces, DAOs and grant programs that want white-label escrow with a dispute layer instead of a support inbox.
- Anchors and payroll platforms: escrow is the missing paid-on-delivery primitive in the Stellar stablecoin stack.
- Freelancers without a wallet yet, paid by claim link: the group Stellar exists to serve.

## Why it is not another escrow demo
1. Silence-as-approval: each submitted milestone auto-releases after a fixed approval window; client ghosting is the number one escrow complaint.
2. Stake-backed jury: jurors post a stake to register; a dispute draws a deterministic sample of jurors (seeded by ledger sequence, escrow id and milestone index); votes are commit-reveal; a juror who never votes is slashed to the treasury, while one who committed and was cut off by an early settlement keeps their stake; revealers share a fee from the disputed amount.
3. Claim links: at funding time the payee can be a hash, not an address; the link redeems once to any Stellar address. This removes the must-have-wallet-and-trustline-before-payment blocker.
4. On-chain accounting: one platform fee, capped at 5%, taken only on released value; the contract holds the funds; the admin can change configuration but can never move escrowed funds or shorten or extend an in-flight deadline.

## Roles and lifecycles
- Admin: sets configuration. Caps enforced on chain: fee_bps <= 500; juror_count odd, 3..=9; juror_stake > 0; windows > 0.
- Client: creates, funds, approves, disputes, cancels an escrow that has no submitted milestone. On a claim-link escrow the client is also the only disputer, because the link has no signer.
- Payee: an Address, or a claim hash. An Address payee submits milestones with an evidence hash and can dispute. A claim-link payee cannot: it has no signer, so `submit` and `dispute` on such an escrow are client-only.
- Juror: registers with a stake, is assigned to disputes, commits and reveals a verdict.

Escrow states: Created -> Funded -> (per milestone: Pending -> Submitted -> Approved | Disputed -> Settled) -> Completed | Cancelled. Funded-but-unstarted escrows can be cancelled by the client and refunded in full. A claim-link milestone that is never claimed is reclaimable by the client after the claim expiry window.

Claim links settle in two transactions over a single commit slot. The link holder first calls `claim_commit(id, index, commit)` with `commit = sha256(secret || utf8(dest))`, where `secret` is the 32-byte link secret and `utf8(dest)` is the UTF-8 bytes of the destination address's strkey string (`Address::to_string()`, a `G...` account or `C...` contract id). That transaction is permissionless and reveals neither the secret nor the destination. A few seconds later — one ledger is enough, and 5 s is a comfortable client default — they call `claim(id, index, secret, dest)`, which pays out if the commit matches and lands inside the 30 ledgers that commit opened.

The slot is exclusive while it is live: a further commit is refused with `AlreadyCommitted` until the stored one is `CLAIM_COMMIT_WINDOW` (30) ledgers old, so a copied secret cannot be rebound to another destination inside an open window. Once it is that old and still unrevealed the commitment is dead and the next commit overwrites it, so a junk commit buys at most one window and the true holder's own commit is revealed inside its own 30 ledgers. The wallet-less holder posts no bond and signs nothing, because the link itself is the authorisation and it may have no funds yet. Holding a link shut therefore costs one transaction per 30 ledgers, the funds never leave the contract while that goes on, and `reclaim_expired` returns them to the client after the stored `claim_deadline` if no one ever reveals.

Deadlines are snapshotted on chain when their clock starts: `submit` stores `approval_deadline = submitted_ledger + config.approval_window`; `dispute` stores `vote_deadline = current_ledger + config.vote_window`; and a claim-link release stores `claim_deadline = release_ledger + config.claim_expiry` with the held value. `set_config` changes the windows for future clock starts only, so an admin can never move an in-flight deadline, auto-approve a submitted milestone early, settle an open dispute early or expire a live claim link.

Known limitation: a failed `claim` reverts and publishes the secret; the exact exposure and mitigations are listed under Known limitations below.

## Contract API (Soroban, soroban-sdk 30.0.0)
Types:
- Payee enum: Address(Address) | Claim(BytesN<32>)  // sha256(secret)
- Verdict enum: Release | Refund | Split
- Config struct: admin, asset (SAC Address), treasury, fee_bps u32, juror_stake i128, juror_count u32, approval_window u32 (ledgers), vote_window u32 (ledgers), claim_expiry u32 (ledgers)
- Escrow struct: id u64, client Address, payee Payee, total i128, funded bool, status, created_ledger u32, milestones Vec<Milestone>
- Milestone struct: amount i128, state (Pending | Submitted { evidence: BytesN<32>, submitted_ledger: u32, approval_deadline: u32 } | Approved { released: i128 } | Disputed { juror_fee: i128 } | Settled { to_payee: i128, to_client: i128 }),
- Dispute struct: milestone u32, jurors Vec<Address>, votes_committed u32, votes_revealed u32, opened_ledger u32, vote_deadline u32, verdict Option<Verdict>
- Held (internal record for a claim-link release): gross i128, fee i128, claim_deadline u32
- Stats struct: escrows u64, volume i128, disputed u32, settled u32

Functions:
  __constructor(admin, asset, treasury, fee_bps, juror_stake, juror_count, approval_window, vote_window, claim_expiry)
  set_config(caller, fee_bps, juror_stake, juror_count, approval_window, vote_window, claim_expiry)  // admin only; new windows apply only to future clock starts
  set_treasury(caller, treasury)                                                                  // admin only
  register_juror(juror)      // pulls juror_stake from juror to the contract via the SAC; juror auth
  unregister_juror(juror)    // returns stake; refused while the juror sits on an open dispute
  create_escrow(client, payee, amounts: Vec<i128>) -> u64
  fund(id)                   // client transfers the total to the contract
  cancel(id)                 // client; only while no milestone is Submitted/Approved/Disputed; refunds the total
  submit(id, index, evidence: BytesN<32>)   // payee; stores approval_deadline = ledger + approval_window
  approve(id, index)                        // client
  auto_approve(id, index)                   // anyone, at or after the stored approval_deadline
  dispute(caller, id, index, reason: BytesN<32>)  // caller is the client or an Address payee, only while Submitted and before the stored approval_deadline; stores vote_deadline = ledger + vote_window
  commit_vote(id, index, juror, commit: BytesN<32>)  // only before the stored vote_deadline
  reveal_vote(id, index, juror, verdict: Verdict, salt: BytesN<32>)
  settle(id, index)          // anyone; early when a strict majority agrees, else at or after the stored vote_deadline
  claim_commit(id, index, commit: BytesN<32>)  // permissionless; owns the claim for 30 ledgers, overwritable once stale; refused from the stored claim_deadline
  claim(id, index, secret: BytesN<32>, dest: Address)  // claim-link payout, once, after a commit and before the stored claim_deadline
  reclaim_expired(id, index) // client, at or after the stored claim_deadline, refunds an unclaimed release
  get_config() -> Config
  get_escrow(id) -> Escrow
  get_dispute(id, index) -> Option<Dispute>
  get_jurors() -> Vec<Address>
  get_stats() -> Stats
  escrow_count() -> u64

## Money rules (must match the tests exactly)
- platform_fee = amount * fee_bps / 10_000, floor division, taken only when value is released to the payee (approve, auto_approve, claim, and a Release or Split verdict's payee half).
- juror_fee on a disputed milestone = amount * 200 / 10_000 (2%), floor division, capped at 20% of the milestone; paid to revealers, split evenly with the remainder to the first revealer.
- Release verdict: payee gets amount - platform_fee - juror_fee.
- Refund verdict: client gets amount - juror_fee; no platform fee on refunded value.
- Split verdict: pool = amount - juror_fee; payee half = pool / 2 with its platform fee deducted; client gets the rest.
- settle() with fewer than 2 agreeing revealed verdicts resolves as Split.
- On settlement, whatever the timing: a juror who never committed loses juror_stake to the treasury and leaves the registry; a juror who committed but did not reveal keeps their stake, earns no juror_fee and stays registered; a juror who revealed keeps their stake and shares juror_fee. An early settlement therefore no longer punishes a juror who still had time left to reveal.
- Invariant: contract asset balance always equals the sum of unfunded-0, unreleased milestone amounts plus juror stakes. A test must assert it.

## Juror selection
sorted juror list; seed = sha256(ledger_sequence_le || escrow_id_le || index_le); pick juror_count distinct jurors by walking the sorted list with an index derived from the seed bytes (documented, deterministic, testable). Refuse dispute() with an explicit error when fewer than juror_count jurors are registered.

The registry is capped at 64 jurors (`MAX_JURORS`), which bounds the cost of a dispute: `dispute` reads the whole registry, and the client covers every juror's stake-lock key in the transaction footprint. A registration past the cap is refused with `JurorLimit` and takes no stake. Panel size stays a separate, smaller cap: `juror_count` is odd and 3..=9 (`MAX_PANEL_JURORS`).

## Storage lifetime
Every persistent entry the contract writes — the escrow, the milestone holding record (including its `claim_deadline`), the dispute, the claim commit, the juror registry, a stake, a lock, a commit, a reveal, the claimed marker and the escrow id counter — is extended to the network's maximum TTL (`env.storage().max_ttl()`) on write, so judged state cannot archive out from under a settlement or a demo. The escrow id counter lives in persistent storage so an instance-storage expiry cannot restart ids at 1 and overwrite surviving escrow entries. Reads extend the shorter 60-day window only, which keeps a read-heavy call cheap. Instance storage (config, stats) keeps its 15-day threshold / 60-day extension; a read that needs config or stats when the entry is absent returns `NotInitialized` rather than panicking.

## Errors
#[contracterror] enum Error with one variant per failure: NotAdmin, FeeTooHigh, BadConfig, NotClient, NotPayee, EscrowNotFound, MilestoneIndex, WrongState, AlreadyFunded, NotFunded, WindowClosed, WindowOpen, NotJuror, AlreadyCommitted, NotCommitted, BadReveal, NotAssigned, StakeLocked, ClaimExpired, AlreadyClaimed, BadSecret, NoJurors, JurorLimit, NotInitialized, Overflow. Code numbers are part of the ABI: 1..23 are frozen and new variants append (NotInitialized = 24, Overflow = 25). Missing config/stats and fee-arithmetic overflow return these typed errors instead of panicking. Every failure path has a test.

## Known limitations
- **Failed claim publishes the secret.** A failed `claim` reverts and publishes its `secret` argument in the transaction. The commitment binds the destination of a *successful* reveal, not a secret that has already leaked. Once the commit slot is stale (30 ledgers after that commit), anyone who read the failed transaction can call `claim_commit` with `sha256(secret || utf8(their_dest))` and then claim to their own address before the link's true holder. There is no contract-level fix in this version; the mitigations are that clients always simulate `claim` before signing or broadcasting, so a doomed claim is never sent; the lapsed slot keeps the exposure window to 30 ledgers; and `reclaim_expired` returns any still-unclaimed value to the client after `claim_deadline`. The accurate guarantee is that a successful reveal cannot be redirected, not that a copied secret can never be redirected.

## Client and demo (TypeScript, @stellar/stellar-sdk 17.x, Node >= 22.12)
- client/src/pacta.ts: typed wrapper: read state over Soroban RPC, build and send invocations with a local Keypair, simulate -> assemble -> sign -> send -> poll.
- scripts/deploy.ts: upload wasm, deploy with constructor args, write deployments/testnet.json.
- scripts/demo.ts: end-to-end testnet run with throwaway keys funded by friendbot: register 3 jurors, create and fund an escrow with 2 milestones, submit + approve milestone 1, submit milestone 2 and let it auto-approve, then a claim-link escrow committed and revealed from a fresh address, then a disputed milestone with 3 juror commits/reveals and a Release verdict. Print every tx hash and an explorer link. Total under 90 seconds.
- scripts/dashboard.ts: zero-dependency Node http server on port 4173 serving one static HTML page plus a JSON API that reads the deployed contract over RPC; flags --exit-after <seconds> and --port <n>. No build step, no framework.
- tests: node:test unit tests for hashing/encoding and money math; a testnet integration test gated on PACTA_NETWORK=testnet.

## README (judge path under 5 minutes)
1. cargo test in contracts/ (no network needed). 2. npm ci && npm run demo in client/ against the deployed testnet contract. 3. npm run dashboard for the live view. Sections: what it is, who it is for, architecture (mermaid), how to run, deployed testnet contract id and tx hashes, security model and known limits, honest status of what is unfinished, license MIT.
