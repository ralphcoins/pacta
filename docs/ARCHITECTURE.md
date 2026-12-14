# Pacta architecture

How the contract in `contracts/pacta` and the TypeScript client in `client/` are put
together, and what the money rules and the security model actually are. The product
spec is [`SPEC.md`](SPEC.md); choices the spec left open are recorded in
[`DECISIONS.md`](DECISIONS.md); the review history is [`REVIEW.md`](REVIEW.md).

## Actors

| Actor | What they can do |
| --- | --- |
| Admin | `set_config` within the caps below, `set_treasury`. Nothing that moves escrowed value. |
| Client | `create_escrow`, `fund`, `approve`, `dispute`, `cancel` before any milestone starts, `reclaim_expired` on an unclaimed link. On a claim-link escrow the client is also the only signer for `submit` and `dispute`. |
| Payee as `Address` | `submit` an evidence hash, `dispute` before the stored approval deadline. |
| Payee as `Claim(hash)` | No signer at all. Whoever holds the secret redeems the link once, to any address, through `claim_commit` then `claim`. |
| Juror | `register_juror` with a stake, then `commit_vote` and `reveal_vote` on the panels they are drawn into. `unregister_juror` returns the stake unless they sit on an open panel. |
| Anyone | `auto_approve` at or after the stored approval deadline, `settle` once a verdict is decided or the stored vote deadline is reached, `claim_commit` on a live claim link. |

## Escrow and milestone states

`EscrowStatus` is `Created → Funded → Completed | Cancelled`.

- `create_escrow` writes `Created` with 1..32 milestones, each `Pending`, each with a
  positive amount, and a checked total.
- `fund` is the only call that pulls money in: the client transfers the whole total to
  the contract in one SAC transfer, and the total is added to `Stats.volume`.
- `cancel` is allowed while the escrow is `Created` (nothing to refund) or `Funded`
  with every milestone still `Pending`. It refunds the total to the client and is
  `WrongState` afterwards.
- `Completed` is set by the transition that leaves every milestone `Approved` or
  `Settled`.

`MilestoneState` is positional in the ABI because a Soroban contract type cannot
carry named enum fields:

| State | Carries | Reached by |
| --- | --- | --- |
| `Pending` | — | `create_escrow` |
| `Submitted(evidence, submitted_ledger, approval_deadline)` | 32-byte evidence hash, submission ledger, stored approval deadline | `submit` by the payee (the client on a claim-link escrow) |
| `Approved(released)` | net amount already paid to the payee | `approve`, or `auto_approve` at or after the stored approval deadline |
| `Disputed(juror_fee)` | juror fee reserved out of the amount | `dispute`, before the stored approval deadline |
| `Settled(to_payee, to_client)` | the two legs of the verdict | `settle` |

`Dispute.verdict` is `Resolution` (`Open | Release | Refund | Split`) rather than
`Option<Verdict>`, for the same type-system reason: `Open` stands in for `None`.
`Dispute` also carries `vote_deadline`, snapshotted at dispute time.

Every clock has a deadline stored on chain when it starts, and every later check
compares against that stored value, never against live config:

| Clock | Starts at | Stored deadline | Used by |
| --- | --- | --- | --- |
| Approval | `submit` | `Submitted.2 = submitted_ledger + approval_window` | `auto_approve`, `dispute` |
| Vote | `dispute` | `Dispute.vote_deadline = opened_ledger + vote_window` | `commit_vote`, `settle` |
| Claim | value held on a claim-link release | `Held.claim_deadline = release_ledger + claim_expiry` | `claim_commit`, `claim`, `reclaim_expired` |

A claim-link milestone keeps reading `Approved` or `Settled` after the link is paid.
Payout is marked by a separate `Claimed` key, written by both `claim` and
`reclaim_expired` and checked by both, so a milestone pays out at most once.

