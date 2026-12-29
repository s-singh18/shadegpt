"use client";
// Candles with your own entry and liquidation lines. The lines are drawn here, in the browser, from
// values nobody else gets. Rising candles are hollow and falling ones filled, so direction never
// rests on color alone. Pure SVG, like the pool's chart: no chart library, nothing loaded from outside.
import { useEffect, useRef, useState } from "react";
import { type Candle, fmtPrice } from "@/lib/perps/markets";
import { scale } from "../pool/PoolChart";
import { cx } from "../ui";

export interface PriceLine {
  id: string;
  v: number;
  label: string;
  tone: "entry" | "liq" | "last";
}

const PAD = { top: 14, right: 74, bottom: 24, left: 6 };
const STROKE = { entry: "stroke-cyan", liq: "stroke-warn", last: "stroke-dim" } as const;
const TAG = { entry: "fill-cyan", liq: "fill-warn", last: "fill-text" } as const;

export function CandleChart({ candles, lines, height = 380, label }: { candles: Candle[]; lines: PriceLine[]; height?: number; label: string }) {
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

  // Fewer candles on a narrow screen, so each keeps a readable body.
  const shown = candles.slice(-Math.max(30, Math.floor((width - PAD.left - PAD.right) / 6)));
  const [lo, hi] = [Math.min(...shown.map((c) => c.l)), Math.max(...shown.map((c) => c.h))];
  const range = hi - lo || hi * 0.002;
  // A line close to the candles stretches the scale. One far away (a 1.1x liquidation) is pinned to
  // the edge with an arrow, or it would flatten the candles.
  const near = lines.filter((l) => l.v > lo - range * 0.6 && l.v < hi + range * 0.6).map((l) => l.v);
  const [vMin, vMax] = [Math.min(lo, ...near) - range * 0.06, Math.max(hi, ...near) + range * 0.06];
  const y = scale(vMin, vMax, height - PAD.bottom, PAD.top);
  const step = (width - PAD.left - PAD.right) / shown.length;
  const x = (i: number) => PAD.left + step * (i + 0.5);
  const body = Math.max(2, Math.min(9, step - 2));
  const daily = shown.length > 1 && shown[shown.length - 1]!.t - shown[0]!.t > 2 * 86_400;
  const time = (t: number) => new Date(t * 1000).toLocaleString("en-US", daily ? { month: "short", day: "numeric" } : { hour: "2-digit", minute: "2-digit", hour12: false });
  const h = hover !== null ? shown[hover] : undefined;

  // Tags that would overlap are pushed apart, top to bottom.
  const tags = lines
    .map((l) => {
      const off = l.v > vMax ? "above" : l.v < vMin ? "below" : null;
      return { ...l, off, at: off === "above" ? PAD.top : off === "below" ? height - PAD.bottom : y(l.v), tagY: 0 };
    })
    .sort((a, b) => a.at - b.at);
  tags.forEach((t, i) => (t.tagY = Math.max(t.at, i ? tags[i - 1]!.tagY + 17 : 0)));
  const overflow = tags.length ? tags[tags.length - 1]!.tagY - (height - 8) : 0;
  if (overflow > 0) tags.forEach((t) => (t.tagY -= overflow));

  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const px = e.clientX - e.currentTarget.getBoundingClientRect().left;
    setHover(Math.max(0, Math.min(shown.length - 1, Math.floor((px - PAD.left) / step))));
  };

  return (
    <div ref={box} className="relative w-full" data-testid="candle-chart">
      <svg
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={label}
        className="block touch-pan-y select-none"
        onPointerMove={onMove}
        onPointerLeave={() => setHover(null)}
      >
        {[0.1, 0.3, 0.5, 0.7, 0.9].map((f) => {
          const v = vMin + (vMax - vMin) * f;
          return (
            <g key={f}>
              <line x1={PAD.left} x2={width - PAD.right} y1={y(v)} y2={y(v)} className="stroke-line" strokeOpacity={0.6} />
              <text x={width - PAD.right + 6} y={y(v) + 3} className="fill-faint font-mono text-[10px]">
                {fmtPrice(v)}
              </text>
            </g>
          );
        })}
        {[0, Math.floor(shown.length / 2), shown.length - 1].map((i, k) => (
          <text key={k} x={x(i)} y={height - 6} textAnchor={k === 0 ? "start" : k === 2 ? "end" : "middle"} className="fill-faint font-mono text-[10px]">
            {time(shown[i]!.t)}
          </text>
        ))}
        {shown.map((c, i) => {
          const up = c.c >= c.o;
          const top = y(Math.max(c.o, c.c));
          const bottom = y(Math.min(c.o, c.c));
          return (
            <g key={c.t} className={up ? "stroke-good" : "stroke-bad"}>
              <line x1={x(i)} x2={x(i)} y1={y(c.h)} y2={top} />
              <line x1={x(i)} x2={x(i)} y1={bottom} y2={y(c.l)} />
              <rect x={x(i) - body / 2} y={top} width={body} height={Math.max(1, bottom - top)} className={up ? "fill-transparent" : "fill-bad"} />
            </g>
          );
        })}
        {tags.map((t) => (
          <g key={t.id}>
            {!t.off && <line x1={PAD.left} x2={width - PAD.right} y1={t.at} y2={t.at} className={STROKE[t.tone]} strokeDasharray={t.tone === "last" ? "2 3" : "6 4"} />}
            {t.tone !== "last" && (
              <text x={width - PAD.right - 4} y={t.tagY + (t.off === "above" ? 4 : -4)} textAnchor="end" className="fill-text stroke-panel font-mono text-[10px]" strokeWidth={3} paintOrder="stroke">
                {t.label} {t.off === "above" ? "↑" : t.off === "below" ? "↓" : ""}
              </text>
            )}
            <rect x={width - PAD.right + 2} y={t.tagY - 8} width={PAD.right - 3} height={16} rx={2} className={TAG[t.tone]} />
            <text x={width - PAD.right + 6} y={t.tagY + 3} className="fill-ink font-mono text-[10px] font-semibold">
              {fmtPrice(t.v)}
            </text>
          </g>
        ))}
        {h && <line x1={x(hover!)} x2={x(hover!)} y1={PAD.top} y2={height - PAD.bottom} className="stroke-dim" strokeDasharray="3 3" />}
      </svg>
      {h && (
        <div className="pointer-events-none absolute left-2 top-1 rounded-sm border border-line-bright bg-panel/95 px-2 py-1 font-mono text-[11px] text-dim shadow-lg">
          <span className="text-faint">{new Date(h.t * 1000).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false })}</span>
          {(["o", "h", "l", "c"] as const).map((k) => (
            <span key={k} className={cx("ml-2 inline-block", k === "c" && "text-text")}>
              {k.toUpperCase()} {fmtPrice(h[k])}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
