# AGENTS.md

Pacta is a Cargo workspace with one Soroban contract in `contracts/pacta` and a TypeScript client, deploy script, demo and dashboard in `client/`. The product spec is `docs/SPEC.md` and the implementation notes are `docs/ARCHITECTURE.md`; implement against them rather than from memory. `README.md` is judge-facing and already carries the commands, the deployment record and the status, so keep it out of here.

## Build and test

```sh
source "$HOME/.cargo/env"
cargo test                                   # 88 contract unit tests, no network
cd contracts/pacta && stellar contract build  # wasm -> target/wasm32v1-none/release/pacta.wasm
```

`stellar contract build` must run with `$HOME/.local/bin` on `PATH` (the prebuilt binary lives there). It targets `wasm32v1-none`; do not add `wasm32-unknown-unknown`. The toolchain is pinned in `rust-toolchain.toml` at 1.92.0 with that target. Do not downgrade: stellar-cli 30.0.1 refuses Rust 1.91.0 and soroban-sdk 30.0.0 needs at least 1.91.0. A rustup override is not needed; rustup resolves the pinned toolchain on `cd`.

## Client

```sh
cd client && npm ci
npm run build      # tsc -> dist/
npm test           # node:test unit tests, no network
npm run deploy     # fresh instance of artifacts/pacta.wasm, write deployments/testnet.json (--reuse keeps a matching record; --force is an alias for the default)
npm run demo       # five-act testnet run, verifies on-chain wasm, reuses registered jurors, prints every tx hash
npm run dashboard  # http://127.0.0.1:4173, --port, --host and --exit-after flags
```

Node >= 22.12, no bundler, and no runtime dependency beyond `@stellar/stellar-sdk`. The deploy script reads the committed `artifacts/pacta.wasm`, so neither deploy nor demo needs a Rust toolchain; when the artifact is missing but `target/wasm32v1-none/release/pacta.wasm` exists it copies that instead. After changing contract code, rebuild the wasm, copy it to `artifacts/pacta.wasm`, run `npm run deploy` (fresh instance by default), then re-run the demo, so the committed artifact and `deployments/testnet.json` describe the same code. `npm run demo` reuses enough already-registered jurors on a used instance and creates fresh escrows; it fails if the record or keys are missing or the on-chain wasm is not the artifact's hash.

The committed testnet deployment is contract `CDVWLJJK35V5ISIFYYKTPJZXKOC6HIW2CW5GN43UB5XNFDQ2M3TEWUYR` (wasm sha256 `1b07f9921b8651b381027b1903e19441bd6b352c33200af80abd1ca143f675c3`, 37,265 bytes), recorded with its upload and deploy transactions in `deployments/testnet.json` and the README. A fresh clone's `npm run deploy` deploys a new instance and rewrites that record; `--reuse` keeps this one when it answers.

## Invariants to keep

- Money math, error variants and juror selection follow `docs/SPEC.md` exactly; a mismatch there is a bug, not a design choice.
- `dispute(caller, id, index, reason)` takes the caller first. `PactaClient.dispute` signs with the client's or an `Address` payee's `Keypair`; a `Claim` payee cannot dispute.
- A claim link is two transactions: `claimCommit(sha256(secret ‖ utf8(dest)))`, then `claim(secret, dest)` inside 30 ledgers. `PactaClient.claimLink` does both and returns both hashes. A live commit cannot be overwritten and a 30-ledger-old one can; keep that rule if you touch the client or the slot.
- `dispute` draws its jury from the current ledger, so the panel that executes can differ from the panel the simulation saw. `PactaClient.dispute` adds every registered juror's `Locked` key to the transaction footprint before signing, and retries once on a footprint miss. Keep that.
- Error codes 1..25 map in `client/src/errors.ts` (`JurorLimit = 23`, `NotInitialized = 24`, `Overflow = 25`).
- Contract v4 ABI shapes: `MilestoneState::Submitted` is positional with three fields `(evidence, submitted_ledger, approval_deadline)` and `Dispute` carries `vote_deadline`. Decode both in `client/src/scval.ts` and keep the TypeScript types and test fixtures in step.

## House rules

- Testnet only. Throwaway keys live outside the repo in `~/.pacta/keys/testnet.json` (mode 600); the demo spends a self-issued `PACTUSD` test stablecoin, because no testnet faucet hands out Circle USDC. Never commit a secret.
- One heavy job at a time on this device: a full Rust build takes several minutes and most of the RAM.
- Release profile flags live in the workspace `Cargo.toml` (a member crate's profile is ignored), so do not duplicate them.
- The dashboard is read-only by design. Do not add a write endpoint or a wallet connection to it.