```mermaid
stateDiagram-v2
  [*] --> Created
  Created --> Funded: fund
  Created --> Cancelled: cancel
  Funded --> Cancelled: cancel while all milestones are Pending
  Funded --> Completed: every milestone Approved or Settled
  state Funded {
    [*] --> Pending
    Pending --> Submitted: submit
    Submitted --> Approved: approve
    Submitted --> Approved: auto_approve at stored approval_deadline
    Submitted --> Disputed: dispute before stored approval_deadline
    Disputed --> Settled: settle
  }
```

## Money rules

All arithmetic is on `i128` stroops with seven decimals, and every division floors.
`fee_bps` is read from the config at the moment of the payout.

| Rule | Formula |
| --- | --- |
| Platform fee | `amount * fee_bps / 10_000`, taken only on value released to a payee |
| Juror fee on a disputed milestone | `min(amount * 200 / 10_000, amount * 2_000 / 10_000)`, i.e. 2% capped at 20% |
| Plain release (`approve`, `auto_approve`) | payee gets `amount - platform_fee`, treasury gets `platform_fee` |
| `Release` verdict | payee gets `amount - platform_fee - juror_fee`, treasury gets `platform_fee` |
| `Refund` verdict | client gets `amount - juror_fee`, no platform fee at all |
| `Split` verdict | `pool = amount - juror_fee`, `half = pool / 2`, payee gets `half - platform_fee(half)`, client gets `pool - half` |
| No majority after the vote window | resolves as `Split` |
| Juror fee distribution | split evenly between the jurors who revealed, remainder to the first revealer in draw order; with no revealers it goes to the treasury |
| Slashing | a juror with no commit loses the stake actually stored for them to the treasury and leaves the registry; a juror who committed is never slashed, early settle or late |
| Claim link | the payee's leg is held gross in the contract, `Held { gross, fee }`, and paid net at `claim`; `reclaim_expired` refunds `gross` with no fee |
| Split rounding example | `amount = 101`, `juror_fee = 2`, `pool = 99`, `half = 49`, `platform_fee(49) = 1` at 250 bps, so payee 48, client 50, treasury 1 |

Worked example from the captured run, milestone of 100 PACTUSD disputed and settled
`Release` at 250 bps: platform fee 2.50, juror fee 2.00, payee 95.50, treasury 2.50,
the 2.00 juror fee split `0.6666668 / 0.6666666 / 0.6666666` between three revealers
(the first in draw order takes the two-stroop remainder). The payee leg, the client leg,
the platform fee and the juror fee sum back to the milestone amount exactly: 95.50 + 0 +
2.50 + 2.00. Every fraction is a floor, so rounding never creates value.

## Setup, caps and configuration

| Cap | Value | Enforced |
| --- | --- | --- |
| Platform fee | ≤ 500 bps | constructor and `set_config` |
| Panel size `juror_count` | odd, 3..=9 | constructor and `set_config` |
| `juror_stake` | > 0 | constructor and `set_config` |
| `approval_window`, `vote_window`, `claim_expiry` | > 0 ledgers | constructor and `set_config` |
| Milestones per escrow | 1..=32 | `create_escrow` |
| Jury registry | ≤ 64 addresses | `register_juror` (`JurorLimit`) |
| Claim commit window | 30 ledgers | constant, not configurable |

`set_config` can change the fee, the stake, the panel size and the three windows.
A window change applies only to future clock starts: `submit`, `dispute` and a
claim-link release store their deadlines at that moment, so an in-flight approval,
vote or claim deadline is never moved by a later `set_config`. `set_treasury` moves
where fees and slashed stakes go. The asset is set once by the constructor and has no
setter. The constructor does not require the admin's signature: the deploy
transaction already authorised the deployment, and the deployer chooses the admin.

## Juror selection

The registry is a sorted `Vec<Address>`, kept in order as jurors register.

```
seed    = sha256(ledger_sequence.to_le_bytes() || escrow_id.to_le_bytes() || index.to_le_bytes())
start   = seed[0] % registry_len
pick k  = (start + be_u16(seed[2k], seed[2k + 1])) % registry_len, probing forward while the slot is taken
```

