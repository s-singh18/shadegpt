// Build the fine-tuning dataset from public market data:
//   1. download daily Fear & Greed (alternative.me) and SOL/ETH/NEAR closes (Binance's public
//      market-data mirror; api.binance.com refuses US IPs), cached in data/raw/
//   2. generate scenarios, split by time: training days before TRAIN_END, eval days from EVAL_START,
//      with a gap between so nothing about the eval period leaks into training
//   3. write data/scenarios-{train,valid,eval}.jsonl (the six original families),
//      data/scenarios-v4-{train,valid}.jsonl + data/scenarios-eval-v2.jsonl (the v4 families) and
//      data/scenarios-v5-{train,valid}.jsonl + data/scenarios-eval-v3.jsonl (v5: OR rules, sizing
//      to fit the limits, alternation rebuilt, the frequency fields production prompts carry) and
//      data/scenarios-v6-{train,valid}.jsonl + data/scenarios-eval-v4.jsonl (v6: sell-backs of
//      fee-shaved holdings, thresholds next to the index, the allocation cap and per-side caps at
//      the edge, down days) and data/scenarios-v7-{train,valid}.jsonl + data/scenarios-eval-v5.jsonl
//      (v7: the first trade, sell-backs from a holding well above the size, spacing under an hour,
//      ranges on one value, buys under a tight allocation cap) and data/scenarios-v8-{train,valid}.jsonl
//      + data/scenarios-eval-v6.jsonl (v8: fee-shaved sell-backs in the plain wording, exceptions
//      checked as their negation, alternation by side, the first trade at 50/50), each from its own
//      seed so the earlier eval files keep their bytes, for the eval script, and
//      data/mlx/{train,valid}.jsonl, all sets mixed, in the chat format mlx_lm.lora reads. v4's
//      alternate rows stay out of the mix: their setups biased the model toward an allocation-cap
//      block (v5 rebuilds that family). v5's stay out too: v6's sell-backs teach alternation with
//      the fee-shaved sell-back, and one wording of the sell rule beats two. From v7, v6's training
//      rows write the sell-all clause only where it applies (no rng call changes, eval-v4 keeps its
//      bytes), and rows that quote an allocation over 100% (a double violation's guardrail message)
//      stay out of the mix.
//   4. v8 resumes v6-1000, so data/mlx is a sample, not everything: every v8 family, a share of v7's
//      (its first_trade left out: v8 rebuilds it), and a replay of the rows v6-1000 learned from.
//      From v8 the sell-all clause is back on every sell-back rule (as v6-1000 trained), in v6's and
//      v7's training rows too; eval-v4 and eval-v5 keep their bytes. The v7 mix is in data/mlx-v7/.
//
// Only public market data goes in. Never add users' strategies, memory or receipts here.
//
//   pnpm --filter @shade/agent ft:build [--train 3600] [--eval 300] [--seed 7]
//     [--v4-train 3600] [--v4-eval 400] [--v4-seed 404]
//     [--v5-train 4800] [--v5-eval 380] [--v5-seed 505]
//     [--v6-train 2400] [--v6-eval 300] [--v6-seed 606]
//     [--v7-train 2400] [--v7-eval 300] [--v7-seed 707]
//     [--v8-train 2400] [--v8-eval 300] [--v8-seed 808] [--refresh]
// --train, --eval and --seed must stay at their defaults for scenarios-eval.jsonl to keep its bytes,
// and the --v4-* ones for scenarios-eval-v2.jsonl. eval-v2 is frozen: once written it is only
// checked against the regenerated set (every field but the reasoning text, whose format v5 changed).
// eval-v3, eval-v4, eval-v5 and eval-v6 are frozen byte for byte: written once, then the regenerated set must match.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { buildMessages } from "../src/llm/prompt";
import { HELD_OUT_PHRASING, type MarketDay, PHRASINGS, type Scenario, generate, rng, traceAction, trainingAnswer } from "./scenarios";
import { V4_FRAMES, V4_HELD_OUT_FRAME, generateV4 } from "./scenarios-v4";
import { V5_FRAMES, V5_HELD_OUT_FRAME, generateV5 } from "./scenarios-v5";
import { V6_FAMILIES, V6_FRAMES, V6_HELD_OUT_FRAME, generateV6 } from "./scenarios-v6";
import { V7_FAMILIES, V7_FRAMES, V7_HELD_OUT_FRAME, generateV7 } from "./scenarios-v7";
import { V8_FAMILIES, V8_FRAMES, V8_HELD_OUT_FRAME, generateV8 } from "./scenarios-v8";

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
    "v5-train": { type: "string", default: "4800" },
    "v5-eval": { type: "string", default: "380" },
    "v5-seed": { type: "string", default: "505" },
    "v6-train": { type: "string", default: "2400" },
    "v6-eval": { type: "string", default: "300" },
    "v6-seed": { type: "string", default: "606" },
    "v7-train": { type: "string", default: "2400" },
    "v7-eval": { type: "string", default: "300" },
    "v7-seed": { type: "string", default: "707" },
    "v8-train": { type: "string", default: "2400" },
    "v8-eval": { type: "string", default: "300" },
    "v8-seed": { type: "string", default: "808" },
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

