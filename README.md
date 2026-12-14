# Pacta

Milestone escrow for contract work, settled in Stellar stablecoins.

A client locks stablecoins against milestones. The freelancer delivers each milestone as an evidence hash, the client approves, and the contract pays out net of a platform fee. If the client goes quiet, the milestone releases itself after a fixed number of ledgers, so silence never traps the worker. If either party disagrees, a stake-backed jury drawn from registered jurors votes commit-reveal and settles the milestone by majority: release, refund, or split.

It is for agencies and studios paying subcontractors across borders, marketplaces, DAOs and grant programs that want escrow with a real dispute layer instead of a support inbox, and freelancers who do not have a Stellar wallet yet.

## The problem

Cross-border contract work is usually paid through a platform that holds the money. Release waits on a person answering a ticket, so a client who simply stops replying can hold a payment for as long as they like, and the worker has no lever and no neutral forum. Escrow fixes that only if the release rule is on-chain and unconditional: the worker is paid on delivery or on a deadline, and a disagreement is settled by someone with something at stake, not by whoever runs the platform.

## Why this is different

**Silence is approval, on a ledger deadline.** Every submitted milestone can be released by anyone, including the freelancer, once `approval_window` ledgers have passed since submission. The hard part is that the deadline has to be exact and symmetric: `auto_approve` opens at `submitted_ledger + approval_window` and `dispute` closes at the same ledger, so a client cannot both miss the deadline and object after it, and no clock or oracle is involved. The trade-off is that the window is counted in ledgers, not wall time: 12 ledgers is about a minute at Stellar's five-second close, and a network with different timing would want a different number.

**A stake-backed jury with slashing, and no central arbiter.** Jurors post a stake to enter a registry capped at 64 addresses. A dispute draws a panel of `juror_count` from that registry, seeded by the ledger, the escrow and the milestone; the vote window opens when the dispute is opened, `commit_vote` is accepted until the stored vote deadline, and `reveal_vote` is accepted until the dispute settles; a strict majority of the whole panel settles the milestone early, and after the vote deadline the same count decides, with no majority resolving as a split. Nobody has to be trusted to count votes or to move money. The hard part is slashing fairly: a juror who never committed loses their stake to the treasury and leaves the registry, while a juror who committed and was overtaken by an early settlement keeps their stake and earns no fee, because they did their part before being cut off. The trade-off is that the draw is deterministic and verifiable rather than unbiasable: a party who can predict the ledger can predict the panel, and the registry is small and permissionless.

**Claim links: paying someone who has no wallet.** At funding time the payee can be a hash, `sha256(secret)`, instead of an address. The holder redeems it to any Stellar address in two transactions: a permissionless `claim_commit` of `sha256(secret ‖ utf8(dest))`, then `claim(secret, dest)` inside 30 ledgers. The hard part is that two obvious properties conflict. Binding the destination into the commitment stops a copied reveal from being redirected, and a permissionless commit slot is what lets anyone pay a link without holding funds first, but an open slot also lets an observer seize it with junk and hold the link shut. Anti-redirect and anti-gag cannot both hold at an unverifiable slot, and an append-only set of commits makes it worse, because the reveal publishes the secret and any watcher can then append their own destination and be paid. So the slot is exclusive and lapses: one commit owns it for 30 ledgers, and a commit 30 ledgers old is dead and gets overwritten. The accepted cost is that a griefer can delay a payout at roughly one transaction per 30 ledgers; no funds move to them, the contract still holds the value, the true holder can land their own commit in any free window, and the client can reclaim the unclaimed value after `claim_expiry`. A bond on the commit was rejected too, because the holder this exists for has no wallet or funds at link time.

All of this sits on the contract's own account: the escrowed asset is held by the contract until a rule releases it, and the admin can change configuration but has no entry point that moves escrowed value. The exact rules are in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## How to run

Prerequisites: Rust 1.92.0 with the `wasm32v1-none` target for the first command (pinned by [`rust-toolchain.toml`](rust-toolchain.toml), resolved by rustup automatically), and Node >= 22.12 for the other two. Nothing else has to be installed, and no Stellar CLI is needed to deploy. Everything is Stellar testnet.

**1. Contract tests, no network:**

```sh
cargo test
```

