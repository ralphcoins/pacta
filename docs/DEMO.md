# Pacta demo transcript

Captured from a real `npm run demo` on Stellar testnet on 14 December 2026 (UTC), against contract `CDVWLJJK35V5ISIFYYKTPJZXKOC6HIW2CW5GN43UB5XNFDQ2M3TEWUYR` (wasm sha256 `1b07f9921b8651b381027b1903e19441bd6b352c33200af80abd1ca143f675c3`, 37,265 bytes). Nothing below is edited: the only removed lines are npm's own build banner and the shell exit-status line. The run took 4m 44.4s, most of it waiting for real ledger closes.

```text
Pacta · milestone escrow on Stellar testnet
contract   CDVWLJJK35V5ISIFYYKTPJZXKOC6HIW2CW5GN43UB5XNFDQ2M3TEWUYR
asset      PACTUSD · SAC CBI4IHZ2FGVQZJHI7ONIP64FYTBSV5YQEFKP32SKVUJN5ZU2I4FPYP2N
wasm       sha256 1b07f9921b8651b381027b1903e19441bd6b352c33200af80abd1ca143f675c3 (37265 bytes)
this run deploys nothing; it signs contract calls and classic payments only
config     fee 2.5% · jury 3 · approval 12 ledgers · vote 24 ledgers · claim expiry 17280 ledgers
treasury   GBAUBNFDRVEBZFDIB2YGOW3NWEONQVJW4AXSAP5ATOJK2ZU7N6UVI3PZ

────────────────────────────────────────────────────────────────────────────────────────────────
ACT A · a jury of four registers, each staking 50 PACTUSD
────────────────────────────────────────────────────────────────────────────────────────────────
  Anyone can become a juror by posting a stake. A dispute later draws a panel of
  3 from this registry, seeded by the ledger, escrow and milestone.
[14:58:49] paid 60.00, 60.00, 60.00, 60.00 PACTUSD to 4 account(s) in one transaction
  tx register_juror GDJF…U4ST       https://stellar.expert/explorer/testnet/tx/e60487342eb5287ef889136f53ccb35bc9e362dac1768191057e2f1e5565d8eb
  tx register_juror GCAD…PF5P       https://stellar.expert/explorer/testnet/tx/de3ac00cf20919b9f0916a625d382252fba318dd9e1e16910d07c7bb601603f7
  tx register_juror GBSX…DSFY       https://stellar.expert/explorer/testnet/tx/4c9b144f8d0cb1d545d578c2d21d3003d6fe72d65ba35127e05ff2d6019344ae
  tx register_juror GCWJ…QAUQ       https://stellar.expert/explorer/testnet/tx/25bf0c03a9207388228b84e6933910ffdd4b716fbddb07a36007eb03caf4f206
juror          address  stake  balance
-------  -------------  -----  -------
juror 1  GDJFEC…LHU4ST  50.00    10.00
juror 2  GCAD74…ZFPF5P  50.00    10.00
juror 3  GBSXKA…2LDSFY  50.00    10.00
juror 4  GCWJR6…EOQAUQ  50.00    10.00
[14:59:10] PASS act A: 4 jurors registered, 200.00 PACTUSD held against their stakes

────────────────────────────────────────────────────────────────────────────────────────────────
ACT B · client funds two milestones, the freelancer submits, the client approves
────────────────────────────────────────────────────────────────────────────────────────────────
  The client locks 300 PACTUSD against two milestones (120 + 180). The freelancer
  delivers milestone 0 with an evidence hash; the client approves and the contract
  pays out net of the 2.5% platform fee, which goes to the treasury.
[14:59:23] paid 400.00 PACTUSD to 1 account(s) in one transaction
  tx create_escrow #1               https://stellar.expert/explorer/testnet/tx/a6bfd0114306e558806f520ee824d686c6a3889c1ec79bcaf49cd0cf4b5d0bd9
  tx fund                           https://stellar.expert/explorer/testnet/tx/49b95464cd52a2a01aeb7b6177e876dab9141017bc56ce582a3d5dd419388d87
  tx submit milestone 0             https://stellar.expert/explorer/testnet/tx/21ef1efef6ae615c14a7c0636aaed045961fae63727e3d26af9994e5096cc89c
  tx approve milestone 0            https://stellar.expert/explorer/testnet/tx/c442a8d37a9077a3ccb2bfc23372e5e2b554343115ed2dc698805afb36ffc2a1
  milestone 0 state: Approved · 120.00 released, 3.00 fee to the treasury
  payee balance 0.00 → 117.00 · treasury 56.625 → 59.625
[14:59:43] PASS act B: the freelancer received 117.00 PACTUSD, the treasury 3.00

────────────────────────────────────────────────────────────────────────────────────────────────
ACT C · the freelancer disputes: three jurors commit, reveal Release, settle early
────────────────────────────────────────────────────────────────────────────────────────────────
  The same client opens a 100 PACTUSD escrow and the freelancer submits. The client
  goes quiet, so the FREELANCER — an Address payee — opens the dispute itself: the
  worker-side escalation path. The contract draws three jurors, each commits
  sha256(tag||salt), then reveals. Two matching reveals are a majority, so settle
  fires before the vote window closes.
  tx create_escrow #2               https://stellar.expert/explorer/testnet/tx/7661783d5346ff7283882cd30b5259c6fc50a529c050ab77ee9ac8b4466519df
  tx fund                           https://stellar.expert/explorer/testnet/tx/da3b17ae7a8821ac4f95cdd78fa36b4816664cbc53befbc4ef900d339a67e3cd
  tx submit milestone 0             https://stellar.expert/explorer/testnet/tx/7b912ef9ca82a0d9197245413a6f11aad564d252224f5a99bcea5a46c3ca7dce
  disputing caller GCS6J6…6J6ZWK (the payee), client GBT5XQ…Y27YQW signed nothing after funding
  tx dispute milestone 0 (by the payee) https://stellar.expert/explorer/testnet/tx/765a0187263a64009384ee4571acea00befa3ccc403d559a1d44ff631542d797
  panel: GCAD74…ZFPF5P, GCWJR6…EOQAUQ, GDJFEC…LHU4ST
  dispute opened at ledger 6247350; stored vote deadline 6247374
  tx commit_vote GCAD74…ZFPF5P      https://stellar.expert/explorer/testnet/tx/d5d7e5365f9d0350b07478f27856f61dc54a87d2a39afaebf0c31ddc2bf83569
  tx commit_vote GCWJR6…EOQAUQ      https://stellar.expert/explorer/testnet/tx/b7eaf13aa706960fec05e2f988a3da09fc408b4e10f0f43f074c7b330f9d0c22
  tx commit_vote GDJFEC…LHU4ST      https://stellar.expert/explorer/testnet/tx/bc4067ee798f678d571fd854006722c9a765e8bb28b250bf088455fe9fd39ebf
[15:00:18] vote window open: ledger 6247353 reached (target 6247351)
  tx reveal_vote Release GCAD74…ZFPF5P https://stellar.expert/explorer/testnet/tx/8879bdeac840ba8856a3f79912039c2e8eef469807c67882d7d5c40d04e8364e
  tx reveal_vote Release GCWJR6…EOQAUQ https://stellar.expert/explorer/testnet/tx/92c291c887aa55b7ac9ce434275ccb6cac6ace1938e266606364ebaaef6b08e4
  tx reveal_vote Release GDJFEC…LHU4ST https://stellar.expert/explorer/testnet/tx/fe7c89e7f80fe838793063b541b96852477e3d25c2daac5904d66375fc449860
  tx settle                         https://stellar.expert/explorer/testnet/tx/8bb647963b05200767d9ff96cd657236029b080e408ca95d5be361df99494de6
  verdict: Release · milestone state: Settled
  juror fee pool 2.00 PACTUSD, split 0.6666668 / 0.6666666 / 0.6666666
  each revealer received 0.6666668 / 0.6666666 / 0.6666666
  settled at ledger 6247357; the stored vote deadline was 6247374
[15:00:40] PASS act C: Release verdict settled early at ledger 6247357, 2.00 split between 3 revealers

────────────────────────────────────────────────────────────────────────────────────────────────
ACT D · silence is approval: the client never acts and the freelancer is paid
────────────────────────────────────────────────────────────────────────────────────────────────
  A client funds 150 PACTUSD in two milestones and then goes quiet. 12 ledgers
  (~1 minute) after the freelancer submits, anyone may call auto_approve. The demo
  waits out real ledger closes and the freelancer releases the milestone itself.
[15:00:53] paid 300.00 PACTUSD to 1 account(s) in one transaction
  tx create_escrow #3               https://stellar.expert/explorer/testnet/tx/45efaba6a0b331e582c7780a9efc1f3c754fa5e69afe857d13456b0fdab19e4c
  tx fund                           https://stellar.expert/explorer/testnet/tx/7d28da5f42d5ae46c8d0e90bf13235c900ca392ba9a54bb9cb4c8b324252e43a
  tx submit milestone 0             https://stellar.expert/explorer/testnet/tx/1b70ba99c5e3c40bcd6d431bcc79ffbcbd112179c4e12fad20d9832f2440db3e
  submitted at ledger 6247363; stored approval deadline 6247375, auto-approval opens there
[15:01:08] approval window: ledger 6247363, waiting for 6247375 (~60s)
[15:01:17] approval window: ledger 6247364, waiting for 6247375 (~55s)
[15:01:22] approval window: ledger 6247365, waiting for 6247375 (~50s)
[15:01:26] approval window: ledger 6247366, waiting for 6247375 (~45s)
[15:01:30] approval window: ledger 6247367, waiting for 6247375 (~40s)
[15:01:35] approval window: ledger 6247368, waiting for 6247375 (~35s)
[15:01:39] approval window: ledger 6247369, waiting for 6247375 (~30s)
[15:01:43] approval window: ledger 6247370, waiting for 6247375 (~25s)
[15:01:52] approval window: ledger 6247371, waiting for 6247375 (~20s)
[15:01:56] approval window: ledger 6247372, waiting for 6247375 (~15s)
[15:02:01] approval window: ledger 6247373, waiting for 6247375 (~10s)
[15:02:05] approval window: ledger 6247374, waiting for 6247375 (~5s)
[15:02:09] approval window: ledger 6247375 reached (target 6247375)
  tx auto_approve (by the freelancer) https://stellar.expert/explorer/testnet/tx/8813114536b9d91f38268b982284d5e183d73c292de0facfe870049ec73fa48c
  client D signed nothing after funding; milestone 0 is now Approved
  freelancer 0.00 → 87.75 · treasury +2.25
[15:02:14] PASS act D: auto_approve paid the freelancer 87.75 PACTUSD without the client acting

────────────────────────────────────────────────────────────────────────────────────────────────
ACT E · a claim link pays a brand-new account in two transactions
────────────────────────────────────────────────────────────────────────────────────────────────
  The client funds an escrow whose payee is Claim(sha256(secret)): the contract holds
  the value. The holder first commits sha256(secret || utf8(dest)), which reveals
  neither the secret nor the address, then reveals (secret, dest) one ledger later.
  The destination is inside the commitment, so a copied reveal cannot be redirected.
[15:02:28] paid 200.00 PACTUSD to 1 account(s) in one transaction
  secret 8e14c64f0c162f3618bc79701eb2082ee9e07860b172493025513d47efcda2c0
  claim hash sha256(secret) 6ce054c5f9e56ba8356f53dfadcbafb48ce44e6b99f7e03ad229fc2404877f06
  tx create_escrow #4               https://stellar.expert/explorer/testnet/tx/5dbab9d3164b6d545a42b3148f35dbf853efe2448aee452083421ce5299d8ece
  tx fund                           https://stellar.expert/explorer/testnet/tx/786d74c8ba3830cbee35c8de0bba2433188757c7fbc62ff9c9e60f82ef792dd5
  tx submit milestone 0             https://stellar.expert/explorer/testnet/tx/d3fd7a2d0b4ca7d5778ef3d6d1ce648e52dfbf3ec775a0fba498070d6f90dde7
  tx approve milestone 0 (the contract holds it) https://stellar.expert/explorer/testnet/tx/b52f1ccefd0efa5d0272e8ead2c81dfadd395e45a80bfe547d3fb06e0045ee46
  contract balance 440.00 → 520.00 on funding, unchanged at 520.00 on approval: the 80.00 is held, not paid
  claim commit sha256(secret || utf8(dest)) ab62d2cfe58824003d3a4326d1baa2a81151358dda3a921e8c7a2ee5dc1a7bab
  claimant GDWA4R…DKTBHW balance before the link 0.00
  tx claim_commit (permissionless)  https://stellar.expert/explorer/testnet/tx/731fd81a8c2715f104172991f404b46d243d1999a686a5f05c784e147cf0184b
  tx claim (reveal secret + dest)   https://stellar.expert/explorer/testnet/tx/8eba3f024cfb6978fac2fbc39ba1a4a402e7053011d1df7c2ca40a78a5384e1e
  commit landed in ledger 6247386, reveal in ledger 6247388 (window closes at 6247416)
  claimant GDWA4R…DKTBHW balance 0.00 → 78.00
  contract balance after the claim 440.00 (the held 80.00 has left)
  second claim refused by the contract: AlreadyClaimed (#20)
[15:03:14] PASS act E: a new account claimed 78.00 PACTUSD through the two-transaction link; the link is single-use

────────────────────────────────────────────────────────────────────────────────────────────────
SUMMARY
────────────────────────────────────────────────────────────────────────────────────────────────
account                               PACTUSD
---------------------------------  ----------
client B (agency)                      100.00
payee B (freelancer)                   117.00
juror (GCAD…PF5P, revealer)        10.6666668
client D (silent)                      150.00
payee D (freelancer)                    87.75
payee E (brand-new claim account)       78.00
client E (claim link)                  120.00
treasury balance                       66.375

metric                                                                                                      value
---------------------------------------------  ------------------------------------------------------------------
contract                                                 CDVWLJJK35V5ISIFYYKTPJZXKOC6HIW2CW5GN43UB5XNFDQ2M3TEWUYR
asset                                          PACTUSD · CBI4IHZ2FGVQZJHI7ONIP64FYTBSV5YQEFKP32SKVUJN5ZU2I4FPYP2N
fees collected                                                                                       9.75 PACTUSD
escrows created                                                                                                 4
stats (escrows / volume / disputed / settled)                                                  4 / 630.00 / 1 / 1
transactions                                                          29 soroban · 14 classic · 10 friendbot = 53
total wall time                                                                                          4m 44.4s

All five acts passed. 29 contract transactions are linked above; the 14 classic funding transactions and 10 friendbot calls are counted in the table.
[15:03:14] PASS demo: five acts, 4 escrows, 9.75 PACTUSD of fees
```