The draw needs at least `juror_count` registered jurors and fails with `NoJurors`
otherwise. Panel size, each juror's stake and the vote deadline
(`opened_ledger + vote_window`) are snapshotted when the dispute opens; a later
`set_config` cannot move them. Every juror on a panel gets their `Locked` counter
incremented, which is what makes `unregister_juror` fail with `StakeLocked` while
they sit on an open panel.

Commit format is `sha256(tag ‖ salt)` with tag `0 = Release`, `1 = Refund`,
`2 = Split` and a 32-byte salt. The per-`(escrow, milestone, juror)` storage key binds
the address and the escrow, so the commitment only has to bind the verdict. Commits are
refused from the stored `vote_deadline`; reveals are accepted until the dispute
settles, so a commitment made inside the window cannot be stranded by a settlement
race it cannot see.

A verdict needs a strict majority of the whole panel (`count > juror_count / 2`) before
`settle` may fire early. At or after the stored `vote_deadline` the same count decides
and anything else — a tie, a minority, silence — resolves as `Split`.

## Claim slot rules

One slot per `(escrow, milestone)`, holding `ClaimCommit { commit, committed_ledger }`.
`commit = sha256(secret ‖ utf8(dest_strkey))`, where the strkey is `Address::to_string()`,
so a `G...` account and a `C...` contract id both work.

| Ledger | `claim_commit` | `claim` |
| --- | --- | --- |
| before the value is held | `WrongState` | `WrongState` |
| from stored `Held.claim_deadline` on | `ClaimExpired` | `ClaimExpired` |
| slot empty | accepted | `NotCommitted` |
| `ledger < committed_ledger + 30` | `AlreadyCommitted` | accepted if the commitment matches |
| `ledger >= committed_ledger + 30` | accepted, overwrites the stale commitment | `WindowClosed`, and `reclaim_expired` opens |

Consequences worth stating plainly:

- The live and stale boundary is the same ledger on both sides, so a reveal is always
  inside its own commit's window and never a previous one.
- The slot is exclusive while live, so an observer holding a leaked secret cannot
  rebind it to another destination inside an open window.
- The slot lapses, so a junk commit buys at most one window; it cannot gag the link
  for good, and the true holder can take any window the griefer has not.
- An unrevealed commitment is never deleted, only overwritten, so the record always
  shows the last commitment that owned the link.
- `claim` and `reclaim_expired` are separated by the stored `Held.claim_deadline`
  (`release_ledger + claim_expiry`) and share the `Claimed` marker, so they never
  overlap and the value leaves once.
- A successful reveal cannot be redirected because `dest` is bound into the hash. A
  failed `claim`, however, reverts and publishes the `secret` argument. Once its
  commit slot is stale (30 ledgers after it), anyone who read the failed transaction
  can commit `sha256(secret ‖ utf8(their_dest))` and claim before the true holder.
  There is no contract-level fix in this version: the mitigations are client-side
  simulation of `claim` before broadcasting, the short 30-ledger stale window, and
  `reclaim_expired` returning unclaimed value to the client after `claim_deadline`.
  See the known limitation below.

## Storage and TTL

| Storage | Keys |
| --- | --- |
| Instance | `Config`, `Stats` |
| Persistent | `EscrowCounter`, `Escrow(id)`, `Dispute(id, index)`, `Jurors`, `Stake(Address)`, `Locked(Address)`, `Commit(id, index, juror)`, `Reveal(id, index, juror)`, `Held(id, index)` (carries `claim_deadline`), `Claimed(id, index)`, `ClaimCommit(id, index)` |

`DAY_LEDGERS = 17_280`. Every entry-point call extends instance storage by a 15-day
threshold and a 60-day extension. Persistent **writes** extend the entry to
`env.storage().max_ttl()`, so an escrow, a dispute, a stake or the `EscrowCounter` id
counter cannot archive away between a settlement and a later read or demo. The id
counter lives in persistent storage so instance-storage expiry cannot restart ids at 1
and overwrite surviving escrow entries. Persistent **reads** only extend the cheaper
60-day window, which keeps a read-heavy call affordable. Missing config or stats
entries return `NotInitialized` instead of panicking.

