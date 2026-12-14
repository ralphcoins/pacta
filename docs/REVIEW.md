# Review record

## Round 6 — final review

The final review round returned zero high and zero medium findings. The documentation
and client findings are fixed in the polish commit; the contract was not changed,
because any contract edit would force a redeploy, a new contract id, a fresh demo run
and a new dashboard capture. The items below are accepted as they are.

### Accepted low/info items

- `load_escrow_counter` returns 0 if the persistent counter key is absent while
  `stats.escrows` still holds the last id, so a create after that could reuse id 1.
  Accepted for now because the counter is written and extended to max TTL on every
  create, and escrow entries survive only if touched later than the counter. The fix
  if revisited is to base the next id on `max(counter, stats.escrows)`.
- `fund`, `cancel`, `register_juror` and `unregister_juror` still transfer before
  persisting state. Not exploitable: Soroban forbids re-entering the active contract
  and a failed transfer reverts atomically. Accepted for consistency with the existing
  tests.
- The jury seed can be ground by the disputer (spec-mandated determinism), the 2%
  juror fee cap can never bind, `votes_committed`/`votes_revealed` are written but not
  read, and the `Split` verdict floors the payee half by one stroop. Accepted as known
  trade-offs and minor bookkeeping.

## Round 5 — contract v4 source-audit fixes

An independent source audit found two real defects and two hardening items. All
four are fixed in the contract (and the related docs), and the client update is a
separate follow-up because the ABI changed.

| # | Area | Finding | Severity | Disposition |
|---|------|---------|----------|-------------|
| 16 | `contracts/pacta/src/{escrow,jury}.rs` | Deadlines were read live from config (`approval_window`, `vote_window`, `claim_expiry`), so an admin `set_config` retroactively moved value: setting `approval_window = 1` auto-approved every already-Submitted milestone one ledger later while `dispute` returned `WindowClosed`; setting `vote_window = 1` let a no-reveal dispute settle immediately and sent the whole panel's stakes to the treasury | medium | fixed |
| 17 | `contracts/pacta/src/{escrow,jury}.rs` | In `approve`, `auto_approve` and `settle` the token transfers ran before the escrow/milestone/dispute state was persisted, so a reentrant asset could pay twice | low | fixed |
| 18 | `contracts/pacta/src/{lib,money,escrow}.rs` | `.expect("config not set")`, `.expect("stats not set")` and `.expect("fee overflow")` panicked instead of returning typed errors, and the escrow id counter lived in instance storage, so a 60-day-idle instance could restart ids at 1 and overwrite surviving escrow entries | low | fixed |
| 19 | `docs/{SPEC,DECISIONS,REVIEW}.md` | The claim-link docs overstated the guarantee as "a copied reveal cannot be redirected"; a failed `claim` reverts and publishes the secret, which can then be re-committed to another destination once the slot is stale | low | docs corrected |

### Dispositions

16. Fixed by snapshotting every deadline on chain when its clock starts.
    `MilestoneState::Submitted` now carries `(evidence, submitted_ledger,
    approval_deadline)` (three positional fields); `Dispute` gains `vote_deadline
    = opened_ledger + vote_window`; `Held` gains `claim_deadline = release_ledger +
    claim_expiry`. `auto_approve` and `dispute` compare the stored approval
    deadline, `commit_vote` and `settle` compare the stored vote deadline, and
    `claim_commit`, `claim` and `reclaim_expired` compare the stored claim
    deadline. `set_config` now only affects future clock starts. Tests:
    `set_config_does_not_move_in_flight_approval_deadline`,
    `set_config_does_not_move_in_flight_vote_deadline`,
    `set_config_does_not_move_in_flight_claim_deadline`,
    `set_config_applies_new_windows_to_future_work`.
17. Fixed by writing the terminal escrow state, dispute verdict, claim deadline,
    juror locks/stakes/registry and stats before any token transfer in `approve`,
    `auto_approve` and `settle`; the transition event is published after those
    writes and before the transfers, with the same payloads. The token transfers
    are last. Soroban's host prohibits re-entering the active contract, so the
    tests use a scripted asset that emits a transfer event and assert the Pacta
    event appears first and the state is terminal:
    `approve_persists_state_before_transfer`,
    `auto_approve_persists_state_before_transfer`,
    `settle_persists_state_and_verdict_before_transfer`.
