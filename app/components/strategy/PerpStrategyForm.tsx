"use client";
// A leverage strategy: trade SOL-PERP on Jupiter Perps by rules, inside hard limits. The strategy is
// sealed in this browser exactly like a trading strategy; our server gets ciphertext. The position
// is public: anyone can see the agent's wallet, its Jupiter position and every transaction.
//
// Rules choose every trade and validatePerpAction (packages/shared/src/guardrails.ts) checks each
// one before signing; the model only writes the brief. The defaults are DEFAULT_PERP_CONFIG.
import {
  DEFAULT_PERP_CONFIG,
  PERP_HARD_MAX_LEVERAGE,
  PERP_LOCAL_WALLET_CAP_USD,
  PERP_LONG_SWAP_PCT,
  PERP_MAX_RISK_PER_TRADE_PCT,
  PERP_MIN_COLLATERAL_USD,
  PERP_SIGMA_WINDOW_H,
  PerpConfig,
  type PerpSide,
  StrategyPayload,
  aad,
  defaultLevers,
  fromB64,
  perpApproxLiqDistancePct,
  perpLossAtStopUsd,
  perpMarket,
  perpRiskSizeUsd,
  perpRoundTripCostPct,
  perpStopPct,
  seal,
} from "@shade/shared";
import { useRouter } from "next/navigation";
import { type ReactNode, useState } from "react";
import type { AgentListing } from "@/lib/catalog";
import { useAction } from "@/lib/client/action";
import { api } from "@/lib/client/api";
import { recordRevision } from "@/lib/client/memory";
import { type OpenedStrategy, pollKeys, useSnapshot } from "@/lib/client/hooks";
import { useApp } from "../Providers";
import { Button, Card, ErrorNote, Pill } from "../ui";
import { NumberInput, Row, Segmented } from "./LeverPanel";
import { BriefCard, watchFirstRun, watchPickup } from "./StrategyBuilder";

const PERP_EXAMPLE =
  "Trade SOL-PERP with the trend: long when the 7, 14 and 30-day trends all point up, short when all three point down, flat otherwise, and no new short while Bitcoin's 30-day trend is up. Stop 3 daily σ from entry; each trade risks 5% of the account.";

/** The swap levers a perp strategy carries but doesn't use: autopilot, with the check interval the perp path reads (the stop is checked every run). */
function perpLevers() {
  return { ...defaultLevers("conservative"), autonomy: "autopilot" as const, maxLifetimeTrades: 1000, evalIntervalMin: 5 };
}

/**
 * The sealed perp block of an existing strategy. Read through a widened type so this file compiles
 * before and after StrategyPayload gains `perp: PerpConfig.optional()`.
 */
function sealedPerp(s: OpenedStrategy | null): PerpConfig | undefined {
  return (s?.payload as (StrategyPayload & { perp?: PerpConfig }) | null | undefined)?.perp;
}

/** Field names as the form labels them, so a schema issue says which control it is about. */
const FIELD_LABEL: Partial<Record<keyof PerpConfig, string>> = {
  sides: "Sides",
  lookbacksH: "Trend lookbacks",
  entryRule: "Entry rule",
  decisionHourUtc: "Decision hour",
  shortNeedsBtcDownH: "BTC filter",
  leverage: "Leverage",
  riskPerTradePct: "Risk per trade",
  stopSigmaK: "Stop k",
  minStopPct: "Narrowest stop",
  maxStopPct: "Widest stop",
  maxExposureX: "Max exposure",
  maxPositionUsd: "Max position",
  maxOpensPerDay: "Opens per day",
  minLiqBufferX: "Liquidation buffer",
  maxBorrowPctPerHour: "Borrow ceiling",
  maxLossPct: "Loss limit",
  maxSlippageBps: "Slippage",
};

type Sides = "long" | "short" | "both";
const sidesOf = (s: PerpSide[]): Sides => (s.length === 2 ? "both" : s[0] === "short" ? "short" : "long");
const SIDES: Record<Sides, PerpSide[]> = { long: ["long"], short: ["short"], both: ["long", "short"] };

