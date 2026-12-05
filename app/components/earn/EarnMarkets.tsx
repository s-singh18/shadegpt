"use client";
// Earn: private lending & borrowing pools. Preview on sample data (see lib/earn.ts).
import { type ReactNode, useState } from "react";
import { agentById, agentHue } from "@/lib/catalog";
import {
  BOOSTED,
  type LendingMarket,
  LOANS,
  LOOPS,
  MARKETS,
  UPCOMING_ASSETS,
  loopMaxMult,
  loopMaxNetApy,
  marketBorrowApy,
  marketBySymbol,
  marketSupplyApy,
  poolTotals,
  utilization,
} from "@/lib/earn";
import { AgentPortrait, PreviewNote } from "../game";
import { Button, Modal, Pill, cx } from "../ui";

const pct = (n: number, signed = false) => `${signed && n > 0 ? "+" : ""}${(n * 100).toFixed(2)}%`;
const usdCompact = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD", notation: "compact", maximumFractionDigits: 2 });

const TOKEN_COLOR: Record<string, string> = { USDC: "#4f8bff", NEAR: "#e8e8e8", stNEAR: "#39ff88", ETH: "#9c9cff", SOL: "#c06bff" };
const TOKEN_GLYPH: Record<string, string> = { USDC: "$", NEAR: "N", stNEAR: "sN", ETH: "E", SOL: "S" };

/** Generic pixel coin per asset (no brand logos). */
function TokenIcon({ symbol, size = 32, className }: { symbol: string; size?: number; className?: string }) {
  const c = TOKEN_COLOR[symbol] ?? "var(--color-coin)";
  return (
    <span
      aria-hidden
      className={cx("grid shrink-0 place-items-center rounded-full border-2 bg-ink font-pixel leading-none", className)}
      style={{ width: size, height: size, borderColor: c, color: c, fontSize: size * 0.3, boxShadow: `inset 0 0 0 2px ${c}22` }}
    >
      {TOKEN_GLYPH[symbol] ?? symbol[0]}
    </span>
  );
}

function TokenPair({ a, b }: { a: string; b: string }) {
  return (
    <span className="flex shrink-0">
      <TokenIcon symbol={a} />
      <TokenIcon symbol={b} className="-ml-2.5" />
    </span>
  );
}

function Panel({ title, sub, action, cols, children }: { title: ReactNode; sub: string; action?: string; cols: [string, string, string]; children: ReactNode }) {
  return (
    <section className="flex flex-col rounded-md border border-line-bright/70 bg-panel/85 p-5 backdrop-blur sm:p-6">
      <header className="mb-5 flex items-start justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold">{title}</h2>
          <p className="mt-1 text-sm text-dim">{sub}</p>
        </div>
        {action && (
          <Button variant="ghost" disabled title="Opens on testnet soon">
            {action}
          </Button>
        )}
      </header>
      <div className="grid grid-cols-[1fr_5.5rem_7.5rem] gap-2 px-4 pb-2 font-mono text-[10px] uppercase tracking-wider text-faint">
        <span>{cols[0]}</span>
        <span className="text-right">{cols[1]}</span>
        <span className="text-right">{cols[2]}</span>
      </div>
      <ul className="space-y-2">{children}</ul>
    </section>
  );
}

function Row({ icon, title, tag, sub, mid, right, onClick }: { icon: ReactNode; title: string; tag?: ReactNode; sub: ReactNode; mid: ReactNode; right: ReactNode; onClick?: () => void }) {
  const body = (
    <>
      <span className="flex min-w-0 items-center gap-3">
        {icon}
        <span className="min-w-0">
          <span className="flex flex-wrap items-center gap-2 font-semibold">
            {title}
            {tag}
          </span>
          <span className="block truncate text-xs text-dim">{sub}</span>
        </span>
      </span>
      <span className="text-right font-mono text-sm">{mid}</span>
      <span className="text-right font-mono text-sm text-dim">{right}</span>
    </>
  );
  const cls = "grid w-full grid-cols-[1fr_5.5rem_7.5rem] items-center gap-2 rounded-sm border border-line bg-panel-2/70 px-4 py-3 text-left";
  return (
    <li>
      {onClick ? (
        <button onClick={onClick} className={cx(cls, "transition hover:border-accent/60 hover:bg-panel-2")}>
          {body}
        </button>
      ) : (
        <div className={cls}>{body}</div>
      )}
    </li>
  );
}

function MoreRow({ count, names, note }: { count: number; names: string; note: string }) {
  return (
    <li className="flex items-center justify-between rounded-sm border border-dashed border-line px-4 py-3">
      <span>
        <span className="block font-semibold">+{count} more</span>
        <span className="text-xs text-dim">{names}</span>
      </span>
      <span className="font-mono text-xs text-faint">{note}</span>
    </li>
  );
}