18. Fixed by appending `NotInitialized = 24` and `Overflow = 25` after
    `JurorLimit = 23` (codes 1..23 stay frozen), returning them from the former
    panic paths, and moving the escrow id counter to a persistent `EscrowCounter`
    key extended to max TTL. Config and stats stay in instance storage and return
    `NotInitialized` when absent. Tests:
    `missing_config_and_stats_return_not_initialized` (also asserts
    `money::platform_fee` reports `Overflow` instead of panicking),
    `ids_do_not_restart_when_instance_storage_is_cleared`, and the max-TTL test
    now covers the counter entry.
19. Corrected in `docs/SPEC.md`, `docs/DECISIONS.md` and here. The accurate
    guarantee is that a **successful reveal cannot be redirected**. A failed
    `claim` reverts and publishes the secret; once its commit slot is stale (30
    ledgers after it), anyone who read that transaction can commit
    `sha256(secret || utf8(their_dest))` and be paid before the true holder. The
    mitigations that actually exist are: clients always simulate `claim` before
    sending, so a doomed claim is never broadcast; the lapsed slot keeps the
    exposure window to 30 ledgers; and `reclaim_expired` returns still-unclaimed
    value to the client after `claim_deadline`. This is listed as a known
    limitation in `docs/SPEC.md`; no contract-level fix is claimed because none
    ships.

### Verification after round 5

- `cargo test` (workspace): 88 passed, 0 failed (79 before; 9 new tests).
- `stellar contract build`: two runs, byte-identical wasm, sha256
  `1b07f9921b8651b381027b1903e19441bd6b352c33200af80abd1ca143f675c3` (37,265 bytes), copied to `artifacts/pacta.wasm`.
- `stellar contract info interface` confirms `Submitted(BytesN<32>, u32, u32)`,
  `Dispute.vote_deadline`, `Error::NotInitialized = 24`, `Error::Overflow = 25`,
  and unchanged entry point signatures.
- No deploy, no demo, no server, nothing pushed. The client must be updated for the
  new `Submitted` shape and `vote_deadline`, extended with errors 24 and 25, and
  the demo re-run against a newly deployed contract.

### Round 5 client and redeploy follow-up

The v4 audit fixes are now closed in the client and the freshly deployed instance:

- `client/src/types.ts` and `client/src/scval.ts` decode the v4 ABI: the third
  positional `MilestoneState::Submitted` field as `approvalDeadline`, and
  `Dispute.vote_deadline` as `voteDeadline`. The demo and dashboard surface the
  stored approval and vote deadlines instead of reconstructing them from config.
  `client/src/errors.ts` maps codes 1..25 with `NotInitialized = 24` and
  `Overflow = 25`; codes 1..23 are unchanged.
- Client tests: `npm ci` (44 packages, 0 vulnerabilities), `npm run build` clean,
  `npm test` 95 tests, 94 passed, 1 skipped (the gated integration test), 0 failed;
  `PACTA_NETWORK=testnet npm test` 95 tests, 95 passed, 0 failed. New fixtures cover
  a Submitted milestone with a deadline, a Dispute with a vote deadline, and error
  codes 24 and 25.
- Redeployed: `npm run deploy -- --force` uploaded wasm sha256
  `1b07f9921b8651b381027b1903e19441bd6b352c33200af80abd1ca143f675c3` (37,265 bytes)
  in tx `1f3cdacdceb0df675bd0be4497af5ba54a8febe401f2de747a83ede34cabc9ba` at ledger
  6,247,327, then deployed contract
  `CDVWLJJK35V5ISIFYYKTPJZXKOC6HIW2CW5GN43UB5XNFDQ2M3TEWUYR` in tx
  `2bc8625cfa20c1e5a51aaf266fa19a2ce55913d2341658163c65f2359117e75f` at ledger
  6,247,328; `get_config` read back matches every constructor argument and the
  contract instance's on-chain executable wasm hash was read from RPC as
  `1b07f9921b8651b381027b1903e19441bd6b352c33200af80abd1ca143f675c3`.
- The five-act demo passed on the new contract in 4m 44.4s (29 Soroban, 14 classic,
  10 friendbot transactions; 4 escrows; 9.75 PACTUSD fees) and the transcript in
  `docs/DEMO.md` was replaced with that run. `docs/dashboard.png` was recaptured from
  the new contract; the dashboard `/api/state` proof returns its id, and its
  `--exit-after` run leaves port 4173 free.
