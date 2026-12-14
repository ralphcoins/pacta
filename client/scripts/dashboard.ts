import { createServer } from "node:http";

import { loadDeployment } from "../src/deployment.js";
import { formatUnits } from "../src/money.js";
import { explorerAccount, explorerContract, TESTNET } from "../src/network.js";
import { PactaClient } from "../src/pacta.js";
import type { Escrow, MilestoneState } from "../src/types.js";
import { mapLimit, shortAddress } from "../src/util.js";

/**
 * A zero-dependency status page for the deployed contract: one HTML page, one JSON
 * endpoint, everything read live over Soroban RPC. `--exit-after <seconds>` makes it
 * close itself, so it can run in the foreground of a single shell command.
 */

interface Flags {
  port: number;
  exitAfter: number;
  host: string;
}

function parseFlags(argv: string[]): Flags {
  const flags: Flags = { port: 4173, exitAfter: 0, host: "127.0.0.1" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--port" && next) {
      flags.port = Number(next);
      i += 1;
    } else if (arg === "--exit-after" && next) {
      flags.exitAfter = Number(next);
      i += 1;
    } else if (arg === "--host" && next) {
      flags.host = next;
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      console.log("usage: dashboard [--port 4173] [--exit-after seconds] [--host 127.0.0.1]");
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!Number.isInteger(flags.port) || flags.port <= 0 || flags.port > 65535) {
    throw new Error(`invalid --port: ${flags.port}`);
  }
  if (!Number.isFinite(flags.exitAfter) || flags.exitAfter < 0) {
    throw new Error(`invalid --exit-after: ${flags.exitAfter}`);
  }
  return flags;
}

function milestoneLabel(state: MilestoneState): string {
  switch (state.kind) {
    case "Pending":
      return "pending";
    case "Submitted":
      return `submitted · ledger ${state.submittedLedger} · deadline ${state.approvalDeadline}`;
    case "Approved":
      return "approved";
    case "Disputed":
      return "disputed";
    case "Settled":
      return "settled";
    default:
      return "unknown";
  }
}

function milestoneDetail(state: MilestoneState): string {
  switch (state.kind) {
    case "Pending":
      return "waiting for the payee to deliver";
    case "Submitted":
      return `evidence ${state.evidence.slice(0, 12)}… · approval deadline ${state.approvalDeadline}`;
    case "Approved":
      return `released ${formatUnits(state.released)}`;
    case "Disputed":
      return `juror fee ${formatUnits(state.jurorFee)}`;
    case "Settled":
      return `payee ${formatUnits(state.toPayee)} · client ${formatUnits(state.toClient)}`;
    default:
      return "";
  }
}

function payeeLabel(escrow: Escrow): string {
  if (escrow.payee.kind === "Address") return shortAddress(escrow.payee.address, 6);
  return `claim ${escrow.payee.hash.slice(0, 10)}…`;
}

interface EscrowView {
  id: number;
  client: string;
  clientShort: string;
  payee: string;
  payeeKind: string;
  total: string;
  totalLabel: string;
  status: string;
  createdLedger: number;
  milestones: Array<{ amount: string; amountLabel: string; state: string; detail: string }>;
  dispute: {
    votesCommitted: number;
    votesRevealed: number;
    verdict: string;
    openedLedger: number;
    voteDeadline: number;
    jurors: string[];
  } | null;
}

export interface DashboardState {
  updatedAt: string;
  network: string;
  contractId: string | null;
  contractUrl: string | null;
  latestLedger: number | null;
  wasmSha256: string | null;
  wasmBytes: number | null;
  asset: { code: string; sac: string } | null;
  config: {
    admin: string;
    treasury: string;
    feeBps: number;
    feeLabel: string;
    jurorStake: string;
    jurorStakeLabel: string;
    jurorCount: number;
    approvalWindow: number;
    voteWindow: number;
    claimExpiry: number;
  } | null;
  stats: { escrows: number; volume: string; volumeLabel: string; disputed: number; settled: number } | null;
  escrows: EscrowView[];
  jurors: Array<{ address: string; short: string; stake: string; stakeLabel: string; url: string }>;
  errors: string[];
}