This compiles the Soroban contract in `contracts/pacta` and runs its 88 unit tests against the Soroban test host, and prints `test result: ok. 88 passed; 0 failed`. No RPC, no keys, no ledger.

**2. Deploy your own instance, then run the five-act demo** (deploy about 15 s; demo about five minutes, most of it waiting for real ledger closes):

```sh
cd client && npm ci && npm run deploy && npm run demo
```

`npm run deploy` creates your own contract instance and test stablecoin in about 15 seconds. It needs friendbot (no Rust toolchain): it funds four throwaway accounts (deployer/admin, treasury, issuer, distributor), issues a `PACTUSD` test stablecoin with its Stellar Asset Contract, uploads the committed `artifacts/pacta.wasm`, deploys the contract with its constructor, reads `get_config` back over RPC to prove every argument landed, and rewrites `deployments/testnet.json` with the new contract id, upload/deploy transactions and ledger. Every run deploys a fresh instance by default; `npm run deploy -- --reuse` keeps a matching recorded deployment instead (skipping when the wasm and asset match and the contract answers), and `--force` is accepted as an alias for the default fresh deploy.

`npm run demo` deploys nothing. It reads `deployments/testnet.json`, checks the contract's on-chain wasm hash against the committed artifact, and runs five acts against the contract — a jury registers or is reused, a client funds and approves, the freelancer opens a dispute, the client goes silent and is paid anyway, and a claim link pays a brand-new account — printing every contract transaction hash with an explorer link and ending with `PASS demo: five acts, 4 escrows, 9.75 PACTUSD of fees` on a fresh instance. It creates fresh escrows every run and reuses already-registered jurors when the contract already has enough, saying so in the output, so it works on a previously used instance too. The captured run in [`docs/DEMO.md`](docs/DEMO.md) took 4m 44.4s and sent 29 Soroban transactions, 14 classic payments and 10 friendbot calls.

Network used: friendbot for account funding, Horizon testnet for classic payments and balances, Soroban RPC `soroban-testnet.stellar.org` for simulation, submission and reads. Throwaway keys are generated locally, written mode 600 outside the repository (the path is `KEYS_DIR` in `client/src/config.ts`; `PACTA_KEYS_DIR` moves it), and never committed.

**3. The dashboard**, a read-only local page over the deployed contract:

```sh
cd client && npm run dashboard                          # http://127.0.0.1:4173
cd client && npm run dashboard -- --port 4174 --exit-after 30
```

Flags: `--port` (default 4173), `--exit-after <seconds>` to close itself, `--host` (default 127.0.0.1). It reads config, totals, the latest 50 escrows and the jury registry live over RPC and refreshes every four seconds; there is no wallet connection and no write endpoint.

![The Pacta dashboard reading live state from the deployed testnet contract](docs/dashboard.png)

The local dashboard reading live testnet state: configuration, totals, the four escrows on the committed contract at the time of capture, and the four registered jurors.

## Deployed on Stellar testnet

The committed `deployments/testnet.json` is our verified run: the contract, its wasm and the deployment record below. Running `npm run deploy` creates the reader's own instance and rewrites that pointer.