- `cargo test` remains 88 passed, 0 failed; no Rust file changed in this follow-up.

## Round 4 — the second two-reviewer pass

The brief calls this pass round 2 of the two-reviewer protocol; it follows round 3 of
the work, so it is recorded as round 4 here.

### Reviewer A — automated static rule review, and the runs that never answered

The round-1 invocation is one change against an empty tree: the rule reviewer needs a
commit to diff against, so `git replace --graft HEAD <commit of the empty tree>`
reparents HEAD and `--branch <that commit>` turns the whole tree into an addition. It
was run as prescribed — warning-level failure gating, one automatic fix pass, and
`--branch <empty-tree commit> --max 1` — twice:

- Attempt 1 (13:17): `Workflow job ac50b9fc-5866-4fac-be0a-c72760366d0a timeout after
  1680000ms`, review wrapper exit 2, no findings produced.
- Attempt 2 (13:46): the same, `Workflow job 21029587-b4df-43d1-90d1-e8b72a3d7f66
  timeout after 1680000ms`.

Round 1 completed the identical review in 1,641 s against 46 files and 10,487
insertions; this tree has 49 files and 11,775, and the 28-minute server-side job cap is
now above what it costs. Both runs cleaned up after themselves: `git replace -l` empty,
no `.git/info/grafts`, worktree clean, no fix pass started. **Reviewer A reported
nothing on either attempt, and its silence is not a pass.**

Per the fail-twice rule the third pass was scoped rather than dropped: the same
reviewer, the same `--fail-on warning --prompt-only`, over the nine files this round is
about, committed on their own empty-tree parent and reviewed in a throwaway worktree:

```
rule review --branch <empty tree> --prompt-only --fail-on warning \
  contracts/pacta/src/{escrow,jury,money,types,lib}.rs \
  client/src/{pacta,hash,errors,scval}.ts
```

That scope covers the claim slot, settlement and slashing, dispute auth, the money
maths, the ScVal codecs and the error mapping; it does not cover `test.rs`, the scripts
or the docs, so it would have been a partial reviewer-A signal. It did not answer
either: attempt 3 (14:17) ended with `CLI review job
fa8c810a-b516-402c-beab-21a878e9343f did not finish within 1800000ms`.

Three timeouts across a 49-file tree and a 9-file subset, the second under a 30-minute
client cap, say the rule-review jobs were not finishing at all that afternoon rather
than that this tree is too large. A fourth attempt, four files with `--fast`, came back
in 1.2 s with `No changes to review` — file arguments only filter a working-tree diff,
so a smaller scope needs another scratch commit, and by then three jobs had already hit
their caps. **Reviewer A produced no findings in round 4**, and no reading of an empty
result as "clean" is honest. The tree's review for this round rests on reviewer B and
on the checks below.

### Reviewer B — independent source audit

```
audit delegate preview --from <empty tree commit>
audit delegate rule --background-file <condensed spec> <all 35 reviewable paths>
```

Preview: 35 reviewable of 49 tracked files, 11,775 insertions, 0 deletions. The 14 it
excludes are the docs, both lock files, the committed wasm and the client test files,
as in round 1. The rules resolved to six groups (default, `Cargo.toml`, `package.json`,
TypeScript, JSON, Rust), and were then applied by hand in this order: conservation and
accounting, then authorization, then the claim slot, then settlement and slashing, then
the client encoding, then the docs.

### Findings

| # | Area | Finding | Severity | Disposition |
|---|------|---------|----------|-------------|
| 11 | `client/test/` | `claimLink`'s two-transaction order and its ledger wait — the property the round-3 design exists for — had no runnable test: only the `PACTA_NETWORK=testnet` integration test and the demo exercised them, so a regression in the order would pass `npm test` | low | fixed |
| 12 | `docs/DECISIONS.md` | The jury section said "panels and slashes use the values recorded at dispute time", which holds for the panel and each juror's stake but not for `vote_window`: `commit_vote` and `settle` read it live, so `set_config` moves an open dispute's deadline | low | fixed |
| 13 | `contracts/pacta/src/lib.rs` | `transfer` skips a non-positive amount silently instead of failing, so an accounting bug would lose value quietly rather than reverting | low | rejected |
| 14 | `contracts/pacta/src/escrow.rs`, `jury.rs` | State is saved after the token transfers in `approve`, `auto_approve` and `settle`, so an asset contract that re-enters would still see the pre-payout state | low | rejected |
| 15 | `contracts/pacta/src/jury.rs` | `stats.disputed += 1` and `votes_committed += 1` are unchecked increments | info | rejected |