async function buildState(): Promise<DashboardState> {
  const updatedAt = new Date().toISOString();
  const state: DashboardState = {
    updatedAt,
    network: "testnet",
    contractId: null,
    contractUrl: null,
    latestLedger: null,
    wasmSha256: null,
    wasmBytes: null,
    asset: null,
    config: null,
    stats: null,
    escrows: [],
    jurors: [],
    errors: [],
  };
  const deployment = loadDeployment();
  if (!deployment) {
    state.errors.push("no deployments/testnet.json; run npm run deploy");
    return state;
  }
  state.contractId = deployment.contractId;
  state.contractUrl = explorerContract(deployment.contractId);
  state.wasmSha256 = deployment.wasmSha256;
  state.wasmBytes = deployment.wasmBytes;
  state.asset = { code: deployment.asset.code, sac: deployment.asset.sac };

  const client = new PactaClient({
    contractId: deployment.contractId,
    source: deployment.config.admin,
  });

  const [latestLedger, config, stats, jurors] = await Promise.allSettled([
    client.latestLedger(),
    client.readConfig(),
    client.getStats(),
    client.getJurors(),
  ]);

  if (latestLedger.status === "fulfilled") state.latestLedger = latestLedger.value;
  else state.errors.push(`ledger: ${String(latestLedger.reason).slice(0, 200)}`);

  if (config.status === "fulfilled") {
    const value = config.value;
    state.config = {
      admin: value.admin,
      treasury: value.treasury,
      feeBps: value.feeBps,
      feeLabel: `${value.feeBps / 100}%`,
      jurorStake: value.jurorStake.toString(),
      jurorStakeLabel: formatUnits(value.jurorStake),
      jurorCount: value.jurorCount,
      approvalWindow: value.approvalWindow,
      voteWindow: value.voteWindow,
      claimExpiry: value.claimExpiry,
    };
  } else {
    state.errors.push(`config: ${String(config.reason).slice(0, 200)}`);
  }

  if (stats.status === "fulfilled") {
    state.stats = {
      escrows: stats.value.escrows,
      volume: stats.value.volume.toString(),
      volumeLabel: formatUnits(stats.value.volume),
      disputed: stats.value.disputed,
      settled: stats.value.settled,
    };
  } else {
    state.errors.push(`stats: ${String(stats.reason).slice(0, 200)}`);
  }

  const stake = state.config?.jurorStake ?? "0";
  if (jurors.status === "fulfilled") {
    state.jurors = jurors.value.map((address) => ({
      address,
      short: shortAddress(address, 6),
      stake,
      stakeLabel: formatUnits(BigInt(stake)),
      url: explorerAccount(address),
    }));
  } else {
    state.errors.push(`jurors: ${String(jurors.reason).slice(0, 200)}`);
  }

  const count = state.stats?.escrows ?? 0;
  const ids = Array.from({ length: Math.min(count, 50) }, (_, index) => count - Math.min(count, 50) + index + 1);
  if (ids.length > 0) {
    const escrows = await mapLimit(ids, 3, async (id): Promise<EscrowView | string> => {
      try {
        const escrow = await client.getEscrow(id);
        const disputes = await Promise.all(
          escrow.milestones.map((milestone, index) =>
            milestone.state.kind === "Disputed" ? client.getDispute(id, index) : Promise.resolve(null),
          ),
        );
        const firstDispute = disputes.find((dispute) => dispute !== null) ?? null;
        return {
          id: escrow.id,
          client: escrow.client,
          clientShort: shortAddress(escrow.client, 6),
          payee: payeeLabel(escrow),
          payeeKind: escrow.payee.kind,
          total: escrow.total.toString(),
          totalLabel: formatUnits(escrow.total),
          status: escrow.status,
          createdLedger: escrow.createdLedger,
          milestones: escrow.milestones.map((milestone) => ({
            amount: milestone.amount.toString(),
            amountLabel: formatUnits(milestone.amount),
            state: milestoneLabel(milestone.state),
            detail: milestoneDetail(milestone.state),
          })),
          dispute: firstDispute
            ? {
                votesCommitted: firstDispute.votesCommitted,
                votesRevealed: firstDispute.votesRevealed,
                verdict: firstDispute.verdict,
                openedLedger: firstDispute.openedLedger,
                voteDeadline: firstDispute.voteDeadline,
                jurors: firstDispute.jurors,
              }
            : null,
        };
      } catch (error) {
        return `escrow ${id}: ${String(error).slice(0, 160)}`;
      }
    });
    for (const entry of escrows) {
      if (typeof entry === "string") state.errors.push(entry);
      else state.escrows.push(entry);
    }
    state.escrows.sort((a, b) => b.id - a.id);
  }

  return state;
}

