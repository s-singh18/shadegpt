"use client";
// The pool page's chart area. Two series, both from data we already have and no indexer:
//   Share value  the pool's value per share, from the on-chain hourly NAV ring (32 points).
//   SOL price    Pyth's SOL/USD, sampled by this tab while the page is open. There is no price history
//                before that: candles need an OHLC source, and arrive with the TradingView chart.
// LineChart takes engine-neutral props (a {t, v} series and reference lines), so a TradingView
// (lightweight-charts) component can take its place in this slot without touching the page.
import type { NavPoint } from "@shade/shared/shadePool";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { PoolSnapshot } from "@/lib/client/shadePool";
import { cx, fmtUnits } from "../ui";

export interface Point {
  /** Unix seconds. */
  t: number;
  v: number;
}

export interface RefLine {
  v: number;
  label: string;
}

/** Maps a domain onto a pixel range. A flat domain maps to the middle of the range. */
export function scale(d0: number, d1: number, r0: number, r1: number): (x: number) => number {
  return (x) => (d1 === d0 ? (r0 + r1) / 2 : r0 + ((x - d0) / (d1 - d0)) * (r1 - r0));
}

export function navSeries(nav: NavPoint[]): Point[] {
  return nav.map((p) => ({ t: Number(p.ts), v: Number(p.shareValueE9) / 1e9 }));
}

// ── SOL price, sampled while the page is open ──
// Kept at module level so it survives switching tabs or pages within one visit.

const TRAIL_MAX = 720;
let trail: Point[] = [];
const listeners = new Set<() => void>();

function recordPrice(p: Point) {
  const last = trail[trail.length - 1];
  if (last && last.t >= p.t) return;
  trail = [...trail, p].slice(-TRAIL_MAX);
  listeners.forEach((l) => l());
}

function usePriceTrail(pool: PoolSnapshot | null | undefined): Point[] {
  const pyth = pool?.pyth;
  useEffect(() => {
    if (pyth && pyth.price > 0n) recordPrice({ t: pyth.publishTime, v: Number(pyth.price) / 1e6 });
  }, [pyth]);
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => trail,
    () => trail,
  );
}

// ── the chart ──

const PAD = { top: 12, right: 64, bottom: 24, left: 8 };

const timeLabel = (t: number, span: number) =>
  new Date(t * 1000).toLocaleString("en-US", span > 2 * 86400 ? { month: "short", day: "numeric" } : { hour: "2-digit", minute: "2-digit", hour12: false });