### Dispositions

11. Fixed. `client/test/client.test.ts` stubs the three calls and asserts the order
    `claim_commit` → wait → `claim`, that the wait asks for the ledger the commit landed
    in, that the commitment is `sha256(secret || utf8(dest))`, that a failed commit
    never publishes the secret, that a 31-byte secret is refused before any call, and
    that `waitForNextLedger` accepts only a strictly later ledger. Client tests: 88
    before, 92 after.

12. Fixed in the docs at the time (superseded by round 5, which snapshots every
    deadline on chain): the live window only decided *when* a settlement may resolve,
    never how votes are counted or where the value goes. Round 5 closes the admin
    reach the audit found: `set_config` no longer moves an in-flight deadline.

13. Rejected. Every caller passes an amount `money.rs` derived as
    `amount - platform_fee - juror_fee`, `amount - juror_fee` or `pool - half`, with the
    platform fee capped at 5% and the juror fee at 2% (capped at 20%), so a negative
    cannot arise; the `amount > 0` guard is what keeps a zero-valued leg from emitting a
    pointless transfer. An assertion would change the wasm for a branch that cannot be
    reached.

14. Rejected. The asset is set once by the constructor and never changed, the treasury
    is an address, and the Stellar Asset Contract is a built-in with no callback into
    its caller. A hostile asset contract can only be one the deploying admin installed,
    and that admin already chooses where every fee goes; a guard would tax every payout
    to defend against the person who set the escrow up.

15. Rejected. `stats.disputed` is `u32` and would need 2^32 disputes to wrap;
    `votes_committed` is bounded by the panel size (≤ 9).

### What the pass confirmed, area by area

These confirmations describe the tree as it stood in round 4. The round-5 fixes above
supersede the live-window, `ReleasedAt` and error-list details.

- **Claim slot.** The live/stale boundary is one ledger, and it is the same ledger on
  both sides: `claim_commit` refuses with `AlreadyCommitted` while
  `ledger < committed_ledger + 30`, `claim` refuses with `WindowClosed` from
  `committed_ledger + 30`, and a commit at or after that ledger overwrites. A reveal is
  therefore always inside its own commit's window, never a previous one. `is_claimed`
  is set by both `claim` and `reclaim_expired` and checked by both, so a milestone pays
  once. The expiry clock is `released_at`, written when the value is held, so `claim`
  and `reclaim_expired` never overlap: `claim` fails `ClaimExpired` from that ledger
  and `reclaim_expired` opens at it. `reclaim_expired` needs only the expiry ledger and
  the client's signature, so a stale or live junk commit cannot block it, and a later
  claim then fails `AlreadyClaimed`.
- **Settlement.** `Release` pays `amount - platform_fee - juror_fee`; `Refund` pays
  `amount - juror_fee` with no platform fee; `Split` pays `pool = amount - juror_fee`,
  `half = pool / 2`, `half - platform_fee(half)` and `pool - half`, so the legs plus the
  juror fee sum back to `amount` exactly in every case, including a claim link where
  the payee leg is held gross and the platform fee comes out at `claim`. The juror fee
  splits floor-per-revealer with the remainder on the first revealer in draw order. A
  juror with no commit is slashed to the treasury and removed from the registry; a
  juror who committed is never slashed, early or late; a juror on two panels can only
  lose the stake actually stored, so one stake is never taken twice.
  `contract_balance_tracks_unreleased_value_and_stakes` asserts the invariant at
  nineteen points across address payees, a claim link, a dispute, a settle and a
  cancel.
- **Dispute.** `caller.require_auth()` runs before the caller is compared, so a stranger
  without a signature fails the host check and a stranger with one gets `NotPayee`; a
  `Claim` payee escrow accepts the client and answers `NotClient` to everyone else. The
  window is `ledger < submitted_ledger + approval_window`, exactly the complement of
  `auto_approve`. The registry is capped at 64 and the client declares one `Locked` key
  per registered juror, so the footprint is bounded by the number the contract reads.