## Errors

Codes are part of the ABI; 1..23 stay frozen and new variants append.

| Code | Variant | Code | Variant |
| --- | --- | --- | --- |
| 1 | `NotAdmin` | 14 | `AlreadyCommitted` |
| 2 | `FeeTooHigh` | 15 | `NotCommitted` |
| 3 | `BadConfig` | 16 | `BadReveal` |
| 4 | `NotClient` | 17 | `NotAssigned` |
| 5 | `NotPayee` | 18 | `StakeLocked` |
| 6 | `EscrowNotFound` | 19 | `ClaimExpired` |
| 7 | `MilestoneIndex` | 20 | `AlreadyClaimed` |
| 8 | `WrongState` | 21 | `BadSecret` |
| 9 | `AlreadyFunded` | 22 | `NoJurors` |
| 10 | `NotFunded` | 23 | `JurorLimit` |
| 11 | `WindowClosed` | 24 | `NotInitialized` |
| 12 | `WindowOpen` | 25 | `Overflow` |
| 13 | `NotJuror` | | |

## Events

Fourteen events, emitted with the escrow id and milestone index as topics where they
apply:

`EscrowCreated` · `EscrowFunded` · `EscrowCancelled` · `MilestoneSubmitted` ·
`MilestoneApproved` · `MilestoneAutoApproved` · `MilestoneDisputed` ·
`MilestoneSettled` (verdict, both legs, juror fee, number slashed) ·
`ClaimCommitted` · `MilestoneClaimed` · `MilestoneReclaimed` · `JurorRegistered` ·
`JurorUnregistered` · `ConfigChanged` (the whole config, on the constructor and on
either setter).

## Security model

**What the contract holds.** The configured SAC asset, in its own account: unreleased
milestone value, held claim-link value, and juror stakes. The invariant the tests
assert, at nineteen points across address payees, a claim link, a dispute, a settle and
a cancel, is that the contract's asset balance equals unreleased milestone amounts plus
juror stakes.

**Who can move it.** Six paths, and nothing else touches the token: `fund` (client to
contract), `payout` (contract to payee, treasury and client), `claim` (contract to the
destination and the treasury), `reclaim_expired` (contract to client), `register_juror`
(juror to contract) and `unregister_juror` (contract to juror). Settlement slashing
transfers a stake to the treasury. In `approve`, `auto_approve` and `settle`, the
terminal escrow state, dispute verdict, claim deadline, juror locks/stakes/registry
and stats are persisted before any token transfer; the transition event follows
those writes and the transfer legs run last. The single `transfer` helper skips a
zero or negative amount rather than failing, because every caller derives its legs
from the formulas above and an assertion would change the wasm for an unreachable
branch.

**Admin powers and their caps.** `set_config` is bounded by the caps table above and
cannot reach an escrow's stored amounts, its panel, its state or any in-flight
deadline: every window is stored on chain when its clock starts, so a window change
applies only to future submissions, disputes and claim-link releases. `set_treasury`
redirects future fees and slashes. The admin cannot change the asset, pause the
contract, upgrade the code, or move escrowed funds; there is no such entry point in
the ABI. The configuration is not timelocked, so a fee or treasury change is immediate.

**Authorisation.** Single-actor calls `require_auth` that actor directly: client on
`fund`, `approve`, `cancel`, `reclaim_expired` and, for a claim-link escrow, `submit`;
payee on `submit`; juror on `commit_vote`, `reveal_vote`, `register_juror`,
`unregister_juror`. `dispute(caller, id, index, reason)` takes the caller explicitly
because either party may open it: it authenticates the caller, then accepts the escrow
client or an `Address` payee, answers `NotPayee` to any other signer, and accepts only
the client on a claim-link escrow (`NotClient` otherwise). A claim link grants the
right to receive and nothing else.

**Known limitations.**

