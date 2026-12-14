# Pacta decisions

Choices made while implementing `docs/SPEC.md` where the spec leaves room. Each one
keeps the invariant "contract asset balance == unreleased milestone amounts + juror
stakes" true.

## ABI / types

- `MilestoneState` cases are positional. Soroban contract types cannot carry named
  enum fields, so the spec's `Submitted { evidence, submitted_ledger,
  approval_deadline }` is `Submitted(BytesN<32>, u32, u32)`, `Approved(i128)`,
  `Disputed(i128)` and `Settled(i128, i128)`. Field meaning is documented on the
  enum. The third `Submitted` field is the snapshotted approval deadline.
- `Dispute.verdict` is `Resolution` (`Open | Release | Refund | Split`) and not the
  spec's `Option<Verdict>`: a contract type cannot nest an enum in an `Option` (the
  SDK generates no `ScVal` conversion for it, so the crate does not compile).
  `Open` means `None`.
- `Escrow.status` is `Creator -> Funded -> Completed | Cancelled`; `Completed` is set
  by the transition that leaves every milestone `Approved` or `Settled`.
- `Dispute` carries `opened_ledger` and `vote_deadline`; `vote_deadline` is
  `opened_ledger + vote_window` snapshotted when the dispute opens.
- `Held { gross, fee, claim_deadline }` is the internal record for a claim-link
  release; `claim_deadline` is `release_ledger + claim_expiry` snapshotted when the
  value is held. It replaced the old separate `ReleasedAt` key.
- `ClaimCommit { commit: BytesN<32>, committed_ledger: u32 }` is the stored claim
  intent, under `DataKey::ClaimCommit(id, index)`, next to the `Held` record the
  payout uses. `dispute` takes `caller: Address` first, then `id`, `index`, `reason`.

## Windows

- Every window is a deadline snapshotted on chain when its clock starts, never
  read live from config. `set_config` changes windows for future clock starts
  only; it never moves an in-flight deadline or changes when value can move.
- `WindowOpen` means "too early", `WindowClosed` means "too late".
- `submit` stores `approval_deadline = submitted_ledger + config.approval_window`.
  `auto_approve` succeeds from the stored `approval_deadline` onward and fails
  with `WindowOpen` one ledger earlier. `approve` keeps working after the window
  opens (the client may still accept explicitly).
- `dispute` is refused with `WindowClosed` from the stored `approval_deadline`. It
  stores `vote_deadline = opened_ledger + config.vote_window`, where
  `opened_ledger` is the ledger the dispute opens at.
- `commit_vote` is refused with `WindowClosed` from the stored `vote_deadline`,
  and `settle` without a strict majority is refused with `WindowOpen` until it.
  Shortening `vote_window` after a dispute opens therefore cannot let anyone
  settle it early.
- A claim commit is revealable while `ledger < committed_ledger + 30`, and the
  claim is refused with `WindowClosed` from `committed_ledger + 30`. The 30-ledger
  window is a constant (`CLAIM_COMMIT_WINDOW`), not a config field, so the
  constructor's argument list stays as the spec has it.
- A stored claim commit owns the slot while it is live: `claim_commit` is refused
  with `AlreadyCommitted` until it is 30 ledgers old. From `committed_ledger + 30`
  on it is stale, and the next commit overwrites it. `WindowClosed` is therefore no
  longer returned by `claim_commit` — the only late-commit failure left is
  `ClaimExpired`, once the held value's stored `claim_deadline` is reached.
- A claim-link release stores `claim_deadline = release_ledger + config.claim_expiry`
  in `Held` when the value is held. `claim_commit` and `claim` are refused with
  `ClaimExpired` from that ledger on, and `reclaim_expired` is refused with
  `WindowOpen` until it; the link and the reclaim window do not overlap.
  Shortening `claim_expiry` after a release cannot expire a live link early or
  open the reclaim path early.

## Money

- The platform fee is taken when value is released. Address payees are paid at
  `approve`/`auto_approve`/`settle`; a claim-link payee's share is held in the
  contract and paid (net) at `claim`, with the fee at that point. An unredeemed link
  therefore refunds the full amount on `reclaim_expired`, with no fee.
- A disputed `Release` pays `amount - platform_fee - juror_fee` where the platform
  fee is on the full `amount` (spec rule). With a claim-link payee the gross held is
  `amount - juror_fee` and the platform fee comes out of it at `claim`, so the two
  legs always sum back to `amount`.
- `juror_fee = min(amount * 200 / 10_000, amount * 2_000 / 10_000)`; the cap never
  binds today and exists so a future juror-fee change cannot exceed 20%.
- The juror fee is split evenly among revealers, with the remainder to the first
  revealer in draw order. With no revealers the fee goes to the treasury.
- Slashing follows the commitment, not the settlement timing: a juror with no
  commit loses `juror_stake`; a juror who committed but did not reveal keeps their
  stake and earns no fee; a revealer keeps their stake and shares the fee. This
  holds for an early settle and for a settle after the vote window, so the only
  thing that costs a juror money is failing to act at all. A juror who committed
  is never removed from the registry by a settlement.
- `Stats.volume` is the sum of escrow totals at funding time; `Stats.escrows` counts
  escrows created. Ids start at 1 and come from a persistent `EscrowCounter` key
  extended to max TTL, so clearing or expiring instance storage cannot restart ids
  at 1 and overwrite surviving escrow entries.
- Amounts must be positive and each total uses checked arithmetic; an overflow in a
  total is reported as `BadConfig`. Fee arithmetic (`money.rs`) also uses checked
  arithmetic and reports `Overflow` instead of panicking.
- In `approve`, `auto_approve` and `settle` the terminal escrow state, dispute
  verdict, claim deadline, juror locks/stakes/registry and stats are persisted
  before any token transfer; the transition event is published after those writes
  and before the transfer legs. The transfer legs are therefore last, and the
  ordering is asserted by a scripted asset test.

## Jury

- A verdict needs a strict majority of the whole panel (`> juror_count / 2`) before
  `settle` may fire early. After `vote_window` the same rule decides, and no
  majority or a tie resolves as `Split`. A strict-majority early settle no longer
  slashes a juror who had committed but not yet revealed: see the slashing rule
  under Money.
- Revealers keep their stake (the panel stake is locked, not spent). A juror with
  no commit loses `juror_stake` to the treasury and is removed from the registry,
  so a juror must re-register after a slash; a juror who committed keeps their
  stake and their registration.
- `reveal_vote` is accepted any time before the dispute settles, so a commit made
  inside the window cannot be stranded by a settlement race it cannot see. Commits
  are refused from the stored `vote_deadline` on. That deadline is snapshotted when
  the dispute opens (`opened_ledger + config.vote_window`), so a later `set_config`
  cannot move it; the panel size and each juror's stake are likewise fixed at
  dispute time.
- Commit format: `sha256(tag || salt)`, tag `0 = Release`, `1 = Refund`,
  `2 = Split`, `salt` 32 bytes. The payout address and the escrow are bound by the
  per-(escrow, milestone, juror) storage key, so the commitment itself only has to
  bind the verdict.
- Selection: the registry is kept sorted by address; seed is
  `sha256(ledger_sequence_le_u32 || escrow_id_le_u64 || milestone_index_le_u32)`;
  the first pick starts at `seed[0] % n` and pick `k` adds the big-endian `u16` at
  `seed[(2k) % 32 ..]`, probing forward one slot on collision.

## Authorisation

- Escrow actions that have a single actor `require_auth` that actor's address
  directly (client on `fund`/`approve`/`cancel`, payee on `submit`, juror on
  `commit_vote`/`reveal_vote`). A wrong caller is rejected by the host's auth check
  before the contract body runs; that is what the auth tests assert.
- `dispute` carries an explicit `caller: Address` because either party may open it.
  It does `caller.require_auth()` and then accepts `caller` only when it is the
  escrow's client or, for an `Address` payee, the payee itself. A stranger who does
  sign is rejected with `NotPayee`; a stranger whose signature is not on the call
  fails the host's auth check. On a `Claim` payee the client is the only accepted
  caller and anyone else gets `NotClient`, which makes `NotClient` reachable and
  tested for the first time.
- `NotPayee` is also returned by `claim`, `claim_commit` and `reclaim_expired` for
  an escrow whose payee is an address.
- A claim-link escrow has no payee address to sign, so `submit` and `dispute` on
  one require the client's authorisation; `approve` and `cancel` are client-only
  anyway. The claim link itself is the authorisation to receive.
- The constructor does not require the admin's signature: the deploy transaction
  already authorises the deployment and the deployer chooses the admin.

## State

- `cancel` is allowed while the escrow is `Created` (nothing to refund) or `Funded`
  with every milestone still `Pending`; anything later is `WrongState`.
- `submit` on a not-yet-funded escrow is `NotFunded`, on a cancelled or completed
  one `WrongState`.
- `claim`/`reclaim_expired` mark the milestone as claimed/reclaimed rather than
  changing its state, because the spec's `MilestoneState` has no claimed case; the
  `Claimed` key is what makes both one-shot. The claim commit lives under its own
  `ClaimCommit` key, next to the `Held` record (which carries `claim_deadline`) the
  claim needs. A stale commit is overwritten in place, never deleted, so the record
  always shows the last commitment that owned the link.
- Jurors are stored in persistent storage next to their stakes. Config and stats
  live in instance storage; the escrow id counter (`EscrowCounter`) lives in
  persistent storage and is extended to max TTL. Missing config or stats returns
  `NotInitialized` instead of panicking; `money.rs` returns `Overflow` instead of
  panicking on impossible fee arithmetic.
- The registry is capped at 64 (`MAX_JURORS`): `dispute` reads the whole sorted
  list and the client covers one `Locked` key per juror in its footprint, so an
  unbounded registry makes a dispute expensive and eventually unbuildable. A
  registration past the cap is `JurorLimit` and takes no stake. `MAX_PANEL_JURORS`
  (9) remains the cap on the configured panel size; the two numbers are separate on
  purpose, because a 64-juror panel is neither useful nor affordable.
- Persistent writes extend the entry to `env.storage().max_ttl()`, so an escrow, a
  dispute, a stake or the escrow id counter cannot archive away between a settlement
  and a demo read. Reads keep the cheaper 60-day extension. Instance storage keeps
  its 15-day threshold and 60-day extension; if its config or stats entry is absent,
  reads that need it return `NotInitialized`.

## Claim links

- `claim` is two transactions: `claim_commit(commit)` first, then
  `claim(secret, dest)` inside 30 ledgers. The commit is
  `sha256(secret || utf8(dest_strkey))`, where `dest_strkey` is
  `Address::to_string()`. The destination is part of the hash, so a successful
  reveal cannot be redirected to another address, and the commit itself reveals
  neither the secret nor the destination. A failed `claim`, however, reverts and
  publishes the secret: see the failed-reveal limitation below.
- One commit slot per `(escrow, milestone)`, exclusive while live. A commit needs
  the value to be held already (after `approve`/`auto_approve`/`settle`), a live
  claim window, and either an empty slot or a stored commit that is 30 ledgers old.
  A live stored commit makes the call `AlreadyCommitted`, so no observer can rebind
  a leaked secret to another destination inside an open window. A stale stored
  commit is dead and is overwritten, which is what stops a junk commit from gagging
  the link for good. A claim without a commit is `NotCommitted`; a commit that does
  not match the reveal is `BadSecret`, as is a wrong secret.
- Why a commit set was rejected. An append-only set (up to 8 commits, each
  revealable inside its own 30 ledgers) makes every appended destination legitimate,
  and the reveal transaction publishes the secret before it lands. A watcher can
  therefore append `sha256(secret || utf8(watcher_dest))` after the honest holder's
  commit and be paid, so the round-2 property "a copied reveal cannot be
  redirected" becomes false: in the test that shipped with that design the watcher
  received 4,875 of a 5,000 milestone and the holder received nothing. Anti-gag
  and anti-redirect cannot both hold at an unverifiable commit slot; the slot has to
  be exclusive, so the choice is what a seized slot costs.
- Why no bond. A commit bond (refunded on a winning reveal, forfeited otherwise)
  would price the griefing out, but the holder this product exists for has no wallet
  and no funds at link time, so the bond would defeat the premise. The accepted
  price of griefing is instead one transaction per 30 ledgers, with the funds
  untouched in the contract throughout and the client's `reclaim_expired` returning
  them after `claim_expiry`.
- Failed reveal publishes the secret. A `claim` that reverts — wrong destination,
  stale commit slot, wrong secret or expired link — still publishes its `secret`
  argument on chain. The hash binds the destination of a *successful* reveal; it
  cannot undo a leaked secret. Once the stored commit is stale (30 ledgers after
  it), anyone who read the failed transaction can call `claim_commit` with
  `sha256(secret || utf8(observer_dest))` and then claim to that destination before
  the true holder. This is a known limitation, not a contract-level fix: the holder
  has no bond and no signer. The mitigations are that clients always simulate
  `claim` before signing or broadcasting, so a doomed claim is never sent; the
  lapsed slot keeps the exposure window to 30 ledgers; and `reclaim_expired` returns
  any still-unclaimed value to the client after `claim_deadline`. The accurate
  guarantee is "a successful reveal cannot be redirected", not "a copied secret can
  never be redirected".
- Residual limit, stated plainly: a griefer can take the slot for 30 ledgers at a
  time and keep taking it, so a link can be delayed indefinitely at about one
  transaction per 30 ledgers. No funds move to the griefer, the true holder can land
  their commit in any window the griefer has not taken, and the client's refund path
  is unaffected.
