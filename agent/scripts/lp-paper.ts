/**
 * The LP paper tournament: several strategy variants side by side, each with its own virtual
 * wallet, on the same live Orca mainnet reads, Pyth prices and GeckoTerminal stats. Nothing is
 * signed or sent (adapters/paperLp.ts). It drives the agent's own evaluateLp, so every rule and
 * guardrail runs exactly as in the app.
 *
 *   cd agent && npx tsx --env-file-if-exists=.env scripts/lp-paper.ts [--interval 300] [--minutes 30] [--run <name>] [--only a,b]
 *   cd agent && npx tsx --env-file-if-exists=.env scripts/lp-paper.ts --report <run>
 *
 * A run keeps its wallets in data/lp-paper/<run>/ and logs every receipt and tick to
 * data/lp-paper/<run>.jsonl (gitignored). Start it again with the same --run to carry on.
 * Reads only: LP_RPC_URL (default: the public mainnet endpoint, fine at a 5-minute interval) and,
 * as Pyth's fallback, PYTH_API_KEY.
 *
 * A smoke test and a forward log, not a verdict: the backtests needed weeks to separate these
 * strategies (docs/lp-strategy-research.md).
 */
import fs from "node:fs";
import path from "node:path";
import { LP_POOLS, LpConfig, type LpPositionSummary, type LpReceipt } from "@shade/shared";
import { GeckoPoolStats } from "../src/adapters/poolStats";
import { lpOracle, paperVenue } from "../src/chains/solana";
import { readConfig } from "../src/config";
import { type LpReceiptFields, evaluateLp } from "../src/lp/evaluate";
import { StrategyState, freshState } from "../src/state";

const DISCLAIMER = "Paper on live Orca data: a smoke test and a forward log, not a verdict. The backtests needed weeks to separate these strategies.";
const SOL_USDC = LP_POOLS.find((p) => p.symbolB === "USDC")!.address;
const SOL_JLP = LP_POOLS.find((p) => p.symbolB === "JLP")!.address;

/** The app's defaults (LpStrategyForm's LP_DEFAULTS): SOL/USDC, gate 1.3/1.0 on 24 h, ±5%, 60 min wait, exit to the deposit mix. */
const DEFAULT = LpConfig.parse({
  venue: "orca",
  pool: SOL_USDC,
  mode: "run",
  maxPositionUsd: 50,
  rangeWidthPct: 5,
  minRangeWidthPct: 2,
  gateEnter: 1.3,
  gateLeave: 1.0,
  gateLookbackH: 24,
  recentreWaitMin: 60,
  maxRebalancesPerDay: 4,
  maxSwapSlippageBps: 50,
  exitMix: "deposit",
});
const v = (over: Partial<LpConfig>) => LpConfig.parse({ ...DEFAULT, ...over });

/** Each variant is just an LpConfig: the agent handles different gates, widths, pools and exits. */
export const VARIANTS: { key: string; label: string; config: LpConfig }[] = [
  { key: "default", label: "Default (gate 1.3/1.0 24h, ±5%, exit to mix)", config: DEFAULT },
  { key: "keep", label: "Default, exit keeps what the position returned", config: v({ exitMix: "keep" }) },
  { key: "on5", label: "Always on, ±5%", config: v({ gateEnter: 0, gateLeave: 0 }) },
  { key: "on10", label: "Always on, ±10%", config: v({ gateEnter: 0, gateLeave: 0, rangeWidthPct: 10 }) },
  { key: "sigma2", label: "Gated, range ±2σ", config: v({ sigmaK: 2 }) },
  { key: "gate6h", label: "Gate on the 6 h lookback", config: v({ gateLookbackH: 6 }) },
  { key: "jlp", label: "SOL/JLP, default rule (forward test)", config: v({ pool: SOL_JLP }) },
  { key: "on5w15", label: "Always on, ±5%, 15 min wait (backtests: loses)", config: v({ gateEnter: 0, gateLeave: 0, recentreWaitMin: 15 }) },
];

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1] ?? null) : null;
}

/** Cents above a dollar; four places below, where a $50 position's fees and losses live. */
const money = (n: number) => `$${Math.abs(n).toFixed(Math.abs(n) < 1 ? 4 : 2)}`;
const usd = (n: number | null | undefined) => (n === null || n === undefined ? "—" : `${n < 0 ? "-" : ""}${money(n)}`);
const signed = (n: number | null | undefined) => (n === null || n === undefined ? "—" : `${n >= 0 ? "+" : "-"}${money(n)}`);
const pct = (n: number | null | undefined) => (n === null || n === undefined ? "—" : `${n >= 0 ? "+" : ""}${n.toFixed(2)}%`);

function table(rows: string[][]): string {
  const w = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  return rows.map((r) => r.map((c, i) => (i === 0 ? c.padEnd(w[i]!) : c.padStart(w[i]!))).join("  ")).join("\n");
}

