// Build the LP fine-tuning dataset (LP v1) from the pools' cached public candles:
//   data/scenarios-lp-v1-{train,valid}.jsonl  the scenarios (full prompt input, spec, gold with its trace)
//   data/scenarios-lp-eval-v1.jsonl           300 eval rows, frozen byte for byte once written
//   data/mlx-lp/{train,valid}.jsonl           the chat rows mlx_lm.lora trains on (lora-lp.yaml)
//
// Training states come from TRAIN_POOLS before HOLDOUT_FROM (lpStates.ts); eval states from
// EVAL_POOLS from HOLDOUT_FROM on, plus every bar of HELD_OUT_POOL, which never trains. Phrasing 3
// is eval-only. Each set has its own seed, so the eval file doesn't move when the training count does.
//
// Only public market data goes in. Never add users' strategies, memory or receipts here.
//
//   pnpm --filter @shade/agent ft:lp:build [--train 7000] [--eval 300] [--seed 1001] [--eval-seed 2002]
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import type { LpPool } from "@shade/shared";
import { buildLpMessages } from "../../src/llm/lpPrompt";
import { EVAL_POOLS, HELD_OUT_POOL, HOLDOUT_FROM, type PoolSeries, StatePool, TRAIN_POOLS, loadPool } from "./lpStates";
import { lpTraceAction, lpTrainingAnswer } from "./lpTrace";
import { LP_FAMILIES, LP_HELD_OUT_PHRASING, LP_PHRASINGS, type LpScenario, generateLp, rng } from "./scenarios-lp-v1";

const DIR = path.join(import.meta.dirname, "..", "data");
export const LP_EVAL_FILE = path.join(DIR, "scenarios-lp-eval-v1.jsonl");

const { values: args } = parseArgs({
  options: {
    train: { type: "string", default: "7000" },
    eval: { type: "string", default: "300" },
    seed: { type: "string", default: "1001" },
    "eval-seed": { type: "string", default: "2002" },
  },
});