const hoursText = (h: readonly number[]) => h.join(", ");
const parseHours = (t: string) => t.split(/[\s,]+/).filter(Boolean).map(Number);
const asDays = (h: number) => (Number.isInteger(h) && h > 0 ? (h % 24 === 0 ? `${h / 24}d` : `${h}h`) : "?");
const pct = (n: number, digits = 1) => `${n.toFixed(digits)}%`;
const usd2 = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });

export interface PerpBorrowRates {
  /** Percent per hour, as Jupiter's pool-info reports it (longBorrowRatePercent / shortBorrowRatePercent). */
  long: number;
  short: number;
}

export interface PerpStrategyFormProps {
  existing: OpenedStrategy | null;
  template: AgentListing | null;
  /** Today's daily σ of SOL, a fraction (as perpDailySigma returns it). Missing or null: the preview shows the stop's bounds. */
  dailySigma?: number | null;
  /** The borrow rate now, by side. Missing or null: the preview says "unknown". */
  borrowPctPerHour?: PerpBorrowRates | null;
}

export function PerpStrategyForm({ existing, template, dailySigma = null, borrowPctPerHour = null }: PerpStrategyFormProps) {
  const { accountId, receiptKey, enclaveOk, enclavePubKey, enclave } = useApp();
  const router = useRouter();
  const { data: snap } = useSnapshot();
  const sealed = sealedPerp(existing);
  const [name, setName] = useState(existing?.payload?.name ?? template?.name ?? "Leverage trader");
  const [thesis, setThesis] = useState(existing?.payload?.thesis ?? PERP_EXAMPLE);
  const [perp, setPerp] = useState<PerpConfig>(sealed ?? DEFAULT_PERP_CONFIG);
  // The lookbacks as typed, so "168, " survives until the next number is written.
  const [lookbacksText, setLookbacksText] = useState(hoursText(perp.lookbacksH));
  const { run, busy } = useAction();
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof PerpConfig>(k: K, v: PerpConfig[K]) => setPerp((c) => ({ ...c, [k]: v }));

  const check = PerpConfig.safeParse(perp);
  const lookbacksBad = lookbacksText.split(/[\s,]+/).filter(Boolean).some((t) => !/^\d+$/.test(t));
  const problems = [
    ...(thesis.trim().length < 10 ? ["Write a brief of at least 10 characters."] : []),
    ...(lookbacksBad ? ["Trend lookbacks: whole hours separated by commas (168, 336, 720 is 7, 14 and 30 days)."] : []),
    ...(check.success
      ? []
      : check.error.issues
          .filter((i) => !(lookbacksBad && i.path[0] === "lookbacksH"))
          .map((i) => {
            const field = FIELD_LABEL[String(i.path[0]) as keyof PerpConfig];
            return field ? `${field}: ${i.message}` : i.message;
          })),
  ];
  const market = perpMarket(perp.market);
  const templateId = existing?.payload?.templateId ?? template?.id;

  async function save(next: PerpConfig, label: string) {
    if (!accountId || !receiptKey || !enclavePubKey) return;
    setError(null);
    const id = existing?.id ?? crypto.randomUUID();
    const baselineAt = snap?.snapshot?.at ?? 0;
    const res = await run(
      label,
      async () => {
        const payload = StrategyPayload.parse({
          v: 1,
          strategyId: id,
          accountId,
          name: name.trim() || "Leverage agent",
          thesis: thesis.trim(),
          agentType: "financial",
          ...(templateId ? { templateId } : {}),
          levers: existing?.payload?.levers ?? perpLevers(),
          perp: PerpConfig.parse(next),
          receiptPubKey: receiptKey.publicKeyB64,
          createdAt: existing?.payload?.createdAt ?? Date.now(),
        });
        // A StrategyPayload without a `perp` field drops the block, and the agent would run this as a
        // swap strategy on autopilot. Refuse rather than seal that.
        if (!("perp" in payload)) throw new Error("This build can't seal a leverage strategy yet: StrategyPayload has no perp field.");
        const a = aad.strategy(id, accountId);
        await api.saveStrategy({ id, envelope: seal(enclavePubKey, a, payload), userEnvelope: seal(fromB64(receiptKey.publicKeyB64), a, payload) });
        await recordRevision(accountId, id, { at: Date.now(), name: payload.name, thesis: payload.thesis, levers: payload.levers }).catch(() => {});
        setPerp(next);
      },
      {
        reload: [pollKeys.strategies(accountId)],
        success: next.mode === "exit" ? "Exit sealed: the agent closes the position on its next run" : existing ? "Changes sealed" : "Leverage agent sealed and activated",
        errorToast: false,
        then: () => {
          if (existing) watchPickup(accountId, id, baselineAt);
          else {
            router.push(`/agents/${id}`);
            watchFirstRun(accountId, id);
          }
        },
      },
    );
    if (res && !res.ok && !res.cancelled) setError(res.error);
  }

  return (
    <div className="grid gap-6 lg:grid-cols-[1fr_22rem]">
      <div className="space-y-6">
        <BriefCard type="financial" name={name} setName={setName} brief={thesis} setBrief={setThesis} examples={[PERP_EXAMPLE]} />
        <Card title="Market and size">
          <Row label="Market" hint="Only allowed markets; anything else is refused in code.">
            <span className="font-mono text-sm">{market?.name ?? perp.market}</span>
          </Row>
          <Row label="Sides" hint="The directions the agent may open. When the signal points to a side you turned off, it stays flat.">
            <Segmented
              label="Sides"
              value={sidesOf(perp.sides)}
              options={[
                { value: "long", label: "Long" },
                { value: "short", label: "Short" },
                { value: "both", label: "Both" },
              ]}
              onChange={(v) => set("sides", SIDES[v])}
            />
          </Row>
          <Row
            label="Leverage"
            hint={`Position size ÷ collateral, 1.1 to ${PERP_HARD_MAX_LEVERAGE}x; more is refused in code. It sets the collateral posted and how far away liquidation sits. Risk per trade sets the size of the bet.`}
          >
            <NumberInput label="Leverage" value={perp.leverage} onChange={(v) => set("leverage", v)} min={1.1} step={0.1} suffix="x" />
          </Row>
          <Row label="Risk per trade" hint={`A stop-out loses this share of the account, fees included. At most ${PERP_MAX_RISK_PER_TRADE_PCT}%.`}>
            <NumberInput label="Risk per trade" value={perp.riskPerTradePct} onChange={(v) => set("riskPerTradePct", v)} min={0.5} step={0.5} suffix="% of account" />
          </Row>
        </Card>
        <Card title="Advanced" collapsible defaultOpen={false}>
          <Heading>Signal</Heading>
          <Row label="Trend lookbacks" hint="Hours. Each compares the decision bar's close with the close this many hours earlier.">
            <label className="inline-flex flex-wrap items-center gap-2">
              <input
                aria-label="Trend lookbacks"
                className="w-40 rounded-sm border border-line-bright bg-panel-2 px-2 py-1.5 font-mono text-sm"
                value={lookbacksText}
                onChange={(e) => {
                  setLookbacksText(e.target.value);
                  set("lookbacksH", parseHours(e.target.value));
                }}
              />
              <span className="text-sm text-dim">hours{!lookbacksBad && perp.lookbacksH.length > 0 && ` (${perp.lookbacksH.map(asDays).join(", ")})`}</span>
            </label>
          </Row>
          <Row label="Entry rule" hint="All: long only when every lookback is up, short only when every one is down, flat otherwise. Majority: the side most of them point to.">
            <Segmented
              label="Entry rule"
              value={perp.entryRule}
              options={[
                { value: "all", label: "All agree" },
                { value: "majority", label: "Majority" },
              ]}
              onChange={(v) => set("entryRule", v)}
            />
          </Row>
          <Row label="Decision hour" hint="Once a day, on the close of the hourly bar that opens at this UTC hour.">
            <NumberInput label="Decision hour" value={perp.decisionHourUtc} onChange={(v) => set("decisionHourUtc", Math.round(v))} step={1} suffix="h UTC" />
          </Row>
          <Row
            label="BTC filter"
            hint={`No new short while Bitcoin's return over ${asDays(perp.shortNeedsBtcDownH ?? DEFAULT_PERP_CONFIG.shortNeedsBtcDownH ?? 720)}, read on the same bar, is up. An open short is left alone and longs are never filtered. The research's one change to the default rule, on thin evidence: over the 18-month hold-out it refused 8 shorts, 7 of them losers.`}
          >
            <Segmented
              label="BTC filter"
              value={perp.shortNeedsBtcDownH === null || perp.shortNeedsBtcDownH === undefined ? "off" : "on"}
              options={[
                { value: "on", label: "On" },
                { value: "off", label: "Off" },
              ]}
              onChange={(v) => set("shortNeedsBtcDownH", v === "on" ? (sealed?.shortNeedsBtcDownH ?? DEFAULT_PERP_CONFIG.shortNeedsBtcDownH ?? 720) : null)}
            />
          </Row>
          <Heading>Stop</Heading>
          <Row
            label="Stop distance"
            hint={`Fixed at entry, k × daily σ (from the last ${PERP_SIGMA_WINDOW_H} hourly returns), kept between the two bounds. It rests on the venue as a stop order, so it fires even while the agent is offline.`}
          >
            <div className="flex flex-wrap gap-4">
              <NumberInput label="Stop k" value={perp.stopSigmaK} onChange={(v) => set("stopSigmaK", v)} min={0.5} step={0.5} suffix="× σ" />
              <NumberInput label="Narrowest stop" value={perp.minStopPct} onChange={(v) => set("minStopPct", v)} min={0.5} step={0.5} suffix="% min" />
              <NumberInput label="Widest stop" value={perp.maxStopPct} onChange={(v) => set("maxStopPct", v)} min={0.5} step={0.5} suffix="% max" />
            </div>
          </Row>
          <Row label="Liquidation buffer" hint="The quoted liquidation price must be at least this many stop distances from entry, or the open is refused.">
            <NumberInput label="Liquidation buffer" value={perp.minLiqBufferX} onChange={(v) => set("minLiqBufferX", v)} min={1} step={0.5} suffix="× stop" />
          </Row>
          <Heading>Limits</Heading>
          <Row label="Max exposure" hint="Position size at most this multiple of the account's equity.">
            <NumberInput label="Max exposure" value={perp.maxExposureX} onChange={(v) => set("maxExposureX", v)} min={0.1} step={0.1} suffix="× equity" />
          </Row>
          <Row label="Max position" hint={`Largest position size, USD. A local wallet posts at most $${PERP_LOCAL_WALLET_CAP_USD} of collateral whatever this says.`}>
            <NumberInput label="Max position" value={perp.maxPositionUsd} onChange={(v) => set("maxPositionUsd", v)} min={1} step={5} suffix="USD" />
          </Row>
          <Row label="Opens per day" hint="Per UTC day. Closes don't count.">
            <NumberInput label="Max opens per day" value={perp.maxOpensPerDay} onChange={(v) => set("maxOpensPerDay", Math.round(v))} min={1} step={1} suffix="per day" />
          </Row>
          <Row label="Borrow ceiling" hint="No open while that side's borrow rate is above this.">
            <NumberInput label="Borrow ceiling" value={perp.maxBorrowPctPerHour} onChange={(v) => set("maxBorrowPctPerHour", v)} min={0.001} step={0.001} suffix="% per hour" />
          </Row>
          <Row label="Loss limit" hint="Once equity is this far under its first funded value, the agent closes the position and stands down.">
            <NumberInput label="Loss limit" value={perp.maxLossPct} onChange={(v) => set("maxLossPct", v)} min={1} step={1} suffix="% under first funding" />
          </Row>
          <Row label="Slippage" hint="Price slippage allowed on an open or close, and the most price impact accepted.">
            <NumberInput label="Max slippage" value={perp.maxSlippageBps} onChange={(v) => set("maxSlippageBps", Math.round(v))} min={1} step={5} suffix="bps" />
          </Row>
        </Card>
      </div>

      <aside className="space-y-6 lg:sticky lg:top-20 lg:self-start">
        <Card title="Preview">
          <PerpPreview c={check.success ? check.data : null} dailySigma={dailySigma} borrow={borrowPctPerHour} />
        </Card>
        <Card title={existing ? "Re-brief" : "Hire"}>
          <div className="space-y-3 text-sm">
            {enclaveOk ? (
              <Pill tone={enclave?.report.mode === "dev" ? "warn" : "good"}>Sealing to enclave kid {enclave?.report.kid.slice(0, 8)}</Pill>
            ) : (
              <Pill tone="bad">Enclave not verified: sealing disabled</Pill>
            )}
            {sealed?.mode === "exit" && <Pill tone="warn">Exit mode: closing and staying out</Pill>}
            {problems.length > 0 && (
              <ul className="space-y-1 text-xs text-warn">
                {problems.map((p, i) => (
                  <li key={`${i}:${p}`}>• {p}</li>
                ))}
              </ul>
            )}
            <ErrorNote error={error} />
            <Button className="w-full" loading={busy === "seal"} disabled={!enclaveOk || !receiptKey || problems.length > 0 || !!busy} onClick={() => void save({ ...perp, mode: sealed?.mode ?? "run" }, "seal")}>
              {busy === "seal" ? "Sealing…" : existing ? "Re-seal & save" : "Hire & activate"}
            </Button>
            {existing && sealed && (
              <Button
                variant="danger"
                className="w-full"
                loading={busy === "exit"}
                disabled={!enclaveOk || !receiptKey || !!busy}
                onClick={() => void save({ ...sealed, mode: sealed.mode === "exit" ? "run" : "exit" }, "exit")}
              >
                {sealed.mode === "exit" ? "Resume trading" : "Exit position"}
              </Button>
            )}
            <div className="space-y-1.5 border-t border-line pt-3">
              <Pill tone="warn">Sealed strategy, public position</Pill>
              <p className="text-xs text-faint">
                The strategy and its limits are encrypted in this browser; our server stores ciphertext. The position is public: the agent&apos;s wallet, its Jupiter position (side, size,
                collateral, entry, liquidation price) and every transaction. Funding that wallet from yours links the two on chain.
              </p>
            </div>
            <p className="text-xs text-faint">
              Rules choose every trade; the model only writes the brief. The agent opens, places its stop and closes on its own. The limits are checked in code before every transaction and
              anything over them is refused.
            </p>
          </div>
        </Card>
      </aside>
    </div>
  );
}