| | |
| --- | --- |
| Contract | [`CDVWLJJK35V5ISIFYYKTPJZXKOC6HIW2CW5GN43UB5XNFDQ2M3TEWUYR`](https://stellar.expert/explorer/testnet/contract/CDVWLJJK35V5ISIFYYKTPJZXKOC6HIW2CW5GN43UB5XNFDQ2M3TEWUYR) |
| Wasm sha256 | `1b07f9921b8651b381027b1903e19441bd6b352c33200af80abd1ca143f675c3` (`artifacts/pacta.wasm`, 37,265 bytes) |
| Upload tx | [`1f3cdacdceb0df675bd0be4497af5ba54a8febe401f2de747a83ede34cabc9ba`](https://stellar.expert/explorer/testnet/tx/1f3cdacdceb0df675bd0be4497af5ba54a8febe401f2de747a83ede34cabc9ba) |
| Deploy tx (runs the constructor) | [`2bc8625cfa20c1e5a51aaf266fa19a2ce55913d2341658163c65f2359117e75f`](https://stellar.expert/explorer/testnet/tx/2bc8625cfa20c1e5a51aaf266fa19a2ce55913d2341658163c65f2359117e75f) at ledger 6,247,328 |
| Asset | `PACTUSD`, 7 decimals, SAC `CBI4IHZ2FGVQZJHI7ONIP64FYTBSV5YQEFKP32SKVUJN5ZU2I4FPYP2N` |
| Constructor | fee 250 bps · juror stake 50 PACTUSD · panel 3 · approval 12 ledgers · vote 24 ledgers · claim expiry 17,280 ledgers |

The upload transaction returns the wasm hash above, so the module the contract runs is the one in `artifacts/pacta.wasm`.

Four transactions from the five-act run, each linked on stellar.expert:

| What it proves | Transaction |
| --- | --- |
| The worker, not the platform, can escalate: the payee opens a dispute on a 100 PACTUSD milestone | [dispute, caller is the payee](https://stellar.expert/explorer/testnet/tx/765a0187263a64009384ee4571acea00befa3ccc403d559a1d44ff631542d797) at ledger 6,247,350 |
| Silence pays: 12 ledgers after submission the freelancer calls `auto_approve` and receives 87.75 of 90.00 | [auto_approve by the freelancer](https://stellar.expert/explorer/testnet/tx/8813114536b9d91f38268b982284d5e183d73c292de0facfe870049ec73fa48c) at ledger 6,247,376 |
| A claim link commits before it reveals: the permissionless commit publishes neither the secret nor the destination | [claim_commit](https://stellar.expert/explorer/testnet/tx/731fd81a8c2715f104172991f404b46d243d1999a686a5f05c784e147cf0184b) at ledger 6,247,386 |
| The holder reveals (secret, dest) inside the 30-ledger window and a brand-new account receives 78.00 of 80.00 | [claim](https://stellar.expert/explorer/testnet/tx/8eba3f024cfb6978fac2fbc39ba1a4a402e7053011d1df7c2ca40a78a5384e1e) at ledger 6,247,388 |

The full transcript with every hash of that run is in [`docs/DEMO.md`](docs/DEMO.md).

The stablecoin is self-issued because no testnet faucet hands out Circle USDC. The deploy script always issues its own PACTUSD; the contract itself escrows whatever SAC address the constructor is given, so a different deployment could use a real test stablecoin, given funded accounts holding a trustline on it.

## Architecture

```mermaid
flowchart LR
  client["Client<br/>creates, funds, approves, disputes"]
  payee["Payee<br/>an Address, submits evidence"]
  link["Claim link holder<br/>no wallet at funding time"]

  subgraph contract["Pacta contract"]
    escrow["Escrow + milestones<br/>state machine"]
    jury["Jury<br/>panel of registered jurors"]
    money["Fee accounting<br/>platform fee, juror fee"]
  end

  sac[("PACTUSD SAC<br/>the escrowed asset")]
  treasury["Treasury"]

  client -->|"fund: total locked"| escrow
  payee -->|"submit: evidence hash"| escrow
  client -->|"approve, or dispute inside the window"| escrow
  payee -->|"dispute inside the window"| escrow
  escrow -->|"silence: auto_approve after 12 ledgers"| money
  escrow -->|"dispute: draw a panel"| jury
  jury -->|"commit, reveal, settle"| escrow
  link -->|"claim_commit, then claim"| escrow
  escrow -->|"release, refund, split"| money
  money -->|"fee on released value"| treasury
  escrow -->|"token transfers"| sac
  sac -->|"payout"| payee
  sac -->|"refund or split"| client
  sac -->|"juror fee, slashed stakes, platform fee"| treasury
  sac -->|"claimed link"| link
```

Escrow state machine, as `contracts/pacta/src` implements it:

```mermaid
stateDiagram-v2
  [*] --> Created: create_escrow(client, payee, amounts)
  Created --> Funded: fund
  Created --> Cancelled: cancel
  Funded --> Cancelled: cancel, while every milestone is still Pending
  Funded --> Completed: every milestone Approved or Settled
  state Funded {
    [*] --> Pending
    Pending --> Submitted: submit(evidence) by the payee
    Submitted --> Approved: approve by the client
    Submitted --> Approved: auto_approve after the approval window
    Submitted --> Disputed: dispute by the client or an Address payee, before the window closes
    Disputed --> Settled: settle by majority, early or after the vote window
  }
  note right of Approved
    A claim-link milestone pays out at claim, not at approve.
    The state still reads Approved; a Claimed marker makes it once-only.
  end note
```

Module map:

| Path | What is there |
| --- | --- |
| `contracts/pacta/src/lib.rs` | Entry points, config validation, storage helpers, the single `transfer` helper |
| `contracts/pacta/src/escrow.rs` | Escrow lifecycle, claim slot, `claim`, `reclaim_expired` |
| `contracts/pacta/src/jury.rs` | Registry, panel draw, commit and reveal, settlement, slashing |
| `contracts/pacta/src/money.rs` | The fee and verdict formulas, floor division only |
| `contracts/pacta/src/types.rs` | ABI types, storage keys, caps and TTL constants |
| `contracts/pacta/src/errors.rs` | Error codes 1..25, part of the ABI |
| `contracts/pacta/src/events.rs` | Fourteen contract events |
| `contracts/pacta/src/test.rs` | 88 unit tests, including the balance invariant |
| `client/src/pacta.ts` | `PactaClient`: read state over simulation, build, simulate, sign, send, poll |
| `client/src/scval.ts`, `hash.ts`, `money.ts`, `errors.ts` | Encoding and decoding, both commitment rules, fee math, error mapping |
| `client/src/deployer.ts`, `deployment.ts`, `keys.ts`, `asset.ts`, `actors.ts`, `tx.ts` | Deployment record, throwaway keys, stablecoin, transaction plumbing |
| `client/scripts/deploy.ts`, `demo.ts`, `dashboard.ts` | The three commands above |

`docs/ARCHITECTURE.md` has the detail: every state and transition, the money rules as exact formulas with a worked example, the draw algorithm, the claim slot timeline, storage and TTL policy, the event list, and the security model with the admin's powers and every known limitation.

## Status

Working and tested on testnet:

- The contract, its 88 unit tests, and the balance invariant that the contract's asset balance equals unreleased milestone value plus juror stakes.
- The deploy script, the five-act demo, and the dashboard, all run against the deployed contract; the transcript in `docs/DEMO.md` is a real run.
- The client library, its 101 unit tests, and the gated testnet integration test.
- The claim slot rules, including regressions for a stale junk commit that must not gag a link and a live commit that must not be overwritten.

Not built:

- No hosted product UI. The dashboard is a read-only local page with no wallet connection and no write path.
- No anchor or fiat on and off-ramps, and no payroll or invoicing layer.
- No third-party audit. `docs/REVIEW.md` records the review rounds over the tree and their dispositions; that is not an audit.
- No upgrade path, no pause, no timelocked or multi-party admin, and the asset is fixed at deploy time.
- No juror client or notification service, and no fee-bump path in the client.
- Jury selection is deterministic from public inputs, which makes it verifiable but not unbiasable.
- The platform fee is set by the admin within a 5% cap, not voted on by anyone.

A reader should not assume mainnet readiness, an audit, USDC in the demo (it is a self-issued test token), or any users, volume or traction beyond the testnet transactions linked here. The extra-footprint retry in `dispute` has only been exercised on testnet against a four-juror registry, never near the 64-juror cap.

## Testing

| Suite | Command | Result |
| --- | --- | --- |
| Client typecheck | `cd client && npm run build` | clean, `tsc` to `dist/` |
| Contract unit tests | `cargo test` | 88 passed, 0 failed, no network |
| Client unit tests | `cd client && npm test` | 102 tests, 101 passed, 1 skipped (the gated test), 0 failed |
| Testnet integration | `cd client && PACTA_NETWORK=testnet npm test` | runs the gated test: create, fund, submit, approve, then a claim-link commit and reveal to a fresh account, against the deployed contract; 102 tests, 102 passed, 0 failed |

The integration test is opt-in because it creates accounts, funds them from the issuer and spends testnet value. It needs `deployments/testnet.json` and the key file the deploy script writes.

## License

MIT, 2026 ralphcoins. See [LICENSE](LICENSE).

Built on [soroban-sdk](https://crates.io/crates/soroban-sdk) 30.0.0 and [@stellar/stellar-sdk](https://www.npmjs.com/package/@stellar/stellar-sdk) 17.x.