/** v7: a double violation's guardrail message, "X would be 147.5% of the portfolio", taught the model to write impossible shares. */
const over100 = (s: Scenario) => [...(s.trace ?? "").matchAll(/would be ([\d.]+)% of the portfolio/g)].some((m) => Number(m[1]) > 100);

/** A trace whose verdict disagrees with the gold (display rounding at a threshold) would teach a contradiction. */
const agrees = (s: Scenario) => s.trace === undefined || traceAction(s.trace) === s.gold.action;

/**
 * eval-v2 compares v4 and later checkpoints, so it keeps its bytes: written once, then only checked.
 * The regenerated set must match it in everything scored (gold.reasoning, the trace text, may differ:
 * v5 writes percentages out as a multiplication).
 */
function freezeEvalV2(file: string, rows: unknown[]) {
  if (!existsSync(file)) return writeJsonl(file, rows);
  const scored = (x: unknown) => {
    const { gold, ...rest } = x as { gold: Record<string, unknown> };
    const { reasoning: _r, ...g } = gold;
    return JSON.stringify({ ...rest, gold: g });
  };
  const kept = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as unknown);
  if (kept.length !== rows.length || kept.some((k, i) => scored(k) !== scored(rows[i]))) {
    throw new Error(`${path.basename(file)} no longer matches what the v4 generator gives: an rng call on the v4 path changed`);
  }
}