function Heading({ children }: { children: ReactNode }) {
  return <h3 className="pt-3 font-mono text-[11px] uppercase text-faint">{children}</h3>;
}

function PreviewItem({ label, value, children }: { label: string; value: ReactNode; children?: ReactNode }) {
  return (
    <div>
      <dt className="flex items-baseline justify-between gap-3">
        <span className="text-dim">{label}</span>
        <span className="text-right font-mono tabular-nums">{value}</span>
      </dt>
      {children && <dd className="mt-0.5 space-y-1 text-xs text-faint">{children}</dd>}
    </div>
  );
}

/** What the current settings mean in numbers. Only from a valid config; the venue's quote is what the limits check. */
function PerpPreview({ c, dailySigma, borrow }: { c: PerpConfig | null; dailySigma: number | null; borrow: PerpBorrowRates | null }) {
  if (!c) return <p className="text-sm text-dim">Fix the settings flagged under Hire to see what they mean in numbers.</p>;
  const sigma = dailySigma !== null && Number.isFinite(dailySigma) && dailySigma > 0 ? dailySigma : null;
  const stopToday = sigma !== null ? perpStopPct(sigma, c.stopSigmaK, c.minStopPct, c.maxStopPct) : null;
  const liq = perpApproxLiqDistancePct(c.leverage);
  // The widest stop the agent could place: today's if σ is known, else the upper bound.
  const widest = stopToday ?? c.maxStopPct;
  const widestAllowed = liq / c.minLiqBufferX;
  // Size with the costlier side when both are allowed: a long also pays two collateral swaps.
  const rt = perpRoundTripCostPct(c.sides.includes("long") ? "long" : "short", c.leverage);
  const at = (stop: number) => {
    const size = Math.min(perpRiskSizeUsd(PERP_LOCAL_WALLET_CAP_USD, c.riskPerTradePct, stop, rt, c.maxExposureX), c.maxPositionUsd);
    return { size, collateral: size / c.leverage, loss: perpLossAtStopUsd(size, stop, rt) };
  };
  const small = at(widest);
  const large = at(stopToday ?? c.minStopPct);
  const range = (a: number, b: number) => (stopToday !== null || Math.abs(a - b) < 0.005 ? usd2(a) : `${usd2(a)}–${usd2(b)}`);
  const overCeiling = borrow ? c.sides.filter((s) => borrow[s] > c.maxBorrowPctPerHour) : [];
  return (
    <dl className="space-y-3 text-sm">
      <PreviewItem label="Stop distance" value={stopToday !== null ? pct(stopToday) : `${c.minStopPct}–${c.maxStopPct}%`}>
        {stopToday !== null && sigma !== null ? (
          <p>
            Today: {c.stopSigmaK} × a daily σ of {pct(sigma * 100)}, kept within {c.minStopPct}–{c.maxStopPct}%.
          </p>
        ) : (
          <p>{c.stopSigmaK} daily σ from entry, kept within these bounds. Today&apos;s σ isn&apos;t known here.</p>
        )}
      </PreviewItem>
      <PreviewItem label="Liquidation" value={`≈${pct(liq)}`}>
        <p>From entry at {c.leverage}x. An estimate: the venue&apos;s quote decides, and borrow owed moves it closer over time.</p>
        {widestAllowed < widest && (
          <p className="text-warn">
            At {c.leverage}x, an open whose stop is wider than about {pct(widestAllowed)} is refused: liquidation must sit {c.minLiqBufferX}× the stop distance away.
          </p>
        )}
      </PreviewItem>
      <PreviewItem label="Round trip" value={c.sides.map((s) => `${c.sides.length > 1 ? `${s} ` : ""}${pct(perpRoundTripCostPct(s, c.leverage), 2)}`).join(" · ")}>
        <p>
          Of position size: fees and price impact to open and close
          {c.sides.includes("long") && `; a long also pays a ${PERP_LONG_SWAP_PCT}% swap on its collateral each way`}.
        </p>
      </PreviewItem>
      <PreviewItem
        label="Borrow per day"
        value={borrow ? c.sides.map((s) => `${c.sides.length > 1 ? `${s} ` : ""}${pct(borrow[s] * 24, 3)}`).join(" · ") : "unknown"}
      >
        <p>Of position size, at today&apos;s rate. Borrow is charged hourly on the full size and moves with the pool&apos;s use.</p>
        {overCeiling.length > 0 && (
          <p className="text-warn">
            {overCeiling.join(" and ")} borrow is above your {c.maxBorrowPctPerHour}%/h ceiling: no new {overCeiling.length > 1 ? "positions" : `${overCeiling[0]}s`} while it stays there.
          </p>
        )}
      </PreviewItem>
      <PreviewItem label={`On a $${PERP_LOCAL_WALLET_CAP_USD} wallet`} value={range(small.size, large.size)}>
        <p>
          {stopToday !== null ? "Position size at today's stop." : "Position size, from the widest stop to the narrowest."} Collateral {range(small.collateral, large.collateral)} at {c.leverage}x; a stop-out loses about{" "}
          {range(small.loss, large.loss)}, fees included.
        </p>
        {small.collateral < PERP_MIN_COLLATERAL_USD && (
          <p className="text-warn">
            Collateral under Jupiter&apos;s ${PERP_MIN_COLLATERAL_USD} minimum {stopToday !== null ? "at today's stop" : "at the widest stops"}: the agent holds instead of opening.
          </p>
        )}
      </PreviewItem>
    </dl>
  );
}