interface TickRow {
  at: number;
  kind: "tick";
  variant: string;
  paused: string | null;
  summary: LpPositionSummary | null;
  feesCollectedUsd: number;
}
interface ReceiptRow {
  at: number;
  kind: "receipt";
  variant: string;
  status: string;
  note: string | null;
  valueUsd: number;
  lp: LpReceipt | null;
  violations: string[];
}
type Row = TickRow | ReceiptRow | { at: number; kind: "start"; run: string; intervalSec: number; variants: { key: string; label: string; config: LpConfig }[] };

async function run(): Promise<void> {
  const cfg = readConfig(process.env);
  const intervalSec = Number(arg("interval") ?? 300);
  const minutes = arg("minutes") ? Number(arg("minutes")) : null;
  const only = arg("only")?.split(",") ?? null;
  const name = arg("run") ?? `paper-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "")}`;
  if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error("--run takes letters, digits, - and _ only");
  if (!(intervalSec >= 30)) throw new Error("--interval is seconds, at least 30");
  const variants = VARIANTS.filter((x) => !only || only.includes(x.key));
  if (!variants.length) throw new Error(`--only matched nothing; variants: ${VARIANTS.map((x) => x.key).join(", ")}`);

  const base = path.join(cfg.dataDir, "lp-paper");
  const runDir = path.join(base, name);
  fs.mkdirSync(runDir, { recursive: true });
  const logFile = path.join(base, `${name}.jsonl`);
  const stateFile = path.join(runDir, "states.json");
  const log = (r: Row) => fs.appendFileSync(logFile, `${JSON.stringify(r)}\n`);

  const oracle = lpOracle(cfg, cfg.lp.rpcUrl);
  const venue = paperVenue(cfg, oracle, runDir);
  const stats = new GeckoPoolStats();
  const deps = { venue, stats, oracle, localWallet: true };

  // A run started again with the same name carries on from its saved states.
  const saved: Record<string, unknown> = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : {};
  const states = new Map(variants.map((x) => [x.key, saved[x.key] ? StrategyState.parse(saved[x.key]) : freshState()]));
  if (!fs.existsSync(logFile)) log({ at: Date.now(), kind: "start", run: name, intervalSec, variants });

  console.log(`LP paper tournament "${name}": ${variants.length} variants, every ${intervalSec} s${minutes ? ` for ${minutes} min` : ""}.`);
  console.log(`Reads: ${cfg.lp.rpcUrl} (Orca, Pyth push accounts), Hermes fallback ${cfg.solana.pythApiKey ? "with" : "without"} a key, GeckoTerminal. Log: ${logFile}`);
  console.log(DISCLAIMER);

  const stopAt = minutes ? Date.now() + minutes * 60_000 : Infinity;
  let stop = false;
  process.on("SIGINT", () => {
    if (stop) process.exit(130);
    stop = true;
    console.log("\nStopping after this tick (Ctrl-C again to quit now).");
  });

  for (let n = 1; !stop; n++) {
    const now = Date.now();
    const last = new Map<string, string>();
    for (const x of variants) {
      const state = states.get(x.key)!;
      if (state.pausedReason) continue; // the agent stood it down: the app would wait for Resume
      const add = (r: LpReceiptFields) => {
        last.set(x.key, `${r.status}${r.lp ? ` ${r.lp.action}` : ""}`);
        log({ at: now, kind: "receipt", variant: x.key, status: r.status, note: r.note, valueUsd: r.portfolioValueUsd, lp: r.lp ?? null, violations: (r.lpViolations ?? []).map((v) => v.rule) });
      };
      await evaluateLp(
        {
          accountId: name,
          config: x.config,
          thesis: x.label,
          state,
          now,
          // A little under the loop's interval, so a slow tick never skips an evaluation.
          intervalMs: intervalSec * 900,
          signer: { secretKey: new Uint8Array(64), publicKey: `${name}-${x.key}` },
          addReceipt: add,
          standDown: (reason, status, note, value) => {
            state.pausedReason = reason;
            add({ status, note, intentHash: null, portfolioValueUsd: value });
          },
        },
        deps,
      ).catch((e) => add({ status: "error", note: `evaluation threw: ${(e as Error).message.slice(0, 200)}`, intentHash: null, portfolioValueUsd: 0 }));
      log({ at: now, kind: "tick", variant: x.key, paused: state.pausedReason, summary: state.lp?.summary ?? null, feesCollectedUsd: state.lp?.feesCollectedUsd ?? 0 });
    }
    fs.writeFileSync(stateFile, JSON.stringify(Object.fromEntries(states)));
    printTick(n, now, variants, states, last);
    if (Date.now() >= stopAt) break;
    const wait = Math.max(0, intervalSec * 1000 - (Date.now() - now));
    await new Promise<void>((r) => {
      const t = setTimeout(r, Math.min(wait, Math.max(0, stopAt - Date.now())));
      const poll = setInterval(() => stop && (clearTimeout(t), clearInterval(poll), r()), 500);
      setTimeout(() => clearInterval(poll), wait + 1000);
    });
    if (Date.now() >= stopAt) break;
  }
  console.log(`\nDone. Summarise with: npx tsx --env-file-if-exists=.env scripts/lp-paper.ts --report ${name}`);
  process.exit(0);
}