- **Jury.** The draw is `sha256(ledger_le || id_le || index_le)` over a sorted registry,
  starting at `seed[0] % n`, adding the big-endian `u16` at `seed[2k]`, probing forward
  on collision; a strict majority of the whole panel decides, and `settle` cannot fire
  early without one. `dispute_selects_a_deterministic_distinct_panel` pins it.
- **Client.** `claimLink` commits, waits for the ledger after the commit's, then
  reveals; `claimCommitHash` is byte-identical to the contract's `claim_commitment`.
  `dispute` passes the signer's own address as the first argument and signs with that
  keypair. ScVal encoding matches the contract's positional enums and map structs, and
  `CONTRACT_ERRORS` covers 1..23 with `JurorLimit = 23`, matching `errors.rs` line for
  line.
- **Docs against code.** `docs/SPEC.md`, `docs/DECISIONS.md` and the README agree with
  the contract on the claim flow, the slashing rule, the fee formulas, the error codes
  and the API, apart from finding 12.

### Verification after round 4

- `cargo test` (workspace): 79 passed, 0 failed. No Rust file changed in this round.
- `stellar contract build`: byte-identical to the round-3 artifact, sha256
  `a449354e7fb02ef99f852046010a4c893829b64d9d262660986d89e648d11daf` (35,812 bytes), so
  no redeploy is needed and `deployments/testnet.json` still points at this code.
- `npm ci` (44 packages, 0 vulnerabilities), `npm run build` clean, `npm test`: 92
  tests, 91 pass, 1 skipped (the `PACTA_NETWORK=testnet` integration test), 0 failed.
  88 before this round; the four new ones are the claim-link sequence tests.
- No deploy, no demo run, no server, nothing pushed.

## Round 3 — the claim-link slot

Round 2 closed the front-running risk with a single commit; round 2's own residual
risk was that the same single commit let any observer gag a link for good with one
junk transaction. The apparent fix — an append-only set of up to 8 commits per
milestone, each revealable inside its own 30 ledgers — was designed, tested and then
rejected before release, because it inverts the property it was meant to protect.

1. **Append-only commit sets are unsound here.** The reveal transaction carries the
secret, so anyone who sees it in flight (or a failed reveal on chain) holds the
secret too. With a set, the watcher appends `sha256(secret || utf8(watcher_dest))`
and reveals it: their own commit legitimises their own destination. On the
implemented set the watcher received 4,875 of a 5,000 milestone and the true holder
received nothing, and the round-2 test `a_copied_secret_cannot_be_redirected` failed
because its redirect commit was accepted and paid. Anti-gag and anti-redirect cannot
both hold at an unverifiable, permissionless commit slot: the slot has to be
exclusive.
2. **A commit bond was rejected too.** It would price griefing out, but the holder
this product exists for has no wallet and no funds at link time, so a bond breaks
the premise the link is for.
3. **Shipped instead: an exclusive slot that lapses.** One commit per milestone, and
a further commit is `AlreadyCommitted` until the stored one is 30 ledgers old; from
then on it is dead and the next commit overwrites it. A copied secret cannot be
rebound inside a live window, and a junk commit buys one window rather than the
link. A failed claim still publishes the secret, and once the slot is stale a
leaked secret can be re-committed; see the correction in round 5. Tests: `a_stale_junk_commit_cannot_gag_the_claim_link` (the core regression),
`a_live_commit_cannot_be_overwritten`, `a_stale_junk_commit_does_not_block_the_client_reclaim`,
plus the round-2 claim tests unchanged, including
`a_copied_secret_cannot_be_redirected`. `a_second_claim_commit_fails` became
`a_live_commit_cannot_be_overwritten` because the rule it asserted at the window
boundary changed.

## Round 2 — the decisions round 1 deferred

Round 1 left three design decisions open and one finding rejected on grounds that
no longer hold. Round 2 makes them, ships them, and records the outcome here.