const writeJsonl = (file: string, rows: unknown[]) => writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
function shuffle<T>(xs: T[], seed: number): T[] {
  const r = rng(seed);
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

export const lpChat = (s: Pick<LpScenario, "input" | "gold">) => ({ messages: [...buildLpMessages(s.input), { role: "assistant", content: lpTrainingAnswer(s.gold) }] });

function main() {
  const loaded = new Map<string, PoolSeries>();
  for (const name of new Set<string>([...TRAIN_POOLS, ...EVAL_POOLS])) {
    const s = loadPool(name);
    if (s) loaded.set(name, s);
  }
  const trainSeries = TRAIN_POOLS.flatMap((n) => (loaded.has(n) ? [loaded.get(n)!] : []));
  const evalSeries = EVAL_POOLS.flatMap((n) => (loaded.has(n) ? [loaded.get(n)!] : []));
  if (!trainSeries.length) throw new Error("no training pools cached: run findings/research/lp-backtest/fetch_all.py first");
  const poolOf = (name: string): LpPool => loaded.get(name)!.pool;
  console.log(`pools: train ${trainSeries.map((s) => `${s.name} (${s.liqSource})`).join(", ")}; eval ${evalSeries.map((s) => s.name).join(", ")}; held out of training: ${HELD_OUT_POOL}${loaded.has(HELD_OUT_POOL) ? "" : " (not cached yet)"}`);

  const seen = Array.from({ length: LP_PHRASINGS - 1 }, (_, i) => i);
  const all = Array.from({ length: LP_PHRASINGS }, (_, i) => i);
  const nTrain = Number(args.train);
  // Shuffled before the split: rows come out family by family, and valid must hold every family.
  const trainAll = shuffle(generateLp(rng(Number(args.seed)), new StatePool(trainSeries, "train"), poolOf, Math.round(nTrain * 1.05), seen), 13);
  const tag = (xs: Omit<LpScenario, "id" | "split">[], split: LpScenario["split"]): LpScenario[] => xs.map((x, i) => ({ ...x, id: `lp1-${split}-${i}`, split }));
  const train = tag(trainAll.slice(0, nTrain), "train");
  const valid = tag(trainAll.slice(nTrain), "valid");
  for (const s of [...train, ...valid]) {
    if (s.ts >= HOLDOUT_FROM || s.pool === HELD_OUT_POOL || s.phrasing === LP_HELD_OUT_PHRASING) throw new Error(`${s.id}: a training row from the held-out time, pool or phrasing`);
    if (lpTraceAction(s.gold.reasoning) !== s.gold.action) throw new Error(`${s.id}: trace and gold disagree`);
  }

  mkdirSync(path.join(DIR, "mlx-lp"), { recursive: true });
  writeJsonl(path.join(DIR, "scenarios-lp-v1-train.jsonl"), train);
  writeJsonl(path.join(DIR, "scenarios-lp-v1-valid.jsonl"), valid);
  const trainChat = shuffle(train, 11).map(lpChat);
  writeJsonl(path.join(DIR, "mlx-lp", "train.jsonl"), trainChat);
  writeJsonl(path.join(DIR, "mlx-lp", "valid.jsonl"), shuffle(valid, 12).map(lpChat));

  // The frozen eval needs every eval pool, so a later download can't change what it holds.
  const missing = EVAL_POOLS.filter((n) => !loaded.has(n));
  if (missing.length) {
    console.log(`eval: NOT written (${missing.join(", ")} not cached yet); rerun once they are`);
  } else {
    const evalSet = tag(generateLp(rng(Number(args["eval-seed"])), new StatePool(evalSeries, "eval"), poolOf, Number(args.eval), all), "eval");
    const text = evalSet.map((r) => JSON.stringify(r)).join("\n") + "\n";
    if (!existsSync(LP_EVAL_FILE)) {
      writeFileSync(LP_EVAL_FILE, text);
      console.log(`eval: wrote ${path.basename(LP_EVAL_FILE)}, sha256 ${createHash("sha256").update(text).digest("hex")}`);
    } else if (readFileSync(LP_EVAL_FILE, "utf8") !== text) {
      // Frozen: the cache or the generator moved. Keep the file; the scores stay comparable.
      console.log(`eval: ${path.basename(LP_EVAL_FILE)} kept as frozen; the regenerated set differs (cache refetched or generator changed)`);
    } else {
      console.log(`eval: ${path.basename(LP_EVAL_FILE)} unchanged`);
    }
    const share = (xs: LpScenario[]) => [...new Set(xs.map((x) => x.gold.action))].map((a) => `${a} ${xs.filter((x) => x.gold.action === a).length}`).join(", ");
    console.log(`eval ${evalSet.length}: ${share(evalSet)}; held-out pool ${evalSet.filter((s) => s.pool === HELD_OUT_POOL).length}, unseen phrasing ${evalSet.filter((s) => s.phrasing === LP_HELD_OUT_PHRASING).length}`);
  }

  const acts = (xs: LpScenario[]) => ["HOLD", "OPEN", "CLOSE", "REBALANCE"].map((a) => `${a[0]}${xs.filter((x) => x.gold.action === a).length}`).join(" ");
  console.log(`train ${train.length} (${acts(train)}), valid ${valid.length} (${acts(valid)})`);
  for (const f of LP_FAMILIES) console.log(`  ${f.padEnd(14)} train ${String(train.filter((s) => s.family === f).length).padStart(5)}  ${acts(train.filter((s) => s.family === f))}`);
  console.log(`  by pool: ${trainSeries.map((s) => `${s.name} ${train.filter((x) => x.pool === s.name).length}`).join(", ")}`);
  const lens = trainChat.map((c) => c.messages.reduce((n, m) => n + m.content.length, 0)).sort((a, b) => a - b);
  console.log(`chat chars: median ${lens[lens.length >> 1]}, p99 ${lens[Math.floor(lens.length * 0.99)]}, max ${lens.at(-1)} (≈ chars / 3.5 tokens)`);
  console.log(`wrote ${path.relative(process.cwd(), DIR)}/`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) main();