function printTick(n: number, now: number, variants: typeof VARIANTS, states: Map<string, StrategyState>, last: Map<string, string>): void {
  const rows = [["variant", "last", "pos", "value", "vs hold", "fees", "est LVR", "costs", "fees/LVR", "Pyth dev"]];
  for (const x of variants) {
    const st = states.get(x.key)!;
    const s = st.lp?.summary ?? null;
    const total = s ? s.valueUsd + s.walletValueUsd : null;
    rows.push([
      x.key,
      st.pausedReason ? `PAUSED ${st.pausedReason}` : (last.get(x.key) ?? "·"),
      !s ? "—" : s.position ? (s.inRange ? "in" : "OUT") : "flat",
      usd(total),
      s && total !== null && s.holdValueUsd !== null ? signed(total - s.holdValueUsd) : "—",
      usd(s?.feesEarnedUsd),
      usd(s?.lvrEstimateUsd),
      usd(s?.costsUsd),
      s?.gateRatio === null || s?.gateRatio === undefined ? "—" : s.gateRatio.toFixed(2),
      pct(s?.oracleDeviationPct),
    ]);
  }
  const price = [...states.values()].map((st) => st.lp?.summary).find((s) => s?.poolName.startsWith("SOL/USDC"))?.price;
  console.log(`\n#${n} ${new Date(now).toISOString().slice(0, 19)}Z${price ? `  SOL/USDC ${price.toFixed(3)}` : ""}   (${DISCLAIMER})`);
  console.log(table(rows));
}

function report(name: string): void {
  const cfg = readConfig(process.env);
  const file = path.join(cfg.dataDir, "lp-paper", `${name}.jsonl`);
  if (!fs.existsSync(file)) throw new Error(`no log at ${file}`);
  const rows = fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Row);
  const start = rows.find((r) => r.kind === "start") as Extract<Row, { kind: "start" }> | undefined;
  const ticks = rows.filter((r): r is TickRow => r.kind === "tick");
  const receipts = rows.filter((r): r is ReceiptRow => r.kind === "receipt");
  if (!ticks.length) throw new Error("the log has no ticks yet");
  const t0 = ticks[0]!.at;
  const t1 = ticks.at(-1)!.at;
  console.log(`Run "${name}": ${((t1 - t0) / 3_600_000).toFixed(1)} h, ${new Set(ticks.map((t) => t.at)).size} ticks${start ? ` every ${start.intervalSec} s` : ""}.`);
  console.log(DISCLAIMER);
  const keys = [...new Set(ticks.map((t) => t.variant))];
  const out = [["variant", "in mkt", "opens", "rebal", "closes", "blocked", "failed", "value", "vs hold", "fees", "est LVR", "costs", "fees/LVR"]];
  const notes: string[] = [];
  for (const k of keys) {
    const vt = ticks.filter((t) => t.variant === k);
    const vr = receipts.filter((r) => r.variant === k);
    const s = vt.at(-1)!.summary;
    const inMkt = vt.filter((t) => t.summary?.position).length / vt.length;
    const done = (a: string) => vr.filter((r) => r.lp?.action === a && (r.status === "submitted" || r.status === "simulated")).length;
    const total = s ? s.valueUsd + s.walletValueUsd : null;
    const fees = s?.feesEarnedUsd ?? 0;
    const lvr = s?.lvrEstimateUsd ?? 0;
    out.push([
      k,
      `${(inMkt * 100).toFixed(0)}%`,
      String(done("OPEN")),
      String(done("REBALANCE")),
      String(done("CLOSE")),
      String(vr.filter((r) => r.status === "blocked").length),
      String(vr.filter((r) => r.status === "failed" || r.status === "error").length),
      usd(total),
      s && total !== null && s.holdValueUsd !== null ? signed(total - s.holdValueUsd) : "—",
      usd(fees),
      usd(lvr),
      usd(s?.costsUsd),
      lvr > 0 ? (fees / lvr).toFixed(2) : "—",
    ]);
    const rules = vr.flatMap((r) => r.violations);
    if (rules.length) {
      const counts = Object.entries(rules.reduce<Record<string, number>>((m, r) => ((m[r] = (m[r] ?? 0) + 1), m), {}));
      notes.push(`${k}: refused ${counts.map(([r, c]) => `${r}×${c}`).join(", ")}`);
    }
    const paused = vt.at(-1)!.paused;
    if (paused) notes.push(`${k}: paused (${paused})`);
  }
  console.log(table(out));
  if (notes.length) console.log(`\n${notes.join("\n")}`);
  const devs = ticks.map((t) => t.summary?.oracleDeviationPct).filter((d): d is number => typeof d === "number");
  const missing = ticks.filter((t) => t.summary && t.summary.oracleDeviationPct === null).length;
  if (devs.length || missing) {
    console.log(`\nPool vs Pyth: max |deviation| ${Math.max(...devs.map(Math.abs)).toFixed(3)}%, mean ${(devs.reduce((a, b) => a + b, 0) / devs.length).toFixed(3)}%, ${missing} reading(s) with no fresh Pyth price.`);
  }
}

const rep = arg("report");
(rep ? Promise.resolve(report(rep)) : run()).catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
