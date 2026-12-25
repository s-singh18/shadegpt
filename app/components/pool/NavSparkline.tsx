"use client";
// The reserve's share value over the pool's on-chain history (an hourly ring of 32 points), drawn
// without an indexer. Flat or missing until the pool has settled across a few hours.
import type { NavPoint } from "@shade/shared/shadePool";

export function NavSparkline({ nav, width = 240, height = 48 }: { nav: NavPoint[]; width?: number; height?: number }) {
  if (nav.length < 2) return <p className="font-mono text-xs text-faint">Share-value history starts after a few hourly settles.</p>;
  const vs = nav.map((p) => Number(p.shareValueE9));
  const ts = nav.map((p) => Number(p.ts));
  const [vMin, vMax] = [Math.min(...vs), Math.max(...vs)];
  const [tMin, tMax] = [ts[0]!, ts[ts.length - 1]!];
  const x = (t: number) => (tMax === tMin ? 0 : ((t - tMin) / (tMax - tMin)) * (width - 2) + 1);
  const y = (v: number) => (vMax === vMin ? height / 2 : height - 1 - ((v - vMin) / (vMax - vMin)) * (height - 2));
  const d = nav.map((_, i) => `${i ? "L" : "M"}${x(ts[i]!).toFixed(1)},${y(vs[i]!).toFixed(1)}`).join(" ");
  const up = vs[vs.length - 1]! >= vs[0]!;
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`Share value over the last ${Math.round((tMax - tMin) / 3600)} hours`}>
      <path d={d} fill="none" strokeWidth={1.5} className={up ? "stroke-good" : "stroke-bad"} />
    </svg>
  );
}