const PrivacyLine = () => <p className="mt-4 font-mono text-[11px] text-faint">🔒 Your balance and position are sealed to the enclave. Only pool totals are public.</p>;

type Detail = { market: LendingMarket; mode: "supply" | "borrow"; collateral?: LendingMarket };

function MarketModal({ detail, onClose }: { detail: Detail | null; onClose: () => void }) {
  const [amount, setAmount] = useState(1000);
  const m = detail?.market;
  const supply = m ? marketSupplyApy(m) : 0;
  const borrow = m ? marketBorrowApy(m) : 0;
  const ltv = detail?.collateral?.maxLtv ?? m?.maxLtv ?? 0;
  const yearly = detail?.mode === "supply" ? amount * supply : amount * borrow;
  return (
    <Modal open={detail !== null} onClose={onClose} title={m ? `${m.asset} pool · ${detail!.mode === "supply" ? "Earn" : "Borrow"}` : ""}>
      {m && detail && (
        <div className="space-y-5">
          <dl className="grid grid-cols-2 gap-x-6 gap-y-2 font-mono text-sm sm:grid-cols-3">
            <Stat label="Supply APY" value={pct(supply)} good />
            <Stat label="Borrow APY" value={pct(borrow)} />
            <Stat label="Utilization" value={pct(utilization(m))} />
            <Stat label="Supplied" value={usdCompact(m.totalSuppliedUsd)} />
            <Stat label="Borrowed" value={usdCompact(m.totalBorrowedUsd)} />
            <Stat label="Rate kink" value={pct(m.rateModel.kink)} />
            {detail.mode === "borrow" && detail.collateral && (
              <>
                <Stat label={`Max LTV (${detail.collateral.asset})`} value={pct(ltv)} />
                <Stat label="Liquidation at" value={pct(detail.collateral.liquidationThreshold)} />
              </>
            )}
          </dl>
          <div className="rounded-sm border border-line bg-panel-2/60 p-4">
            <label className="block font-mono text-xs uppercase text-faint" htmlFor="earn-amount">
              {detail.mode === "supply" ? "If you supply (USD)" : "If you borrow (USD)"}
            </label>
            <input
              id="earn-amount"
              type="number"
              min={0}
              value={amount}
              onChange={(e) => setAmount(Math.max(0, Number(e.target.value) || 0))}
              className="mt-2 w-full rounded-sm border border-line-bright bg-ink px-3 py-2 font-mono"
            />
            <p className="mt-3 text-sm">
              {detail.mode === "supply" ? "Projected interest" : "Projected interest cost"}:{" "}
              <span className={cx("font-mono font-semibold", detail.mode === "supply" ? "text-good" : "text-warn")}>{usdCompact(yearly)}</span>
              <span className="text-dim"> / year at today&apos;s rate</span>
            </p>
            {detail.mode === "borrow" && detail.collateral && (
              <p className="mt-1 text-sm text-dim">
                Needs at least <span className="font-mono text-text">{usdCompact(ltv > 0 ? amount / ltv : 0)}</span> of {detail.collateral.asset} as collateral.
              </p>
            )}
          </div>
          <p className="text-xs text-dim">Rates float with utilization. The enclave holds your position; the server and other users see only pool totals.</p>
          <Button disabled className="w-full" title="Opens on testnet soon">
            {detail.mode === "supply" ? "Deposit" : "Borrow"} · opens on testnet soon
          </Button>
        </div>
      )}
    </Modal>
  );
}

function Stat({ label, value, good }: { label: string; value: string; good?: boolean }) {
  return (
    <div>
      <dt className="text-[10px] uppercase text-faint">{label}</dt>
      <dd className={good ? "text-good" : undefined}>{value}</dd>
    </div>
  );
}

const CHIPS = [
  { id: "all", label: "All markets", enabled: true },
  { id: "near", label: "NEAR market", enabled: true },
  { id: "xchain", label: "Cross-chain", enabled: false },
] as const;

