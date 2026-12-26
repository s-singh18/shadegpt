// Score a decision model on the held-out eval scenarios, through the same engine code the agent
// uses (ENGINE, LOCAL_*, NEARAI_* ... as in agent/.env). Requests run one at a time.
//
//   ENGINE=local LOCAL_MODEL=qwen3:4b-instruct pnpm --filter @shade/agent ft:eval --name ollama-4b
//   pnpm --filter @shade/agent ft:eval --name mlx-v4-eval2 --file scenarios-eval-v2.jsonl   # the v4 families
//   pnpm --filter @shade/agent ft:eval --compare ollama-4b,mlx-4b-lora
//
// Writes runs/<name>.jsonl (one row per scenario) and runs/<name>.summary.json.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { readConfig } from "../src/config";
import { createDecisionModel } from "../src/llm/engine";
import { HELD_OUT_PHRASING, type Scenario, type Score, score } from "./scenarios";

const DIR = import.meta.dirname;
const RUNS = path.join(DIR, "runs");

const { values: args } = parseArgs({
  options: {
    name: { type: "string" },
    limit: { type: "string" },
    compare: { type: "string" },
    /** Scenario file under data/; the v4 families are in scenarios-eval-v2.jsonl. */
    file: { type: "string", default: "scenarios-eval.jsonl" },
  },
});

interface Row extends Score {
  id: string;
  family: string;
  phrasing: number;
  ms: number;
  gold: string;
  got: string;
  /** The model's reasoning, kept so a miss can be read (v6). */
  reasoning: string | null;
  error?: string;
}

interface Summary {
  name: string;
  engine: string;
  model: string;
  n: number;
  valid: number;
  accuracy: number;
  accuracySeenPhrasing: number;
  accuracyUnseenPhrasing: number;
  falseSwaps: number;
  missedSwaps: number;
  guardrailRejects: number;
  errors: number;
  msMedian: number;
  byFamily: Record<string, number>;
}

const pct = (xs: Row[], f: (r: Row) => boolean) => (xs.length ? Math.round((1000 * xs.filter(f).length) / xs.length) / 10 : 0);
const brief = (d: { action: string; fromAsset?: string | null; toAsset?: string | null; amountUsd?: number | null } | null) =>
  !d ? "invalid" : d.action === "HOLD" ? "HOLD" : `SWAP ${d.amountUsd} ${d.fromAsset}→${d.toAsset}`;

function summarize(name: string, engine: string, model: string, rows: Row[]): Summary {
  const ms = rows.map((r) => r.ms).sort((a, b) => a - b);
  return {
    name, engine, model,
    n: rows.length,
    valid: pct(rows, (r) => r.valid),
    accuracy: pct(rows, (r) => r.correct),
    accuracySeenPhrasing: pct(rows.filter((r) => r.phrasing !== HELD_OUT_PHRASING), (r) => r.correct),
    accuracyUnseenPhrasing: pct(rows.filter((r) => r.phrasing === HELD_OUT_PHRASING), (r) => r.correct),
    falseSwaps: rows.filter((r) => r.falseSwap).length,
    missedSwaps: rows.filter((r) => r.missedSwap).length,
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
  for (const f of new Set(sums.flatMap((s) => Object.keys(s.byFamily)))) line(`  ${f} %`, (s) => s.byFamily[f] ?? "-");
  line("false swaps", (s) => s.falseSwaps);
  line("missed swaps", (s) => s.missedSwaps);
  line("guardrail rejects", (s) => s.guardrailRejects);
  line("errors", (s) => s.errors);
  line("median latency ms", (s) => s.msMedian);
}

async function run() {
  if (!args.name) throw new Error("--name is required (it names the run's output files)");
  const file = path.join(DIR, "data", args.file);
  if (!existsSync(file)) throw new Error("no eval set: run ft:build first");
  let scenarios = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Scenario);
  if (args.limit) scenarios = scenarios.slice(0, Number(args.limit));

  const cfg = readConfig(process.env);
  const modelId = cfg.engine === "local" ? cfg.local.model : cfg.engine === "nearai" ? cfg.nearAi.model : cfg.engine === "phala" ? cfg.phala.model : `mock:${cfg.mockLlm}`;
  const model = createDecisionModel(cfg);
  const rows: Row[] = [];
  for (const [i, s] of scenarios.entries()) {
    const t = Date.now();
    let row: Row;
    try {
      const { decision } = await model.decide(s.input);
      row = { id: s.id, family: s.family, phrasing: s.phrasing, ms: Date.now() - t, gold: brief(s.gold), got: brief(decision), reasoning: decision?.reasoning ?? null, ...score(s, decision) };
    } catch (e) {
      row = { id: s.id, family: s.family, phrasing: s.phrasing, ms: Date.now() - t, gold: brief(s.gold), got: "error", reasoning: null, error: (e as Error).message.slice(0, 200), ...score(s, null) };
    }
    rows.push(row);
    process.stdout.write(`\r${i + 1}/${scenarios.length}  accuracy ${pct(rows, (r) => r.correct)}%   `);
  }
  process.stdout.write("\n");

  mkdirSync(RUNS, { recursive: true });
  writeFileSync(path.join(RUNS, `${args.name}.jsonl`), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const summary = summarize(args.name, cfg.engine, modelId, rows);
  writeFileSync(path.join(RUNS, `${args.name}.summary.json`), JSON.stringify(summary, null, 2));
  table([summary]);
}

if (args.compare) {
  table(args.compare.split(",").map((n) => JSON.parse(readFileSync(path.join(RUNS, `${n.trim()}.summary.json`), "utf8")) as Summary));
} else {
  await run();
}