/** eval-v3 and later compare checkpoints byte for byte: written once, then the regenerated set must match. */
function freezeExact(file: string, rows: unknown[]) {
  const text = rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
  if (!existsSync(file)) return writeFileSync(file, text);
  if (readFileSync(file, "utf8") !== text) throw new Error(`${path.basename(file)} no longer matches what its generator gives: an rng call or a trace line on its path changed`);
}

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

  // v5: its own rng too. Same time split; the last frame is eval-only.
  const r5 = rng(Number(args["v5-seed"]));
  const nTrain5 = Number(args["v5-train"]);
  const seen5 = Array.from({ length: V5_FRAMES - 1 }, (_, i) => i);
  const all5 = Array.from({ length: V5_FRAMES }, (_, i) => i);
  const train5All = generateV5(r5, trainDays, Math.round(nTrain5 * 1.05), seen5);
  const train5 = tag(train5All.slice(0, nTrain5), "train").map((s) => ({ ...s, id: `v5-${s.id}` }));
  const valid5 = tag(train5All.slice(nTrain5), "valid").map((s) => ({ ...s, id: `v5-${s.id}` }));
  const eval5 = tag(generateV5(r5, evalDays, Number(args["v5-eval"]), all5), "eval").map((s) => ({ ...s, id: `v3-${s.id}` }));

  // v6: its own rng too. Same time split; the last frame is eval-only.
  const r6 = rng(Number(args["v6-seed"]));
  const nTrain6 = Number(args["v6-train"]);
  const seen6 = Array.from({ length: V6_FRAMES - 1 }, (_, i) => i);
  const all6 = Array.from({ length: V6_FRAMES }, (_, i) => i);
  // v8: the training rows write the sell-all clause on every sell-back again (v7 wrote it only when
  // short), as v6-1000 trained on. eval-v4 was always written that way.
  const train6All = generateV6(r6, trainDays, Math.round(nTrain6 * 1.05), seen6);
  const train6 = tag(train6All.slice(0, nTrain6), "train").map((s) => ({ ...s, id: `v6-${s.id}` }));
  const valid6 = tag(train6All.slice(nTrain6), "valid").map((s) => ({ ...s, id: `v6-${s.id}` }));
  const eval6 = tag(generateV6(r6, evalDays, Number(args["v6-eval"]), all6), "eval").map((s) => ({ ...s, id: `v4-${s.id}` }));

  // v7: its own rng too. Same time split; the last frame is eval-only.
  const r7 = rng(Number(args["v7-seed"]));
  const nTrain7 = Number(args["v7-train"]);
  const seen7 = Array.from({ length: V7_FRAMES - 1 }, (_, i) => i);
  const all7 = Array.from({ length: V7_FRAMES }, (_, i) => i);
  // v8: the clause on every sell-back in the training rows; eval-v5 keeps v7's "only when short".
  const train7All = generateV7(r7, trainDays, Math.round(nTrain7 * 1.05), seen7, undefined, undefined, { allIfShortWhenShort: false });
  const train7 = tag(train7All.slice(0, nTrain7), "train").map((s) => ({ ...s, id: `v7-${s.id}` }));
  const valid7 = tag(train7All.slice(nTrain7), "valid").map((s) => ({ ...s, id: `v7-${s.id}` }));
  const eval7 = tag(generateV7(r7, evalDays, Number(args["v7-eval"]), all7), "eval").map((s) => ({ ...s, id: `v5-${s.id}` }));

  // v8: its own rng too. Same time split; the last frame is eval-only.
  const r8 = rng(Number(args["v8-seed"]));
  const nTrain8 = Number(args["v8-train"]);
  const seen8 = Array.from({ length: V8_FRAMES - 1 }, (_, i) => i);
  const all8 = Array.from({ length: V8_FRAMES }, (_, i) => i);
  const train8All = generateV8(r8, trainDays, Math.round(nTrain8 * 1.05), seen8);
  const train8 = tag(train8All.slice(0, nTrain8), "train").map((s) => ({ ...s, id: `v8-${s.id}` }));
  const valid8 = tag(train8All.slice(nTrain8), "valid").map((s) => ({ ...s, id: `v8-${s.id}` }));
  const eval8 = tag(generateV8(r8, evalDays, Number(args["v8-eval"]), all8), "eval").map((s) => ({ ...s, id: `v6-${s.id}` }));

  mkdirSync(path.join(DIR, "mlx"), { recursive: true });
  writeJsonl(path.join(DIR, "scenarios-train.jsonl"), stripTrace(train));
  writeJsonl(path.join(DIR, "scenarios-valid.jsonl"), stripTrace(valid));
  writeJsonl(path.join(DIR, "scenarios-eval.jsonl"), stripTrace(evalSet));
  writeJsonl(path.join(DIR, "scenarios-v4-train.jsonl"), stripTrace(train4));
  writeJsonl(path.join(DIR, "scenarios-v4-valid.jsonl"), stripTrace(valid4));
  freezeEvalV2(path.join(DIR, "scenarios-eval-v2.jsonl"), stripTrace(eval4));
  writeJsonl(path.join(DIR, "scenarios-v5-train.jsonl"), stripTrace(train5));
  writeJsonl(path.join(DIR, "scenarios-v5-valid.jsonl"), stripTrace(valid5));
  freezeExact(path.join(DIR, "scenarios-eval-v3.jsonl"), stripTrace(eval5));
  writeJsonl(path.join(DIR, "scenarios-v6-train.jsonl"), stripTrace(train6));
  writeJsonl(path.join(DIR, "scenarios-v6-valid.jsonl"), stripTrace(valid6));
  freezeExact(path.join(DIR, "scenarios-eval-v4.jsonl"), stripTrace(eval6));
  writeJsonl(path.join(DIR, "scenarios-v7-train.jsonl"), stripTrace(train7));
  writeJsonl(path.join(DIR, "scenarios-v7-valid.jsonl"), stripTrace(valid7));
  freezeExact(path.join(DIR, "scenarios-eval-v5.jsonl"), stripTrace(eval7));
  writeJsonl(path.join(DIR, "scenarios-v8-train.jsonl"), stripTrace(train8));
  writeJsonl(path.join(DIR, "scenarios-v8-valid.jsonl"), stripTrace(valid8));
  freezeExact(path.join(DIR, "scenarios-eval-v6.jsonl"), stripTrace(eval8));
  // Both sets in one shuffled file (a separate rng, so the scenarios above don't move).
  const mix = (xs: Scenario[], seed: number) => {
    const rs = rng(seed);
    const out = xs.filter((s) => agrees(s) && !over100(s)).map(chat);
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(rs() * (i + 1));
      [out[i], out[j]] = [out[j]!, out[i]!];
    }
    return out;
  };
  const noAlternate = (xs: Scenario[]) => xs.filter((s) => s.family !== "alternate");
  // v8 resumes v6-1000: a random sample of each earlier set (its own rng, so nothing above moves).
  const rt = rng(8);
  const usable = (s: Scenario) => agrees(s) && !over100(s);
  const take = (xs: Scenario[], n: number) => {
    const ok = xs.filter(usable);
    for (let i = ok.length - 1; i > 0; i--) {
      const j = Math.floor(rt() * (i + 1));
      [ok[i], ok[j]] = [ok[j]!, ok[i]!];
    }
    return ok.slice(0, n);
  };
  const v7Of = (xs: Scenario[], f: string) => xs.filter((s) => s.family === f);
  const SHARE = { orig: 500, v4: 400, v5: 600, v6: 500, range: 400, spacing_min: 300, cap_tight: 300, sellback_big: 200 };
  const trainMix = [
    ...train8,
    ...take(v7Of(train7, "range"), SHARE.range), ...take(v7Of(train7, "spacing_min"), SHARE.spacing_min),
    ...take(v7Of(train7, "cap_tight"), SHARE.cap_tight), ...take(v7Of(train7, "sellback_big"), SHARE.sellback_big),
    ...take(train, SHARE.orig), ...take(noAlternate(train4), SHARE.v4), ...take(noAlternate(train5), SHARE.v5), ...take(train6, SHARE.v6),
  ];
  // Valid: the v8 rows, and a tenth of each replay share.
  const tenth = (n: number) => Math.round(n / 10);
  const validMix = [
    ...valid8,
    ...take([...valid7].filter((s) => s.family !== "first_trade"), tenth(SHARE.range + SHARE.spacing_min + SHARE.cap_tight + SHARE.sellback_big)),
    ...take(valid, tenth(SHARE.orig)), ...take(noAlternate(valid4), tenth(SHARE.v4)), ...take(noAlternate(valid5), tenth(SHARE.v5)), ...take(valid6, tenth(SHARE.v6)),
  ];
  writeJsonl(path.join(DIR, "mlx", "train.jsonl"), mix(trainMix, 1));
  writeJsonl(path.join(DIR, "mlx", "valid.jsonl"), mix(validMix, 2));
  const disagree = [train, valid, evalSet, train4, eval4, train5, eval5, train6, eval6, train7, eval7, train8, eval8].map((xs) => xs.filter((s) => !agrees(s)).length);
  console.log(`trace disagrees with gold: train ${disagree[0]}, valid ${disagree[1]}, eval ${disagree[2]}, v4 train ${disagree[3]}, v4 eval ${disagree[4]}, v5 train ${disagree[5]}, v5 eval ${disagree[6]}, v6 train ${disagree[7]}, v6 eval ${disagree[8]}, v7 train ${disagree[9]}, v7 eval ${disagree[10]}, v8 train ${disagree[11]}, v8 eval ${disagree[12]} (dropped from the mlx files)`);
  const o100 = (xs: Scenario[]) => xs.filter(over100).length;
  console.log(`quote an allocation over 100% (left out of the mlx files): train ${o100(train)}, v4 ${o100(noAlternate(train4))}, v5 ${o100(noAlternate(train5))}, v6 ${o100(train6)}, v7 ${o100(train7)}, v8 ${o100(train8)}`);

  const share = (xs: Scenario[]) => `${xs.length} (${Math.round((100 * xs.filter((x) => x.gold.action === "SWAP").length) / Math.max(1, xs.length))}% SWAP)`;
  console.log(`market days: ${days.length} (${days[0]?.date} → ${days.at(-1)?.date}); train ${trainDays.length} before ${TRAIN_END}, eval ${evalDays.length} from ${EVAL_START}`);
  console.log(`train ${share(train)}, valid ${share(valid)}, eval ${share(evalSet)}; eval phrasing ${HELD_OUT_PHRASING} is unseen in training`);
  console.log(`v4 train ${share(train4)}, valid ${share(valid4)}, eval-v2 ${share(eval4)}; eval-v2 frame ${V4_HELD_OUT_FRAME} is unseen in training`);
  const freq = (xs: Scenario[]) => `${Math.round((100 * xs.filter((x) => x.input.levers.maxTradesPerDay !== undefined).length) / Math.max(1, xs.length))}%`;
  console.log(`v5 train ${share(train5)}, valid ${share(valid5)}, eval-v3 ${share(eval5)}; ${freq(train5)} of v5 train with the frequency fields; eval-v3 frame ${V5_HELD_OUT_FRAME} is unseen in training`);
  console.log(`v6 train ${share(train6)}, valid ${share(valid6)}, eval-v4 ${share(eval6)}; ${freq(train6)} of v6 train with the frequency fields; eval-v4 frame ${V6_HELD_OUT_FRAME} is unseen in training`);
  console.log(`v6 train by family: ${V6_FAMILIES.map((f) => `${f} ${share(train6.filter((s) => s.family === f))}`).join(", ")}`);
  console.log(`v7 train ${share(train7)}, valid ${share(valid7)}, eval-v5 ${share(eval7)}; ${freq(train7)} of v7 train with the frequency fields; eval-v5 frame ${V7_HELD_OUT_FRAME} is unseen in training`);
  console.log(`v7 train by family: ${V7_FAMILIES.map((f) => `${f} ${share(train7.filter((s) => s.family === f))}`).join(", ")}`);
  console.log(`v8 train ${share(train8)}, valid ${share(valid8)}, eval-v6 ${share(eval8)}; ${freq(train8)} of v8 train with the frequency fields; eval-v6 frame ${V8_HELD_OUT_FRAME} is unseen in training`);
  console.log(`v8 train by family: ${V8_FAMILIES.map((f) => `${f} ${share(train8.filter((s) => s.family === f))}`).join(", ")}`);
  const kept = trainMix.filter(usable);
  const by = (p: string) => kept.filter((s) => s.id.startsWith(p)).length;
  console.log(`mlx train (v8 mix): ${kept.length} rows of ${trainMix.length}: v8 ${by("v8-")}, v7 ${by("v7-")}, v6 ${by("v6-")}, v5 ${by("v5-")}, v4 ${by("v4-")}, original ${by("train-")}; ${freq(kept)} with the frequency fields; mlx valid ${validMix.filter(usable).length}`);
  console.log(`wrote ${path.relative(process.cwd(), DIR)}/`);
}

await main();