let cache: { at: number; state: DashboardState } | null = null;

async function getState(): Promise<DashboardState> {
  const now = Date.now();
  if (cache && now - cache.at < 1_500) return cache.state;
  const state = await buildState();
  cache = { at: Date.now(), state };
  return state;
}

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pacta · testnet</title>
<style>
  :root { color-scheme: dark; --bg:#0b0f14; --panel:#121821; --line:#1f2937; --text:#e5e9f0; --muted:#8b98a9; --accent:#6ee7b7; --warn:#fbbf24; }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--text); font:14px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; }
  header { padding:20px 24px; border-bottom:1px solid var(--line); display:flex; flex-wrap:wrap; gap:12px 28px; align-items:baseline; }
  h1 { font-size:16px; margin:0; letter-spacing:.08em; text-transform:uppercase; }
  h2 { font-size:12px; margin:0 0 10px; letter-spacing:.12em; text-transform:uppercase; color:var(--muted); }
  main { padding:20px 24px 48px; display:grid; gap:22px; }
  .cards { display:grid; grid-template-columns:repeat(auto-fit, minmax(150px, 1fr)); gap:12px; }
  .card { background:var(--panel); border:1px solid var(--line); border-radius:8px; padding:12px 14px; }
  .card .k { color:var(--muted); font-size:11px; text-transform:uppercase; letter-spacing:.1em; }
  .card .v { font-size:18px; margin-top:4px; }
  table { width:100%; border-collapse:collapse; background:var(--panel); border:1px solid var(--line); border-radius:8px; overflow:hidden; }
  th, td { text-align:left; padding:9px 12px; border-bottom:1px solid var(--line); vertical-align:top; }
  th { font-size:11px; text-transform:uppercase; letter-spacing:.1em; color:var(--muted); font-weight:500; }
  tr:last-child td { border-bottom:none; }
  .muted { color:var(--muted); }
  a { color:var(--accent); text-decoration:none; }
  a:hover { text-decoration:underline; }
  .chip { display:inline-block; border:1px solid var(--line); border-radius:999px; padding:1px 8px; margin:0 6px 4px 0; font-size:12px; }
  .chip.Approved, .chip.Settled, .chip.Funded, .chip.Completed { border-color:#2f6b52; color:var(--accent); }
  .chip.Disputed { border-color:#7a5a1a; color:var(--warn); }
  .error { border:1px solid #7f1d1d; background:#1f1214; color:#fca5a5; border-radius:8px; padding:10px 12px; margin:0 24px; }
  footer { padding:0 24px 28px; color:var(--muted); font-size:12px; }
  .dot { width:8px; height:8px; border-radius:50%; background:var(--accent); display:inline-block; margin-right:6px; }
</style>
</head>
<body>
<header>
  <h1>Pacta · milestone escrow</h1>
  <span class="muted" id="contract">loading contract…</span>
  <span class="muted" id="ledger"></span>
  <span class="muted"><span class="dot"></span>live over Soroban RPC · testnet only</span>
</header>
<div id="error" class="error" hidden></div>
<main>
  <section><h2>Configuration</h2><div class="cards" id="config"></div></section>
  <section><h2>Totals</h2><div class="cards" id="stats"></div></section>
  <section>
    <h2>Escrows</h2>
    <table><thead><tr><th>#</th><th>client</th><th>payee</th><th>total</th><th>status</th><th>milestones</th><th>dispute</th></tr></thead><tbody id="escrows"></tbody></table>
  </section>
  <section>
    <h2>Jury registry</h2>
    <table><thead><tr><th>juror</th><th>stake</th><th>address</th></tr></thead><tbody id="jurors"></tbody></table>
    <p class="muted" id="jurorNote"></p>
  </section>
</main>
<footer id="footer"></footer>
<script>
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function card(label, value) {
    const box = el('div', 'card');
    box.appendChild(el('div', 'k', label));
    box.appendChild(el('div', 'v', value));
    return box;
  }
  function short(value) {
    return value.length > 16 ? value.slice(0, 6) + '…' + value.slice(-6) : value;
  }
  function render(state) {
    const contract = document.getElementById('contract');
    contract.textContent = '';
    if (state.contractId) {
      const link = el('a', null, state.contractId);
      link.href = state.contractUrl;
      link.target = '_blank';
      link.rel = 'noreferrer';
      contract.appendChild(document.createTextNode('contract '));
      contract.appendChild(link);
      if (state.asset) contract.appendChild(document.createTextNode(' · ' + state.asset.code + ' SAC ' + short(state.asset.sac)));
    } else {
      contract.textContent = 'no deployment';
    }
    document.getElementById('ledger').textContent = state.latestLedger ? 'ledger ' + state.latestLedger : '';
    const errorBox = document.getElementById('error');
    if (state.errors && state.errors.length) {
      errorBox.hidden = false;
      errorBox.textContent = state.errors.join(' · ');
    } else {
      errorBox.hidden = true;
    }
    const config = document.getElementById('config');
    config.textContent = '';
    if (state.config) {
      config.appendChild(card('platform fee', state.config.feeLabel));
      config.appendChild(card('juror stake', state.config.jurorStakeLabel));
      config.appendChild(card('jury size', String(state.config.jurorCount)));
      config.appendChild(card('approval window', state.config.approvalWindow + ' ledgers'));
      config.appendChild(card('vote window', state.config.voteWindow + ' ledgers'));
      config.appendChild(card('claim expiry', state.config.claimExpiry + ' ledgers'));
      config.appendChild(card('treasury', short(state.config.treasury)));
    }
    const stats = document.getElementById('stats');
    stats.textContent = '';
    if (state.stats) {
      stats.appendChild(card('escrows', String(state.stats.escrows)));
      stats.appendChild(card('volume', state.stats.volumeLabel));
      stats.appendChild(card('disputed', String(state.stats.disputed)));
      stats.appendChild(card('settled', String(state.stats.settled)));
    }
    const escrows = document.getElementById('escrows');
    escrows.textContent = '';
    if (!state.escrows.length) {
      const empty = el('tr');
      const cell = el('td', 'muted', 'no escrows yet');
      cell.colSpan = 7;
      empty.appendChild(cell);
      escrows.appendChild(empty);
    }
    state.escrows.forEach(function (escrow) {
      const row = el('tr');
      row.appendChild(el('td', null, '#' + escrow.id));
      row.appendChild(el('td', 'muted', escrow.clientShort));
      row.appendChild(el('td', 'muted', escrow.payee));
      row.appendChild(el('td', null, escrow.totalLabel));
      row.appendChild(el('td', null, escrow.status));
      const milestones = el('td');
      escrow.milestones.forEach(function (milestone, index) {
        const chip = el('span', 'chip ' + milestone.state.split(' ')[0], '#' + index + ' ' + milestone.amountLabel + ' · ' + milestone.state);
        chip.title = milestone.detail;
        milestones.appendChild(chip);
        milestones.appendChild(el('span', 'muted', milestone.detail + '  '));
      });
      row.appendChild(milestones);
      const dispute = el('td', 'muted');
      if (escrow.dispute) {
        dispute.textContent = escrow.dispute.verdict + ' · ' + escrow.dispute.votesCommitted + ' committed / ' + escrow.dispute.votesRevealed + ' revealed · vote deadline ' + escrow.dispute.voteDeadline;
      } else {
        dispute.textContent = '—';
      }
      row.appendChild(dispute);
      escrows.appendChild(row);
    });
    const jurors = document.getElementById('jurors');
    jurors.textContent = '';
    state.jurors.forEach(function (juror) {
      const row = el('tr');
      row.appendChild(el('td', null, juror.short));
      row.appendChild(el('td', null, juror.stakeLabel));
      const address = el('td', 'muted');
      const link = el('a', null, juror.address);
      link.href = juror.url;
      link.target = '_blank';
      link.rel = 'noreferrer';
      address.appendChild(link);
      row.appendChild(address);
      jurors.appendChild(row);
    });
    document.getElementById('jurorNote').textContent = state.jurors.length
      ? 'Stake shown is the live juror_stake from the contract config; the registry lists ' + state.jurors.length + ' juror(s).'
      : 'No jurors registered yet.';
    document.getElementById('footer').textContent =
      'updated ' + new Date(state.updatedAt).toLocaleTimeString() +
      (state.wasmSha256 ? ' · wasm sha256 ' + state.wasmSha256.slice(0, 16) + '…' : '') +
      ' · refreshing every 4s · testnet only';
  }
  function refresh() {
    fetch('/api/state', { cache: 'no-store' })
      .then(function (response) { return response.json(); })
      .then(render)
      .catch(function (error) {
        const box = document.getElementById('error');
        box.hidden = false;
        box.textContent = 'dashboard could not reach the RPC: ' + error;
      });
  }
  refresh();
  setInterval(refresh, 4000);
</script>
</body>
</html>`;

async function main(): Promise<void> {
  const flags = parseFlags(process.argv.slice(2));
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", `http://${flags.host}:${flags.port}`);
    if (url.pathname === "/") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      response.end(PAGE);
      return;
    }
    if (url.pathname === "/api/state") {
      getState()
        .then((state) => {
          response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
          response.end(JSON.stringify(state));
        })
        .catch((error: unknown) => {
          response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
          response.end(
            JSON.stringify({ updatedAt: new Date().toISOString(), errors: [String(error)], escrows: [], jurors: [] }),
          );
        });
      return;
    }
    response.writeHead(404, { "content-type": "text/plain" });
    response.end("not found: try / or /api/state\n");
  });

  server.on("error", (error) => {
    console.error(`dashboard could not listen on ${flags.host}:${flags.port}: ${error.message}`);
    process.exit(1);
  });

  server.listen(flags.port, flags.host, () => {
    console.log(`Pacta dashboard on http://${flags.host}:${flags.port} · ${TESTNET.rpcUrl}`);
    const deployment = loadDeployment();
    console.log(`contract ${deployment?.contractId ?? "(none; run npm run deploy)"}`);
  });

  const shutdown = (reason: string): void => {
    console.log(`shutting down (${reason})`);
    server.close(() => process.exit(0));
    server.closeAllConnections?.();
    setTimeout(() => process.exit(0), 2_000).unref();
  };

  if (flags.exitAfter > 0) {
    console.log(`will exit after ${flags.exitAfter}s`);
    setTimeout(() => shutdown(`--exit-after ${flags.exitAfter}`), flags.exitAfter * 1_000);
  }
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((error: unknown) => {
  console.error(`dashboard failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