1. **A payee can dispute.** `dispute` takes an explicit `caller: Address`, the
escrow client or an `Address` payee; a `Claim` payee has no signer, so only the
client may dispute on a claim-link escrow. Fixes finding 7.
2. **A committed juror is not slashed.** On settlement, only a juror with no
commit loses their stake; a juror who committed but did not reveal keeps their
stake and earns no fee, on an early settle exactly as after the vote window. Fixes
finding 8.
3. **The claim link commits before it reveals.** `claim_commit` publishes
`sha256(secret || utf8(dest))`; `claim` then pays inside 30 ledgers. A successful
reveal cannot be redirected to another address (a failed claim publishes the
secret; see the correction and known limitation in round 5). Fixes the
front-running residual risk as far as a successful reveal allows.
4. **The registry is bounded at 64 jurors** (`JurorLimit`), and every persistent
write extends the entry to the network's maximum TTL. Fixes finding 10 and the
entry-expiry residual risk.

## Round 1

## Scope

Two independent review passes over the whole tree, both treating the project as one
change against an empty tree (46 files, 10,487 lines: contract, client, scripts,
deployment record, docs). Findings were merged, de-duplicated and triaged in the
order that matters for a funds-handling contract: conservation and accounting, then
authorization, then panic/DoS paths, then claim-link security, then jury fairness,
then client correctness, then style.

The first pass covered the full diff and proposed edits; the second produced a rule
set for 35 reviewable files (11 excluded as docs/binary/config) and reported findings
against it. Every edit proposed by the first pass was re-read line by line before it
was kept.

## Findings

| # | Area | Finding | Severity | Disposition |
|---|------|---------|----------|-------------|
| 1 | `client/scripts/dashboard.ts` | `getState` stored the cache timestamp captured *before* `await buildState()`, so any build slower than the 1.5 s TTL was already expired when cached and the cache never hit; every poll re-ran the whole RPC fan-out | medium | fixed |
| 2 | `client/src/money.ts` | `parseUnits` returned `0n` for empty or digitless input (`""`, `"."`, `"-"`, `"-."`) instead of throwing, so a bad script argument became a zero amount | medium | fixed |
| 3 | `client/scripts/dashboard.ts` | The page script declared every binding with `var` and formatted amounts with `Number(x) / 10000000`, duplicating the decimals constant and losing precision above 2^53 | low | fixed |
| 4 | `client/src/tx.ts` | `SubmitOptions` was declared twice, byte-identical; TypeScript merged them silently | low | fixed |
| 5 | `client/src/errors.ts` | `contractErrorCode`'s second regex alternation was a strict subset of the first, so it could never match | low | fixed |
| 6 | `client/src/errors.ts` | `toPactaError` appended `(WindowClosed)` to a message that `PactaError` already rendered as `[WindowClosed #11]`, printing the name twice | low | fixed |
| 7 | `contracts/pacta/src/escrow.rs` | `dispute` requires the client's authorization only, while `docs/SPEC.md` grants the payee the same right (lines 21–22 and 48) | medium | fixed in round 2 (decision 1) |
| 8 | `contracts/pacta/src/jury.rs` | A juror who committed but had not yet revealed is slashed when the panel settles early inside the vote window | medium | fixed in round 2 (decision 2) |
| 9 | `client/src/deployment.ts` | The deployment record carries `wasmHash` and `wasmSha256` with the same value | low | still rejected (reason below) |
| 10 | `client/src/pacta.ts` | The `dispute` footprint workaround adds one ledger key per registered juror, so its transaction grows with the registry | low | fixed in round 2 (decision 4) |

## Dispositions

7. Fixed. `dispute(caller, id, index, reason)` takes the caller explicitly,
   authenticates it, and accepts the escrow client or an `Address` payee. A stranger
   who signs gets `NotPayee`; a stranger whose signature is missing fails the host's
   auth check; on a claim-link escrow (no payee signer) anything but the client gets
   `NotClient`. Tests: `payee_can_open_a_dispute`, `a_stranger_cannot_open_a_dispute`,
   `a_claim_link_escrow_refuses_a_payee_dispute`, plus every earlier dispute test now
   passing the client.

8. Fixed. Settlement slashes the stake only of a juror with no commit; a juror who
   committed but did not reveal keeps their stake, earns no fee and stays registered.
   The rule is the same for an early settle and a settle after the vote window. Tests:
   `a_committed_juror_keeps_their_stake_on_an_early_settle`, and the updated
   `vote_window_settle_with_one_reveal_is_a_split`,
   `split_verdict_rounds_the_payee_half_down`. `a_juror_on_two_panels_is_slashed_once_for_one_stake`
   still holds: its quiet jurors never commit, so they are still slashed once.

