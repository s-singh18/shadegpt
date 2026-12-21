// Build the fine-tuning dataset from public market data:
//   1. download daily Fear & Greed (alternative.me) and SOL/ETH/NEAR closes (Binance's public
//      market-data mirror; api.binance.com refuses US IPs), cached in data/raw/
//   2. generate scenarios, split by time: training days before TRAIN_END, eval days from EVAL_START,
//      with a gap between so nothing about the eval period leaks into training
//   3. write data/scenarios-{train,valid,eval}.jsonl (the six original families) and
//      data/scenarios-v4-{train,valid}.jsonl + data/scenarios-eval-v2.jsonl (the v4 families, from
//      their own seed so the original eval file keeps its bytes), for the eval script, and
//      data/mlx/{train,valid}.jsonl, both sets mixed, in the chat format mlx_lm.lora reads.
//
// Only public market data goes in. Never add users' strategies, memory or receipts here.
//
//   pnpm --filter @shade/agent ft:build [--train 3600] [--eval 300] [--seed 7]
//     [--v4-train 3600] [--v4-eval 400] [--v4-seed 404] [--refresh]
// --train, --eval and --seed must stay at their defaults for scenarios-eval.jsonl to keep its bytes.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { buildMessages } from "../src/llm/prompt";
import { HELD_OUT_PHRASING, type MarketDay, PHRASINGS, type Scenario, generate, rng, traceAction, trainingAnswer } from "./scenarios";
import { V4_FRAMES, V4_HELD_OUT_FRAME, generateV4 } from "./scenarios-v4";

const TRAIN_END = "2025-01-01";
const EVAL_START = "2025-07-01";
const DIR = path.join(import.meta.dirname, "data");
const RAW = path.join(DIR, "raw");

const { values: args } = parseArgs({
  options: {
    train: { type: "string", default: "3600" },
    eval: { type: "string", default: "300" },
    seed: { type: "string", default: "7" },
    "v4-train": { type: "string", default: "3600" },
    "v4-eval": { type: "string", default: "400" },
    "v4-seed": { type: "string", default: "404" },
    refresh: { type: "boolean", default: false },
  },
});

async function cached<T>(name: string, fetcher: () => Promise<T>): Promise<T> {
  const file = path.join(RAW, name);
  if (!args.refresh && existsSync(file)) return JSON.parse(readFileSync(file, "utf8")) as T;
  const data = await fetcher();
  writeFileSync(file, JSON.stringify(data));
  return data;
}

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return (await res.json()) as T;
}

type Kline = [number, string, string, string, string, ...unknown[]];

/** Every daily close for a symbol, paging 1000 candles at a time. */
async function closes(symbol: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  let start = 0;
  for (;;) {
    const page = await getJson<Kline[]>(`https://data-api.binance.vision/api/v3/klines?symbol=${symbol}&interval=1d&startTime=${start}&limit=1000`);
    for (const k of page) out[new Date(k[0]).toISOString().slice(0, 10)] = Number(k[4]);
    if (page.length < 1000) return out;
    start = page.at(-1)![0] + 1;
  }
}

async function marketDays(): Promise<MarketDay[]> {
  mkdirSync(RAW, { recursive: true });
  const fng = await cached("fng.json", () => getJson<{ data: { value: string; value_classification: string; timestamp: string }[] }>("https://api.alternative.me/fng/?limit=0&format=json"));
  const px = {
    SOL: await cached("SOLUSDT.json", () => closes("SOLUSDT")),
    ETH: await cached("ETHUSDT.json", () => closes("ETHUSDT")),
    NEAR: await cached("NEARUSDT.json", () => closes("NEARUSDT")),
  };
  const byDate = new Map(fng.data.map((d) => [new Date(Number(d.timestamp) * 1000).toISOString().slice(0, 10), d]));
  const days: MarketDay[] = [];
  for (const [date, d] of byDate) {
    const prev = byDate.get(new Date(Date.parse(date) - 86_400_000).toISOString().slice(0, 10));
    const sol = px.SOL[date], eth = px.ETH[date], near = px.NEAR[date];
    if (!prev || !sol || !eth || !near) continue;
    days.push({ date, t: Date.parse(date), fg: Number(d.value), fgPrev: Number(prev.value), fgClass: d.value_classification, px: { SOL: sol, ETH: eth, NEAR: near } });
  }
  return days.sort((a, b) => a.t - b.t);
}

