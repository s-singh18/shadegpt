"use client";
// The hard levers. Every control is bounded by the risk preset's ceilings, and the same Levers
// schema validates them here and again inside the enclave.
import {
  AUTOPILOT_DEFAULT_MAX_TRADES,
  AUTOPILOT_HARD_CAP_USD,
  type Asset,
  type Levers,
  RISK_PRESETS,
  type RiskPreset,
  applyPreset,
  effectiveMaxTradeUsd,
  sealViolations,
} from "@shade/shared";
import type { ReactNode } from "react";
import { Pill, cx, usd } from "../ui";

/**
 * The assets the app offers: it trades on Solana through the SOL/USDC pool, and NEAR and ETH have
 * no pool there. The shared Asset type keeps all four for the agent's NEAR market.
 */
export const APP_ASSETS = ["USDC", "SOL"] as const satisfies readonly Asset[];

/** Drops assets the app doesn't offer, so none stays allowed while hidden from the panel. */
export function withAppAssets(l: Levers): Levers {
  const kept = l.allowedAssets.filter((a) => (APP_ASSETS as readonly Asset[]).includes(a));
  return { ...l, allowedAssets: kept.length >= 2 ? kept : [...APP_ASSETS] };
}

export function Row({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="grid gap-2 py-3 sm:grid-cols-[13rem_1fr] sm:items-center">
      <div>
        <div className="text-sm">{label}</div>
        {hint && <div className="text-xs text-faint">{hint}</div>}
      </div>
      <div>{children}</div>
    </div>
  );
}

function Slider({ value, min, max, step, onChange, format, label }: { value: number; min: number; max: number; step: number; onChange: (v: number) => void; format: (v: number) => string; label: string }) {
  return (
    <div className="flex items-center gap-3">
      <input type="range" aria-label={label} className="w-full" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} />
      <span className="w-24 text-right font-mono text-sm tabular-nums">{format(value)}</span>
    </div>
  );
}