- *Claim-slot griefing delay.* A griefer can take the slot for 30 ledgers at a time,
  indefinitely, at about one transaction per window. Funds never move to them and the
  client's `reclaim_expired` path is unaffected, but a payout can be delayed. No bond
  is required of the holder, because the link is meant for someone with no wallet or
  funds yet.
- *A failed claim publishes the secret.* A `claim` that reverts still publishes its
  `secret` argument; the hash only binds the destination of a successful reveal. Once
  the commit slot is stale (30 ledgers after that commit), anyone who read the failed
  transaction can commit `sha256(secret ‖ utf8(their_dest))` and claim before the true
  holder. This is a known limitation with no contract-level fix in this version; the
  mitigations are that clients simulate `claim` before broadcasting, the stale-slot
  exposure is 30 ledgers, and `reclaim_expired` returns unclaimed value to the client
  after `claim_deadline`.
- *A claim-link escrow can only be disputed by the client.* A `Claim` payee is a hash
  with no signer, so the holder can neither submit nor dispute. This is a property of a
  bearer link, not an oversight.
- *The jury draw is deterministic.* Selection is a hash over public inputs, which makes
  it verifiable after the fact and cheap on-chain, but predictable by anyone who knows
  the ledger. There is no VRF or commit-reveal over the draw itself.
- *Juror liveness is the real risk.* A panel nobody follows runs to the vote window and
  resolves as `Split`; a registry below `juror_count` at dispute time fails with
  `NoJurors`, and a registry emptied by slashing fails the same way.
- *Registry footprint at scale is untested.* `dispute` draws from the current ledger,
  so the panel that executes can differ from the panel a simulation saw. The client
  works around that by adding every registered juror's `Locked` key to the transaction
  footprint and retrying once with a fresh registry read if the network reports a
  footprint miss. That has been exercised on testnet with a four-juror registry; the
  cap is 64, and the transaction size at or near it has not been measured.
- *No upgrade path, no pause, no multi-admin, no timelock.* Shipping a fix means
  deploying a new contract and pointing clients at it.
- *Asset dependence.* The contract trusts the SAC issuer not to freeze the asset, and
  the escrow pays in whatever asset the constructor named.
- *Client scope.* Testnet only: no fee-bump path, no wallet-connector integration, no
  payment for a claim link's destination account (it needs a trustline before it can
  receive).
- *Not audited.* `REVIEW.md` records the review rounds over the tree and their
  dispositions. They are not a substitute for a third-party audit.

## Client library

`client/src/pacta.ts` exposes one class. Reads go through simulation and sign nothing:
`readConfig`, `getEscrow`, `getDispute`, `getJurors`, `getStats`, `escrowCount`,
`tokenBalance`. Writes are built, simulated, signed with a local `Keypair`, sent and
polled to confirmation: `create`, `fund`, `submit`, `approve`, `autoApprove`,
`dispute(caller, …)`, `commitVote`, `revealVote`, `settle`, `claimCommit`, `claim`,
`claimLink`, `reclaimExpired`, `registerJuror`, `unregisterJuror`, `setConfig`,
`setTreasury`.

`claimLink(signer, id, index, secret, dest)` does both claim steps in order — commit,
wait for the ledger after the commit's, reveal — and returns both transaction hashes.
`client/test/client.test.ts` asserts that order, that the secret is never published by
a failed commit, and that a 31-byte secret is refused before any call.

`client/src/scval.ts` decodes the contract types field by field, including the
positional `MilestoneState` cases, the `Payee` and `Resolution` unions and
`Option<Dispute>`. The client targets contract v4: `Submitted` decodes the third
positional field as `approvalDeadline`, `Dispute` decodes `vote_deadline` as
`voteDeadline`, and `CONTRACT_ERRORS` covers 1..25 with `NotInitialized = 24` and
`Overflow = 25`. The demo and dashboard surface the stored approval and vote
deadlines. `client/src/hash.ts` pins both commitment rules: `sha256(tag ‖ salt)` for
votes and `sha256(secret ‖ utf8(dest))` for claim links.