function writeJsonl(file: string, rows: unknown[]) {
  writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

/** The chat example mlx_lm.lora trains on: the agent's exact prompt, then the gold decision. */
const chat = (s: Scenario) => ({ messages: [...buildMessages(s.input), { role: "assistant", content: trainingAnswer(s) }] });

/** Scenario files keep their pre-v3 shape: the trace exists only in the training answers. */
const stripTrace = (xs: Scenario[]) => xs.map(({ trace: _trace, ...rest }) => rest);

/** A trace whose verdict disagrees with the gold (display rounding at a threshold) would teach a contradiction. */
const agrees = (s: Scenario) => s.trace === undefined || traceAction(s.trace) === s.gold.action;

async function main() {
  const days = await marketDays();
  const trainDays = days.filter((d) => d.date < TRAIN_END);
  const evalDays = days.filter((d) => d.date >= EVAL_START);
  const r = rng(Number(args.seed));
  const seen = Array.from({ length: PHRASINGS - 1 }, (_, i) => i);
  const all = Array.from({ length: PHRASINGS }, (_, i) => i);

  const nTrain = Number(args.train);
  const trainAll = generate(r, trainDays, Math.round(nTrain * 1.05), seen);
  const nValid = trainAll.length - nTrain;
  const tag = <T extends Omit<Scenario, "id" | "split">>(xs: T[], split: Scenario["split"]): Scenario[] => xs.map((x, i) => ({ ...x, id: `${split}-${i}`, split }));
  const train = tag(trainAll.slice(0, nTrain), "train");
  const valid = tag(trainAll.slice(nTrain), "valid");
  // Eval: every phrasing, including the one training never sees.
  const evalSet = tag(generate(r, evalDays, Number(args.eval), all), "eval");

  // v4: its own rng, so nothing above changes. Same time split; the last frame is eval-only.
  const r4 = rng(Number(args["v4-seed"]));
  const nTrain4 = Number(args["v4-train"]);
  const seen4 = Array.from({ length: V4_FRAMES - 1 }, (_, i) => i);
  const all4 = Array.from({ length: V4_FRAMES }, (_, i) => i);
  const train4All = generateV4(r4, trainDays, Math.round(nTrain4 * 1.05), seen4);
  const train4 = tag(train4All.slice(0, nTrain4), "train").map((s) => ({ ...s, id: `v4-${s.id}` }));
  const valid4 = tag(train4All.slice(nTrain4), "valid").map((s) => ({ ...s, id: `v4-${s.id}` }));
  const eval4 = tag(generateV4(r4, evalDays, Number(args["v4-eval"]), all4), "eval").map((s) => ({ ...s, id: `v2-${s.id}` }));

  mkdirSync(path.join(DIR, "mlx"), { recursive: true });
  writeJsonl(path.join(DIR, "scenarios-train.jsonl"), stripTrace(train));
  writeJsonl(path.join(DIR, "scenarios-valid.jsonl"), stripTrace(valid));
  writeJsonl(path.join(DIR, "scenarios-eval.jsonl"), stripTrace(evalSet));
  writeJsonl(path.join(DIR, "scenarios-v4-train.jsonl"), stripTrace(train4));
  writeJsonl(path.join(DIR, "scenarios-v4-valid.jsonl"), stripTrace(valid4));
  writeJsonl(path.join(DIR, "scenarios-eval-v2.jsonl"), stripTrace(eval4));
  // Both sets in one shuffled file (a separate rng, so the scenarios above don't move).
  const mix = (xs: Scenario[], seed: number) => {
    const rs = rng(seed);
    const out = xs.filter(agrees).map(chat);
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(rs() * (i + 1));
      [out[i], out[j]] = [out[j]!, out[i]!];
    }
    return out;
  };
  writeJsonl(path.join(DIR, "mlx", "train.jsonl"), mix([...train, ...train4], 1));
  writeJsonl(path.join(DIR, "mlx", "valid.jsonl"), mix([...valid, ...valid4], 2));
  const disagree = [train, valid, evalSet, train4, eval4].map((xs) => xs.filter((s) => !agrees(s)).length);
  console.log(`trace disagrees with gold: train ${disagree[0]}, valid ${disagree[1]}, eval ${disagree[2]}, v4 train ${disagree[3]}, v4 eval ${disagree[4]} (dropped from the mlx files)`);

  const share = (xs: Scenario[]) => `${xs.length} (${Math.round((100 * xs.filter((x) => x.gold.action === "SWAP").length) / Math.max(1, xs.length))}% SWAP)`;
  console.log(`market days: ${days.length} (${days[0]?.date} → ${days.at(-1)?.date}); train ${trainDays.length} before ${TRAIN_END}, eval ${evalDays.length} from ${EVAL_START}`);
  console.log(`train ${share(train)}, valid ${share(valid)}, eval ${share(evalSet)}; eval phrasing ${HELD_OUT_PHRASING} is unseen in training`);
  console.log(`v4 train ${share(train4)}, valid ${share(valid4)}, eval-v2 ${share(eval4)}; eval-v2 frame ${V4_HELD_OUT_FRAME} is unseen in training`);
  console.log(`wrote ${path.relative(process.cwd(), DIR)}/`);
}

await main();
