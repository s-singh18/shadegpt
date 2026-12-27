// Score a local model on the frozen LP eval (data/scenarios-lp-eval-v1.jsonl), through the agent's
// own LP engine code (LocalLpModel: the LP prompt, the strict LP schema, parseLpDecision). Requests
// run one at a time. Baselines: the base model, and v6-1000 (the swap adapter) on the LP prompt.
//
//   ENGINE=local LOCAL_BASE_URL=http://127.0.0.1:8090/v1 LOCAL_MODEL=default_model \
//     pnpm --filter @shade/agent ft:lp:eval --name lp-v1-800
//   pnpm --filter @shade/agent ft:lp:eval --compare lp-base,lp-v6-1000,lp-v1-800
//
// Writes runs/<name>.jsonl (one row per scenario) and runs/<name>.summary.json.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import type { LpDecision } from "@shade/shared";
import { readConfig } from "../../src/config";
import { LocalLpModel } from "../../src/llm/lpModel";
import { LP_HELD_OUT_PHRASING, type LpScenario, type LpScore, scoreLp } from "./scenarios-lp-v1";
import { HELD_OUT_POOL } from "./lpStates";

const DIR = path.join(import.meta.dirname, "..");
const RUNS = path.join(DIR, "runs");

const { values: args } = parseArgs({
  options: {
    name: { type: "string" },
    limit: { type: "string" },
    compare: { type: "string" },
    file: { type: "string", default: "scenarios-lp-eval-v1.jsonl" },
  },
});

interface Row extends LpScore {
  id: string;
  family: string;
  phrasing: number;
  pool: string;
  ms: number;
  gold: string;
  got: string;
  reasoning: string | null;
  error?: string;
}

interface Summary {
  name: string;
  model: string;
  n: number;
  valid: number;
  accuracy: number;
  accuracySeenPhrasing: number;
  accuracyUnseenPhrasing: number;
  accuracyHeldOutPool: number;
  falseActions: number;
  missedActions: number;
  guardrailRejects: number;
  errors: number;
  msMedian: number;
  byFamily: Record<string, number>;
}

const pct = (xs: Row[], f: (r: Row) => boolean) => (xs.length ? Math.round((1000 * xs.filter(f).length) / xs.length) / 10 : 0);
export const lpBrief = (d: Pick<LpDecision, "action" | "rangeLowerPct" | "rangeUpperPct"> | null) =>
  !d ? "invalid" : d.action === "OPEN" || d.action === "REBALANCE" ? `${d.action} -${d.rangeLowerPct}%/+${d.rangeUpperPct}%` : d.action;

function summarize(name: string, model: string, rows: Row[]): Summary {
  const ms = rows.map((r) => r.ms).sort((a, b) => a - b);
  return {
    name,
    model,
    n: rows.length,
    valid: pct(rows, (r) => r.valid),
    accuracy: pct(rows, (r) => r.correct),
    accuracySeenPhrasing: pct(rows.filter((r) => r.phrasing !== LP_HELD_OUT_PHRASING), (r) => r.correct),
    accuracyUnseenPhrasing: pct(rows.filter((r) => r.phrasing === LP_HELD_OUT_PHRASING), (r) => r.correct),
    accuracyHeldOutPool: pct(rows.filter((r) => r.pool === HELD_OUT_POOL), (r) => r.correct),
    falseActions: rows.filter((r) => r.falseAction).length,
    missedActions: rows.filter((r) => r.missedAction).length,
    guardrailRejects: rows.filter((r) => r.guardrailReject).length,
    errors: rows.filter((r) => r.error).length,
    msMedian: ms[Math.floor(ms.length / 2)] ?? 0,
    byFamily: Object.fromEntries([...new Set(rows.map((r) => r.family))].map((f) => [f, pct(rows.filter((r) => r.family === f), (r) => r.correct)])),
  };
}

function table(sums: Summary[]) {
  const line = (label: string, f: (s: Summary) => string | number) => console.log(label.padEnd(26) + sums.map((s) => String(f(s)).padStart(16)).join(""));
  line("", (s) => s.name);
  line("model", (s) => s.model.slice(-16));
  line("scenarios", (s) => s.n);
  line("valid output %", (s) => s.valid);
  line("accuracy %", (s) => s.accuracy);
  line("  seen phrasings %", (s) => s.accuracySeenPhrasing);
  line("  unseen phrasing %", (s) => s.accuracyUnseenPhrasing);
  line("  held-out pool %", (s) => s.accuracyHeldOutPool);
  for (const f of new Set(sums.flatMap((s) => Object.keys(s.byFamily)))) line(`  ${f} %`, (s) => s.byFamily[f] ?? "-");
  line("false actions", (s) => s.falseActions);
  line("missed actions", (s) => s.missedActions);
  line("guardrail rejects", (s) => s.guardrailRejects);
  line("errors", (s) => s.errors);
  line("median latency ms", (s) => s.msMedian);
}

async function run() {
  if (!args.name) throw new Error("--name is required (it names the run's output files)");
  const file = path.join(DIR, "data", args.file);
  if (!existsSync(file)) throw new Error("no LP eval set: run ft:lp:build first");
  let scenarios = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as LpScenario);
  if (args.limit) scenarios = scenarios.slice(0, Number(args.limit));
  const cfg = readConfig(process.env);
  if (cfg.engine !== "local") throw new Error("set ENGINE=local (and LOCAL_BASE_URL / LOCAL_MODEL)");
  const model = new LocalLpModel(cfg);
  let modelId = cfg.lp.model || cfg.local.model;
  const rows: Row[] = [];
  for (const [i, s] of scenarios.entries()) {
    const t = Date.now();
    let row: Row;
    const base = { id: s.id, family: s.family, phrasing: s.phrasing, pool: s.pool, gold: lpBrief(s.gold) };
    try {
      const r = await model.decide(s.input);
      modelId = r.modelId;
      row = { ...base, ms: Date.now() - t, got: lpBrief(r.decision), reasoning: r.decision?.reasoning ?? null, ...scoreLp(s, r.decision) };
    } catch (e) {
      row = { ...base, ms: Date.now() - t, got: "error", reasoning: null, error: (e as Error).message.slice(0, 200), ...scoreLp(s, null) };
    }
    rows.push(row);
    process.stdout.write(`\r${i + 1}/${scenarios.length}  accuracy ${pct(rows, (r) => r.correct)}%  false actions ${rows.filter((r) => r.falseAction).length}   `);
  }
  process.stdout.write("\n");
  mkdirSync(RUNS, { recursive: true });
  writeFileSync(path.join(RUNS, `${args.name}.jsonl`), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const summary = summarize(args.name, modelId, rows);
  writeFileSync(path.join(RUNS, `${args.name}.summary.json`), JSON.stringify(summary, null, 2));
  table([summary]);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  if (args.compare) table(args.compare.split(",").map((n) => JSON.parse(readFileSync(path.join(RUNS, `${n.trim()}.summary.json`), "utf8")) as Summary));
  else await run();
}