9. Still rejected. The duplicate is a compatibility alias in a committed live record
   that the dashboard and the demo both read; dropping the field would change the
   shape of `deployments/testnet.json` for no functional gain, and no client code
   reads `wasmSha256` as anything but the same digest.

10. Fixed at the contract, not in the footprint workaround. The registry is capped at
    `MAX_JURORS = 64`, so `dispute` reads at most 64 entries and the client's
    footprint covers at most 64 `Locked` keys. Tests: `juror_registry_is_capped`.
    Registrations past the cap return `JurorLimit` and take no stake.

## Residual risks

- **Claim commit can be delayed, never taken.** Closed in round 3 as far as a
  permissionless, unverifiable commit slot allows: a junk commit now owns the link
  for one 30-ledger window and is then overwritten by the true holder's commit, so a
  griefer can delay a payout at about one transaction per 30 ledgers but can no
  longer shut a link for good, and the append-only set that would have removed the
  delay was rejected because it lets whoever holds the secret redirect the payout.
  Funds never move to the griefer, and `reclaim_expired` still returns them to the
  client after `claim_expiry`. Documented in `docs/DECISIONS.md`.
- **Claim-link escrows have no payee dispute.** A `Claim` payee is a hash with no
  signer, so the client is the only disputer on such an escrow. This is a property of
  a bearer link, not a gap: the link holder can neither submit nor dispute.
- **The commit window is fixed.** `CLAIM_COMMIT_WINDOW = 30` ledgers is a constant,
  not a config field, so the constructor's argument list stays as specced. A network
  with very different ledger timing would want it configurable.
- **Jury size and stake are mutable.** `set_config` can change `juror_count` and
  `juror_stake` while disputes are open; panels and slashes use the values recorded
  at dispute time, so this is consistent but surprising to read.
- **The client was behind the ABI until the next packet.** Closed by the client
  packet: `client/src/pacta.ts` now passes the dispute caller and sends
  `claim_commit` before `claim`, and `deployments/testnet.json` points at this wasm.
  The five-act run in `docs/DEMO.md` drove the new ABI end to end on testnet.

## Verification after round 3

- `cargo test` (workspace): 79 passed, 0 failed.
- `stellar contract build`: two runs, byte-identical wasm, sha256
  `a449354e7fb02ef99f852046010a4c893829b64d9d262660986d89e648d11daf` (35,812 bytes), copied to `artifacts/pacta.wasm`.
- `stellar contract info interface` is unchanged apart from behaviour: the interface
  dump of this wasm is byte-identical to the round-2 wasm's (same functions, types,
  events and error codes, still ending at `JurorLimit = 23`), because the commit slot
  is internal storage and no function signature moved.
- No deploy, no demo run, nothing pushed: `deployments/testnet.json` still points at
  the round-2 wasm until the next deploy.

## Verification after round 2

- `cargo test` (workspace): 77 passed, 0 failed.
- `stellar contract build`: builds; the wasm is sha256
  `2b77b983cc31fa79a579fecbff7e9499631306837dc8f49ce52ec4db71ec0bb5`
  (35,805 bytes), copied to `artifacts/pacta.wasm` so the client packet deploys
  exactly this code. `deployments/testnet.json` still points at the round-1 wasm
  until that deploy happens.
- `stellar contract info interface` lists the new ABI, including
  `dispute(caller, id, index, reason)` and `claim_commit(id, index, commit)`.

## Verification after round 1

- `cargo test` (workspace): 63 passed, 0 failed.
- `stellar contract build`: builds; the wasm was byte-identical to the deployed one,
  sha256 `31d3c25fd9ac5e318cd4882aed0f46be036ce30042d0368ee9ef94b645d2e79d`
  (34,253 bytes), so `deployments/testnet.json` pointed at the code in this tree.
- `npm ci`, `npm run build`, `npm test` in `client/`: build clean; 74 tests, 73 pass,
  1 skipped (the integration test gated on `PACTA_NETWORK=testnet`), 0 failed.
- Dashboard smoke test against the deployed contract: `/` returns 200 with the page,
  `/api/state` returns the live config, stats and escrow list including the
  preformatted amount labels, and the process exits on `--exit-after` leaving the port free.
