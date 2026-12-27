// CLI for the agent load benchmark (see loadBench.ts for what it measures and how).
//
//   pnpm bench:load                                   # 100,1000 strategies, both modes
//   pnpm bench:load --strategies 100,500,1000,5000 --mode worst
//   pnpm bench:load --interval 1 --llm-ms 8000        # 1-minute evaluations, a slower model
//   pnpm bench:load --scale 0.02 --progress           # finer timing, per-tick output
//   pnpm bench:load --concurrency 1,8,32              # compare TICK_CONCURRENCY settings
//   pnpm bench:load --legacy                          # per-account balance reads, full work fetches
//
// Writes the full per-tick record to agent/bench/runs/load-<timestamp>.json (gitignored).
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { type BenchMode, type BenchResult, runLoadBench } from "./loadBench";

const { values: a } = parseArgs({
  options: {
    strategies: { type: "string", default: "100,1000" },
    mode: { type: "string", default: "worst,calm" },
    interval: { type: "string", default: "15" },
    "measure-ticks": { type: "string" },
    "tick-seconds": { type: "string", default: "60" },
    "llm-ms": { type: "string", default: "6000" },
    "rpc-ms": { type: "string", default: "150" },
    "signals-ms": { type: "string", default: "100" },
    "exec-ms": { type: "string", default: "800" },
    "swap-rate": { type: "string", default: "0.05" },
    concurrency: { type: "string", default: "1" },
    scale: { type: "string", default: "0.05" },
    seed: { type: "string", default: "1" },
    legacy: { type: "boolean", default: false },
    progress: { type: "boolean", default: false },
  },
});

const num = (k: keyof typeof a) => Number(a[k]);
const counts = a.strategies!.split(",").map(Number);
const modes = a.mode!.split(",") as BenchMode[];
const concs = a.concurrency!.split(",").map(Number);
for (const m of modes)
  if (m !== "worst" && m !== "calm")
    throw new Error(`--mode: worst or calm, got ${m}`);

const s = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
const results: BenchResult[] = [];
console.log(
  `tick ${a["tick-seconds"]}s · interval ${a.interval} min · LLM ${a["llm-ms"]} ms · RPC ${a["rpc-ms"]} ms · signals ${a["signals-ms"]} ms · exec ${a["exec-ms"]} ms · swap rate ${a["swap-rate"]} · scale ${a.scale}${a.legacy ? " · LEGACY (unbatched balances, full work)" : ""}\n`,
);
console.log(
  "mode   conc  strategies  LLM/tick  RPC/tick  CPU/tick  avg tick  p95 tick  max tick  work KB  results KB  RSS MB  fits",
);
for (const mode of modes) {
  for (const conc of concs) {
    for (const n of counts) {
      const t0 = Date.now();
      const r = await runLoadBench({
        strategies: n,
        mode,
        intervalMin: num("interval"),
        measureTicks: a["measure-ticks"] ? num("measure-ticks") : undefined,
        tickSeconds: num("tick-seconds"),
        llmMs: num("llm-ms"),
        rpcMs: num("rpc-ms"),
        signalsMs: num("signals-ms"),
        execMs: num("exec-ms"),
        swapRate: num("swap-rate"),
        scale: num("scale"),
        seed: num("seed"),
        concurrency: conc,
        legacy: a.legacy,
        onTick: a.progress
          ? (t) =>
              console.error(
                `  ${mode} n=${n} t${t.index} ${t.phase} strategies=${t.strategies} llm=${t.calls.llm} projected=${s(t.projectedMs)} (wall ${s(t.wallMs)})`,
              )
          : undefined,
      });
      results.push(r);
      const m = r.measured;
      console.log(
        [
          mode.padEnd(6),
          String(conc).padStart(4),
          String(n).padStart(10),
          m.avgLlmCalls.toFixed(0).padStart(9),
          m.avgBalanceReads.toFixed(0).padStart(9),
          `${m.avgCpuMs.toFixed(0)}ms`.padStart(9),
          s(m.avgProjectedMs).padStart(9),
          s(m.p95ProjectedMs).padStart(9),
          s(m.maxProjectedMs).padStart(9),
          m.avgWorkKb.toFixed(0).padStart(8),
          m.avgResultsKb.toFixed(0).padStart(11),
          r.rssMb.toFixed(0).padStart(7),
          (m.fits ? "yes" : "NO").padStart(5),
          `   (ran in ${s(Date.now() - t0)})`,
        ].join(" "),
      );
    }
  }
}

const dir = path.join(import.meta.dirname, "runs");
mkdirSync(dir, { recursive: true });
const file = path.join(
  dir,
  `load-${new Date().toISOString().replace(/[:.]/g, "-")}.json`,
);
writeFileSync(file, JSON.stringify(results, null, 2));
console.log(
  `\nProjected times are production estimates: measured CPU plus scaled-up simulated I/O. "fits" = every measured tick within the tick interval.`,
);
console.log(`wrote ${path.relative(process.cwd(), file)}`);
