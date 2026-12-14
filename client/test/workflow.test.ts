import assert from "node:assert/strict";
import { test } from "node:test";

import { friendbotCalls, planDemoJurors, panelHasMajority } from "../src/demo.js";
import {
  assertWasmHashMatches,
  canReuseExisting,
  deployMode,
} from "../src/deployer.js";

const WASM = "1b07f9921b8651b381027b1903e19441bd6b352c33200af80abd1ca143f675c3";
const SAC = "CBI4IHZ2FGVQZJHI7ONIP64FYTBSV5YQEFKP32SKVUJN5ZU2I4FPYP2N";
const CONTRACT = "CDVWLJJK35V5ISIFYYKTPJZXKOC6HIW2CW5GN43UB5XNFDQ2M3TEWUYR";
const existing = { wasmHash: WASM, asset: { sac: SAC } };

test("deploy creates a new contract instance by default", () => {
  assert.equal(deployMode([]), "fresh");
  assert.equal(deployMode(["--force"]), "fresh");
  assert.equal(deployMode(["--reuse", "--force"]), "fresh");
  assert.equal(
    canReuseExisting({ mode: deployMode([]), existing, wasmHash: WASM, sac: SAC }),
    false,
    "a committed deployment record must not suppress the default fresh deploy",
  );
});

test("--reuse keeps a matching recorded deployment only", () => {
  assert.equal(deployMode(["--reuse"]), "reuse");
  assert.equal(
    canReuseExisting({ mode: deployMode(["--reuse"]), existing, wasmHash: WASM, sac: SAC }),
    true,
  );
  assert.equal(
    canReuseExisting({
      mode: "reuse",
      existing: { wasmHash: "00".repeat(32), asset: { sac: SAC } },
      wasmHash: WASM,
      sac: SAC,
    }),
    false,
  );
  assert.equal(
    canReuseExisting({ mode: "reuse", existing: null, wasmHash: WASM, sac: SAC }),
    false,
  );
});

test("demo refuses a contract whose on-chain wasm is not the artifact", () => {
  assert.doesNotThrow(() => assertWasmHashMatches(WASM, WASM, CONTRACT));
  assert.throws(
    () => assertWasmHashMatches(WASM, "ff".repeat(32), CONTRACT),
    /runs wasm sha256 ff.*not the artifact sha256/,
  );
});

test("demo reuses enough registered jurors instead of registering more", () => {
  const demoJurors = ["demo-1", "demo-2", "demo-3", "demo-4"];
  const fresh = planDemoJurors({ registered: [], demoJurors });
  assert.deepEqual(fresh.reuseRegistered, []);
  assert.deepEqual(fresh.toRegister, demoJurors);

  const ours = planDemoJurors({ registered: demoJurors, demoJurors });
  assert.deepEqual(ours.reuseRegistered, demoJurors);
  assert.deepEqual(ours.toRegister, []);

  const foreign = ["other-1", "other-2", "other-3", "other-4"];
  const reused = planDemoJurors({ registered: foreign, demoJurors });
  assert.deepEqual(reused.reuseRegistered, foreign);
  assert.deepEqual(reused.toRegister, []);
});

test("demo tops a short registry up with demo-owned jurors", () => {
  const demoJurors = ["demo-1", "demo-2", "demo-3", "demo-4"];
  const partial = planDemoJurors({ registered: ["demo-1", "other-1"], demoJurors });
  assert.deepEqual(partial.reuseRegistered, ["demo-1", "other-1"]);
  assert.deepEqual(partial.toRegister, ["demo-2", "demo-3"]);
});

test("only a strict panel majority can settle early", () => {
  assert.equal(panelHasMajority(2, 3), true);
  assert.equal(panelHasMajority(1, 3), false);
  assert.equal(panelHasMajority(0, 3), false);
  assert.equal(panelHasMajority(3, 5), true);
  assert.equal(panelHasMajority(2, 5), false);
});

test("friendbot count includes only actors that received a friendbot transaction", () => {
  assert.equal(
    friendbotCalls([
      { friendbotTx: "abc" },
      { friendbotTx: null },
      { friendbotTx: "def" },
    ]),
    2,
  );
  assert.equal(friendbotCalls([]), 0);
});