export function Segmented<T extends string>({ value, options, onChange, label }: { value: T; options: { value: T; label: string }[]; onChange: (v: T) => void; label: string }) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex rounded-sm border border-line-bright p-0.5">
      {options.map((o) => (
        <button
          key={o.value}
          role="radio"
          aria-checked={value === o.value}
          onClick={() => onChange(o.value)}
          className={cx("rounded-md px-3 py-1.5 text-sm capitalize", value === o.value ? "bg-accent text-ink" : "text-dim hover:text-text")}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export const NumberInput = ({ value, onChange, min = 0, step = 1, label, suffix }: { value: number; onChange: (v: number) => void; min?: number; step?: number; label: string; suffix?: string }) => (
  <label className="inline-flex items-center gap-2">
    <input
      type="number"
      aria-label={label}
      className="w-28 rounded-sm border border-line-bright bg-panel-2 px-2 py-1.5 font-mono text-sm"
      value={Number.isFinite(value) ? value : ""}
      min={min}
      step={step}
      onChange={(e) => onChange(Number(e.target.value))}
    />
    {suffix && <span className="text-sm text-dim">{suffix}</span>}
  </label>
);

export function LeverPanel({ levers, onChange }: { levers: Levers; onChange: (l: Levers) => void }) {
  const c = RISK_PRESETS[levers.riskPreset];
  const set = <K extends keyof Levers>(k: K, v: Levers[K]) => onChange({ ...levers, [k]: v });

  return (
    <div className="divide-y divide-line">
      <Row label="Autonomy" hint="Copilot asks you to sign every trade. Autopilot trades on its own within these levers.">
        <div className="flex flex-wrap items-center gap-3">
          <Segmented
            label="Autonomy"
            value={levers.autonomy}
            // Max lifetime trades is required on Autopilot and has no meaning on Copilot (you sign every
            // trade), so switching prefills it or clears it: a hidden limit never applies.
            onChange={(v) =>
              onChange({ ...levers, autonomy: v, maxLifetimeTrades: v === "autopilot" ? (levers.maxLifetimeTrades ?? AUTOPILOT_DEFAULT_MAX_TRADES) : undefined })
            }
            options={[
              { value: "copilot", label: "Copilot" },
              { value: "autopilot", label: "Autopilot" },
            ]}
          />
          {levers.autonomy === "autopilot" && <Pill tone="warn">Hard cap {usd(AUTOPILOT_HARD_CAP_USD)} per trade</Pill>}
        </div>
      </Row>

      {levers.autonomy === "autopilot" && (
        <Row
          label="Max lifetime trades"
          hint="Required on Autopilot. The most trades this agent may ever execute, enforced before signing. When it gets there, it pauses as complete; to trade again, raise the limit and resume."
        >
          <label className="inline-flex items-center gap-2">
            <input
              type="number"
              aria-label="Max lifetime trades"
              aria-required="true"
              aria-invalid={levers.maxLifetimeTrades === undefined}
              className="w-28 rounded-sm border border-line-bright bg-panel-2 px-2 py-1.5 font-mono text-sm"
              value={levers.maxLifetimeTrades ?? ""}
              min={1}
              step={1}
              placeholder="Required"
              onChange={(e) => {
                const n = Math.floor(Number(e.target.value));
                set("maxLifetimeTrades", e.target.value === "" || !(n >= 1) ? undefined : Math.min(n, 10_000));
              }}
            />
            <span className="text-sm text-dim">trades</span>
          </label>
          {sealViolations(levers).map((v) => (
            <p key={v} className="mt-1 text-xs text-warn">
              {v}.
            </p>
          ))}
        </Row>
      )}

      <Row label="Risk preset" hint="Sets the ceilings. You can tighten any lever below them, never loosen past them.">
        <Segmented<RiskPreset>
          label="Risk preset"
          value={levers.riskPreset}
          onChange={(p) => onChange(applyPreset(levers, p))}
          options={(["conservative", "balanced", "aggressive"] as const).map((p) => ({ value: p, label: p }))}
        />
      </Row>

      <Row label="Max single trade" hint={levers.autonomy === "autopilot" ? `Autopilot uses ${usd(effectiveMaxTradeUsd(levers))}` : `Ceiling ${usd(c.maxTradeUsd)}`}>
        <Slider label="Max single trade" value={levers.maxTradeUsd} min={10} max={c.maxTradeUsd} step={10} onChange={(v) => set("maxTradeUsd", v)} format={usd} />
      </Row>

      <Row label="USDC reserve floor" hint="USDC the agent may never spend.">
        <NumberInput label="USDC reserve floor" value={levers.reserveFloorUsdc} step={1} onChange={(v) => set("reserveFloorUsdc", Math.max(0, v))} suffix="USDC" />
      </Row>

      <Row label="Max daily drawdown" hint="Portfolio down this much since the start of the UTC day: the agent pauses itself.">
        <Slider
          label="Max daily drawdown"
          value={levers.maxDailyDrawdownPct}
          min={0.5}
          max={c.maxDailyDrawdownPct}
          step={0.5}
          onChange={(v) => set("maxDailyDrawdownPct", v)}
          format={(v) => `${v}%`}
        />
      </Row>

      <Row label="Stop-loss / take-profit" hint="On positions the agent opened. Fires deterministically, without asking the model.">
        <div className="flex flex-wrap gap-4">
          <NumberInput label="Stop-loss percent" value={levers.stopLossPct ?? 0} step={1} onChange={(v) => set("stopLossPct", v > 0 ? v : undefined)} suffix="% stop" />
          <NumberInput label="Take-profit percent" value={levers.takeProfitPct ?? 0} step={1} onChange={(v) => set("takeProfitPct", v > 0 ? v : undefined)} suffix="% take profit" />
        </div>
      </Row>

      <Row label="Max slippage" hint="Sent to the solvers as a hard constraint and checked again against the quote.">
        <Slider label="Max slippage" value={levers.maxSlippageBps} min={5} max={c.maxSlippageBps} step={5} onChange={(v) => set("maxSlippageBps", v)} format={(v) => `${v} bps`} />
      </Row>

      <Row label="Execution" hint="Fast takes the first quote. Best price waits ~3s for solvers to compete.">
        <Segmented
          label="Execution"
          value={levers.execution}
          onChange={(v) => set("execution", v)}
          options={[
            { value: "best_price", label: "Best price" },
            { value: "fast", label: "Fast" },
          ]}
        />
      </Row>

      <Row label="Assets & allocation caps" hint={`Max share of the portfolio per asset after a trade. Ceiling ${c.maxAllocationPct}%.`}>
        <div className="space-y-2">
          {APP_ASSETS.map((a) => {
            const allowed = levers.allowedAssets.includes(a);
            const toggle = () => set("allowedAssets", allowed ? levers.allowedAssets.filter((x) => x !== a) : [...levers.allowedAssets, a]);
            return (
              <div key={a} className="grid grid-cols-[6rem_1fr] items-center gap-3">
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={allowed} disabled={a === "USDC"} onChange={toggle} aria-label={`Allow ${a}`} />
                  <span className="font-mono">{a}</span>
                </label>
                {a === "USDC" ? (
                  <span className="text-xs text-faint">Reserve asset, always allowed, up to 100%</span>
                ) : (
                  <Slider
                    label={`${a} max allocation`}
                    value={levers.maxAllocationPct[a]}
                    min={0}
                    max={c.maxAllocationPct}
                    step={1}
                    onChange={(v) => set("maxAllocationPct", { ...levers.maxAllocationPct, [a as Asset]: v })}
                    format={(v) => `${v}%`}
                  />
                )}
              </div>
            );
          })}
        </div>
      </Row>

      <Row label="Off-chain signals" hint="Fetched inside the enclave over TLS and reduced to numbers. Feed text never reaches the model.">
        <div className="space-y-2 text-sm">
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={levers.signals.fearGreed} onChange={(e) => set("signals", { ...levers.signals, fearGreed: e.target.checked })} />
            Crypto Fear &amp; Greed index
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={levers.signals.funding} onChange={(e) => set("signals", { ...levers.signals, funding: e.target.checked })} />
            Perp funding rates (SOL, ETH, NEAR)
          </label>
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={!!levers.signals.webhook}
              onChange={(e) => set("signals", { ...levers.signals, webhook: e.target.checked ? { url: "https://" } : undefined })}
            />
            Custom JSON webhook
          </label>
          {levers.signals.webhook && (
            <div className="ml-6 grid gap-2">
              <input
                aria-label="Webhook URL"
                className="rounded-sm border border-line-bright bg-panel-2 px-2 py-1.5 font-mono text-sm"
                value={levers.signals.webhook.url}
                onChange={(e) => set("signals", { ...levers.signals, webhook: { ...levers.signals.webhook!, url: e.target.value } })}
                placeholder="https://example.com/signal.json"
              />
              <div className="flex gap-2">
                <input
                  aria-label="Webhook header name"
                  className="w-40 rounded-sm border border-line-bright bg-panel-2 px-2 py-1.5 font-mono text-sm"
                  value={levers.signals.webhook.headerName ?? ""}
                  onChange={(e) => set("signals", { ...levers.signals, webhook: { ...levers.signals.webhook!, headerName: e.target.value || undefined } })}
                  placeholder="Header (optional)"
                />
                <input
                  aria-label="Webhook header value"
                  type="password"
                  className="flex-1 rounded-sm border border-line-bright bg-panel-2 px-2 py-1.5 font-mono text-sm"
                  value={levers.signals.webhook.headerValue ?? ""}
                  onChange={(e) => set("signals", { ...levers.signals, webhook: { ...levers.signals.webhook!, headerValue: e.target.value || undefined } })}
                  placeholder="Secret value: sealed with the strategy"
                />
              </div>
              <p className="text-xs text-faint">Only top-level numeric and true/false fields are used.</p>
            </div>
          )}
        </div>
      </Row>

      <Row label="Evaluate every" hint="Strategies are evaluated on a shared schedule, so timing reveals nothing about you.">
        <select
          aria-label="Evaluation interval"
          className="rounded-sm border border-line-bright bg-panel-2 px-2 py-1.5 text-sm"
          value={levers.evalIntervalMin}
          onChange={(e) => set("evalIntervalMin", Number(e.target.value))}
        >
          {[5, 15, 30, 60, 240, 1440].map((m) => (
            <option key={m} value={m}>
              {m < 60 ? `${m} minutes` : m === 1440 ? "day" : `${m / 60} hour${m > 60 ? "s" : ""}`}
            </option>
          ))}
        </select>
      </Row>

      <Row label="Trades per day" hint={`Hard limit per UTC day, enforced before signing, stop-loss and take-profit included. Ceiling ${c.maxTradesPerDay}.`}>
        <NumberInput
          label="Max trades per day"
          value={levers.maxTradesPerDay ?? c.maxTradesPerDay}
          min={1}
          step={1}
          suffix="trades a day"
          // Stored as typed; a value past the ceiling is flagged before sealing, never silently changed.
          onChange={(v) => set("maxTradesPerDay", Math.min(1000, Math.max(1, Math.floor(v))))}
        />
      </Row>

      <Row
        label="Min gap between trades"
        hint={`After a trade, the agent can't trade again until this much time has passed. Stop-loss and take-profit are exempt. At least ${c.minTradeGapMin} min.`}
      >
        <NumberInput
          label="Minimum minutes between trades"
          value={levers.minTradeGapMin ?? c.minTradeGapMin}
          min={c.minTradeGapMin}
          step={5}
          suffix="minutes"
          onChange={(v) => set("minTradeGapMin", Math.min(7 * 24 * 60, Math.max(0, Math.floor(v))))}
        />
      </Row>

      <Row
        label="Stand down after"
        hint="Counts the agent's model calls, not time. Holding is normal, so most calls end in hold. After this many calls in a row that hold, the agent pauses, so a finished or stuck thesis stops paying for new calls. A trade resets the count. Evaluations it skips make no call and don't count. You resume it."
      >
        <NumberInput
          label="Stand down after this many model calls that hold in a row"
          value={levers.pauseAfterConsecutiveHolds}
          min={0}
          step={1}
          suffix="calls that hold in a row"
          onChange={(v) => set("pauseAfterConsecutiveHolds", Math.min(10_000, Math.max(0, Math.floor(v))))}
        />
        <p className="mt-1 text-xs text-faint">
          {levers.pauseAfterConsecutiveHolds === 0
            ? "0 means the agent never stands down on its own."
            : "After a run of holds, calls slow down, so the wait can be much longer than this many evaluation intervals."}
        </p>
      </Row>

    </div>
  );
}