export function EarnMarkets() {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [chip, setChip] = useState<(typeof CHIPS)[number]["id"]>("all");
  const totals = poolTotals();
  const soon = <Pill tone="dim">Soon</Pill>;

  return (
    <>
      <PreviewNote>Sample markets. Private lending isn&apos;t open yet; positions will be sealed to the enclave.</PreviewNote>

      <div className="mb-6 flex flex-wrap items-end justify-between gap-6">
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Markets">
          {CHIPS.map((c) => (
            <button
              key={c.id}
              disabled={!c.enabled}
              onClick={() => setChip(c.id)}
              aria-pressed={chip === c.id}
              title={c.enabled ? undefined : "Cross-chain pools are coming"}
              className={cx(
                "rounded-full border px-3.5 py-1.5 text-sm transition disabled:cursor-not-allowed disabled:opacity-50",
                chip === c.id ? "border-good/70 bg-good/10 text-text" : "border-line-bright text-dim hover:text-text",
              )}
            >
              {c.label}
              {!c.enabled && <span className="ml-1.5 font-mono text-[10px] uppercase text-faint">soon</span>}
            </button>
          ))}
        </div>
        <dl className="flex flex-wrap gap-x-8 gap-y-3">
          {[
            ["Total supplied", totals.supplied],
            ["Total available", totals.available],
            ["Total borrowed", totals.borrowed],
          ].map(([label, v]) => (
            <div key={label} className="text-right">
              <dt className="text-xs text-dim">{label}</dt>
              <dd className="font-mono text-2xl font-semibold text-good sm:text-3xl">{usdCompact(v as number)}</dd>
            </div>
          ))}
        </dl>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <Panel title="Earn Interest" sub="Supply privately for a variable yield. Withdraw any time." action="Deposit" cols={["Pool", "Supply APY", "Supplied"]}>
          {MARKETS.map((m) => (
            <Row
              key={m.asset}
              icon={<TokenIcon symbol={m.asset} />}
              title={m.asset}
              sub={`NEAR market · ${m.label}`}
              mid={<span className="text-good">{pct(marketSupplyApy(m))}</span>}
              right={usdCompact(m.totalSuppliedUsd)}
              onClick={() => setDetail({ market: m, mode: "supply" })}
            />
          ))}
          <MoreRow count={UPCOMING_ASSETS.length} names={UPCOMING_ASSETS.join(", ")} note="Cross-chain soon" />
          <PrivacyLine />
        </Panel>

        <Panel title="Get a Loan" sub="Borrow against your crypto without selling it, and without showing your position." action="Borrow" cols={["Collateral / Debt", "Borrow APY", "Max LTV"]}>
          {LOANS.map((l) => {
            const debt = marketBySymbol(l.debt);
            const coll = marketBySymbol(l.collateral);
            return (
              <Row
                key={`${l.collateral}-${l.debt}`}
                icon={<TokenPair a={l.collateral} b={l.debt} />}
                title={`${l.collateral} / ${l.debt}`}
                sub={`NEAR market · ${usdCompact(debt.totalSuppliedUsd - debt.totalBorrowedUsd)} available`}
                mid={<span className="text-good">{pct(marketBorrowApy(debt))}</span>}
                right={pct(coll.maxLtv).replace(".00", "")}
                onClick={() => setDetail({ market: debt, mode: "borrow", collateral: coll })}
              />
            );
          })}
          <MoreRow count={UPCOMING_ASSETS.length} names={UPCOMING_ASSETS.map((a) => `${a} pairs`).join(", ")} note="Cross-chain soon" />
          <PrivacyLine />
        </Panel>

        <Panel title={<>Multiply Your Yield {soon}</>} sub={`Loop collateral to amplify yield, up to ${Math.max(...LOOPS.map(loopMaxMult)).toFixed(1)}×.`} action="Loop" cols={["Loop", "Max net APY", "Max mult."]}>
          {LOOPS.map((l) => {
            const net = loopMaxNetApy(l);
            return (
              <Row
                key={l.id}
                icon={<TokenPair a={l.collateral} b={l.debt} />}
                title={`${l.collateral} / ${l.debt}`}
                sub={l.note}
                mid={<span className={net >= 0 ? "text-good" : "text-bad"}>{pct(net, true)}</span>}
                right={`${loopMaxMult(l).toFixed(1)}x`}
              />
            );
          })}
        </Panel>

        <Panel title={<>Boosted Yields {soon}</>} sub="Agent-run routes: a team in the enclave moves capital between yield markets for you." cols={["Route", "Rate", "Boost"]}>
          {BOOSTED.map((b) => {
            const agent = agentById(b.agentId);
            return (
              <Row
                key={b.id}
                icon={agent ? <AgentPortrait hue={agentHue(agent)} size={32} className="shrink-0 rounded-sm" /> : <TokenIcon symbol={b.asset} />}
                title={b.name}
                sub={`${b.side === "earn" ? "Earn" : "Borrow"} · ${agent?.name ?? "Agent"}`}
                mid={<span className={b.side === "earn" ? "text-good" : undefined}>{pct(b.baseApy)}</span>}
                right={<span className="text-coin">{b.boost}</span>}
              />
            );
          })}
        </Panel>
      </div>

      <MarketModal key={detail ? `${detail.market.asset}-${detail.mode}` : "none"} detail={detail} onClose={() => setDetail(null)} />
    </>
  );
}