/** A responsive line chart with a hover crosshair. Pure SVG: no chart library. */
export function LineChart({
  series,
  refLines = [],
  height = 280,
  format,
  label,
}: {
  series: Point[];
  refLines?: RefLine[];
  height?: number;
  format: (v: number) => string;
  label: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(640);
  const [hover, setHover] = useState<number | null>(null);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => e && setWidth(Math.max(240, Math.round(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const vs = [...series.map((p) => p.v), ...refLines.map((r) => r.v)];
  let [vMin, vMax] = [Math.min(...vs), Math.max(...vs)];
  const padV = (vMax - vMin) * 0.12 || Math.abs(vMax) * 0.002 || 1;
  [vMin, vMax] = [vMin - padV, vMax + padV];
  const [tMin, tMax] = [series[0]!.t, series[series.length - 1]!.t];
  const x = scale(tMin, tMax, PAD.left, width - PAD.right);
  const y = scale(vMin, vMax, height - PAD.bottom, PAD.top);
  const d = series.map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join(" ");
  const area = `${d} L${x(tMax).toFixed(1)},${height - PAD.bottom} L${x(tMin).toFixed(1)},${height - PAD.bottom} Z`;
  const up = series[series.length - 1]!.v >= series[0]!.v;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => vMin + (vMax - vMin) * f);
  const tTicks = series.length > 1 ? [0, 0.5, 1].map((f) => tMin + (tMax - tMin) * f) : [tMin];
  const h = hover !== null ? series[hover] : null;

  function onMove(e: React.PointerEvent<SVGSVGElement>) {
    const px = e.clientX - e.currentTarget.getBoundingClientRect().left;
    let best = 0;
    for (let i = 1; i < series.length; i++) if (Math.abs(x(series[i]!.t) - px) < Math.abs(x(series[best]!.t) - px)) best = i;
    setHover(best);
  }

  return (
    <div ref={box} className="relative w-full">
      <svg
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={label}
        className="block touch-none select-none"
        onPointerMove={onMove}
        onPointerLeave={() => setHover(null)}
      >
        <defs>
          <linearGradient id="pool-chart-fill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="currentColor" stopOpacity="0.25" />
            <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
        </defs>
        {ticks.map((v) => (
          <g key={v}>
            <line x1={PAD.left} x2={width - PAD.right} y1={y(v)} y2={y(v)} className="stroke-line" strokeDasharray="2 4" />
            <text x={width - PAD.right + 6} y={y(v) + 3} className="fill-faint font-mono text-[10px]">
              {format(v)}
            </text>
          </g>
        ))}
        {tTicks.map((t, i) => (
          <text
            key={t}
            x={x(t)}
            y={height - 6}
            textAnchor={i === 0 ? "start" : i === tTicks.length - 1 ? "end" : "middle"}
            className="fill-faint font-mono text-[10px]"
          >
            {timeLabel(t, tMax - tMin)}
          </text>
        ))}
        {series.length > 1 ? (
          <g className={up ? "text-good" : "text-bad"}>
            <path d={area} fill="url(#pool-chart-fill)" />
            <path d={d} fill="none" strokeWidth={1.75} stroke="currentColor" />
          </g>
        ) : (
          <circle cx={x(tMin)} cy={y(series[0]!.v)} r={3} className="fill-good" />
        )}
        {refLines.map((r) => (
          <g key={r.label}>
            <line x1={PAD.left} x2={width - PAD.right} y1={y(r.v)} y2={y(r.v)} className="stroke-accent" strokeDasharray="5 4" />
            <rect x={width - PAD.right + 2} y={y(r.v) - 8} width={PAD.right - 4} height={16} rx={2} className="fill-accent" />
            <text x={width - PAD.right + 6} y={y(r.v) + 3} className="fill-ink font-mono text-[10px] font-semibold">
              {format(r.v)}
            </text>
          </g>
        ))}
        {h && (
          <g>
            <line x1={x(h.t)} x2={x(h.t)} y1={PAD.top} y2={height - PAD.bottom} className="stroke-dim" strokeDasharray="3 3" />
            <circle cx={x(h.t)} cy={y(h.v)} r={3.5} className="fill-text" />
          </g>
        )}
      </svg>
      {h && (
        <div
          className="pointer-events-none absolute top-1 rounded-sm border border-line-bright bg-panel px-2 py-1 font-mono text-xs shadow-lg"
          style={{ left: Math.min(Math.max(0, x(h.t) - 70), width - PAD.right - 140) }}
        >
          <span className="text-text">{format(h.v)}</span> <span className="text-faint">{new Date(h.t * 1000).toLocaleString()}</span>
        </div>
      )}
    </div>
  );
}

type Mode = "share" | "price";

export function PoolChart({ pool }: { pool: PoolSnapshot }) {
  const [mode, setMode] = useState<Mode>("share");
  const prices = usePriceTrail(pool);
  const s = pool.state;
  const nav = s ? navSeries(s.nav) : [];
  const poolPrice = s ? Number(s.price) / 1e6 : 0;

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex gap-1 rounded-sm border border-line bg-panel-2/60 p-0.5" role="group" aria-label="Chart series">
          {(
            [
              ["share", "Share value"],
              ["price", "SOL price"],
            ] as const
          ).map(([m, l]) => (
            <button
              key={m}
              type="button"
              aria-pressed={mode === m}
              onClick={() => setMode(m)}
              className={cx("rounded-sm px-2.5 py-1 text-xs transition", mode === m ? "bg-accent/15 font-semibold text-accent" : "text-dim hover:text-text")}
            >
              {l}
            </button>
          ))}
        </div>
        <p className="font-mono text-xs text-faint">{mode === "share" ? "On chain, hourly at settle" : "Pyth SOL/USD, sampled since you opened this page"}</p>
      </div>
      {mode === "share" ? (
        nav.length < 2 ? (
          <Empty>History starts after a few hourly settles. Share value began at 1.0000.</Empty>
        ) : (
          <LineChart series={nav} format={(v) => v.toFixed(4)} label={`Share value over the last ${Math.round((nav[nav.length - 1]!.t - nav[0]!.t) / 3600)} hours`} />
        )
      ) : prices.length === 0 ? (
        <Empty>Waiting for the first Pyth price…</Empty>
      ) : (
        <LineChart
          series={prices}
          refLines={poolPrice > 0 ? [{ v: poolPrice, label: "Pool's stored price" }] : []}
          format={(v) => `$${fmtUnits(v)}`}
          label="SOL price since this page opened"
        />
      )}
      <p className="mt-2 text-xs text-faint">
        {mode === "share"
          ? "Value per share of the pool's liquidity. It rises with the fee, and moves with SOL's price and with what traders win or lose against the pool."
          : "The dashed line is the price the pool last stored. Full price history and candles come with the TradingView chart."}
      </p>
    </div>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <div className="flex h-[220px] items-center justify-center rounded-sm border border-dashed border-line px-6 text-center text-sm text-faint">{children}</div>;
}
