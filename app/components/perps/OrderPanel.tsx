"use client";
import { useState } from "react";
import { type PerpSymbol, fmtPrice } from "@/lib/perps/markets";
import { ELSEWHERE, type PerpsView, REFUSAL_TEXT, previewOn, refusalText, sliderMaxX100 } from "@/lib/perps/view";
import { human, parseAmount } from "../swap/common";
import { Button, ErrorNote, Pill, cx, fmtUnits } from "../ui";

const money = (micros: bigint) => fmtPrice(Number(micros) / 1e6);
const tiny = (micros: bigint) => (micros > 0n && micros < 10_000n ? "< $0.01" : money(micros));

const Row = ({ label, children }: { label: string; children: React.ReactNode }) => (
  <div className="flex items-baseline justify-between gap-3">
    <dt className="text-dim">{label}</dt>
    <dd className="text-right font-mono">{children}</dd>
  </div>
);

/** What has to happen before an order can: connect, unlock, shield. */
export interface Gate {
  label: string;
  hint?: string;
  loading?: boolean;
  onClick?: () => void;
}

export function OrderPanel({ market, symbol, view, gate, onOpened }: { market: number; symbol: PerpSymbol; view: PerpsView; gate: Gate | null; onOpened: () => void }) {
  const { params, quotes, live } = view;
  const [isLong, setIsLong] = useState(true);
  const [text, setText] = useState("");
  const [lev, setLev] = useState(20); // tenths
  const [error, setError] = useState<string | null>(null);

  const levX100 = BigInt(lev * 10);
  const poolMax = Number(params.markets[market]!.maxLeverageX100) / 100;
  const maxLev = sliderMaxX100(params.markets[market]!.maxLeverageX100) / 10;
  const collateral = parseAmount(text, "USDC");
  const order = { market, isLong, collateral: collateral ?? 0n, leverageX100: levX100 };
  const p = collateral ? previewOn(view, order) : null;
  const { full } = view;
  const closed = params.markets[market]!.maxSideValueQuote === 0n;
  const refusal = gate ? null : (view.blocked ?? (view.elsewhere ? ELSEWHERE : closed ? refusalText("market-cap", params, market, view.paused) : full ? REFUSAL_TEXT.slots : p?.refusal ? refusalText(p.refusal, params, market) : null));
  const opening = view.busy === "open";

  // The fee comes on top of the collateral, so Max leaves room for it, at a slightly worse price.
  const spendable = ((view.usdc ?? 0n) * 1_000_000n) / (1_000_000n + (levX100 + 10n) * params.openCloseFeeBps);
  const setShare = (pct: bigint) => {
    const n = (spendable * pct) / 100n;
    setText(String(Math.floor(human(n, "USDC") * 100) / 100));
    setError(null);
  };
  const q = quotes[market]!;

  async function submit() {
    setError(null);
    const r = await view.open(order);
    if (r) return setError(r);
    setText("");
    onOpened();
  }

  return (
    <section aria-label="Order" className="rounded-md border border-line-bright/70 bg-panel/85 p-4 backdrop-blur" data-testid="order-panel">
      <div className="grid grid-cols-2 gap-1 rounded-sm border border-line bg-panel-2/60 p-1" role="group" aria-label="Side">
        {[true, false].map((l) => (
          <button
            key={String(l)}
            type="button"
            aria-pressed={isLong === l}
            onClick={() => {
              setIsLong(l);
              setError(null);
            }}
            className={cx("rounded-sm py-2 text-sm font-semibold transition", isLong === l ? (l ? "bg-good text-ink" : "bg-bad text-ink") : "text-dim hover:text-text")}
          >
            {l ? "Long" : "Short"}
          </button>
        ))}
      </div>

      <div className="mt-3 flex items-center gap-4 text-sm">
        <span className="font-semibold">Market</span>
        <span className="flex items-center gap-1.5 text-faint">
          Limit, TP/SL <Pill>Planned</Pill>
        </span>
      </div>

      <div className="mt-3 rounded-sm border border-line bg-panel-2/60 p-3">
        <div className="flex items-center justify-between text-xs text-dim">
          <label htmlFor="perp-collateral">Collateral</label>
          <span className="font-mono">{view.usdc === null ? "locked" : money(view.usdc)} {live ? "private balance" : "sample balance"}</span>
        </div>
        <div className="mt-1 flex items-center gap-2">
          <input
            id="perp-collateral"
            inputMode="decimal"
            autoComplete="off"
            placeholder="0.00"
            value={text}
            onChange={(e) => {
              setText(e.target.value.replace(",", "."));
              setError(null);
            }}
            className="min-w-0 flex-1 bg-transparent font-mono text-2xl outline-none placeholder:text-faint"
          />
          <span className="font-mono text-sm text-dim">USDC</span>
        </div>
        <div className="mt-2 flex gap-1.5">
          {([25n, 50n, 100n] as const).map((s) => (
            <button key={String(s)} type="button" onClick={() => setShare(s)} className="rounded-sm border border-line px-2 py-0.5 font-mono text-xs text-dim hover:border-accent/60 hover:text-accent">
              {s === 100n ? "Max" : `${s}%`}
            </button>
          ))}
        </div>
      </div>

      <div className="mt-4">
        <div className="flex items-center justify-between text-sm">
          <label htmlFor="perp-leverage" className="text-dim">
            Leverage
          </label>
          <span className="font-mono font-semibold">{(lev / 10).toFixed(1)}x</span>
        </div>
        <input
          id="perp-leverage"
          type="range"
          min={11}
          max={maxLev}
          step={1}
          value={lev}
          aria-valuetext={`${(lev / 10).toFixed(1)}x`}
          onChange={(e) => setLev(Number(e.target.value))}
          className="mt-1 w-full accent-accent"
        />
        <div className="flex justify-between font-mono text-[11px] text-faint">
          <span>1.1x</span>
          <span>{(maxLev / 10).toFixed(1)}x</span>
        </div>
        <p className="mt-1 text-xs text-faint">The pool refuses anything over {poolMax}x at the price when your order lands, so this stops just short of it.</p>
      </div>

      <dl className="mt-4 space-y-1.5 border-t border-dashed border-line pt-3 text-sm">
        <Row label="Size">{p ? `${fmtUnits(Number(p.size) / 1e9)} ${symbol} (${money(p.value)})` : "–"}</Row>
        <Row label="Entry price">{money(isLong ? q.ask : q.bid)}</Row>
        <Row label="Liquidation price">{p ? <span className="text-warn">{money(p.liquidationPrice)}</span> : "–"}</Row>
        <Row label="Open fee">{p ? tiny(p.fee) : `${Number(params.openCloseFeeBps) / 100}%`}</Row>
        <Row label="Borrow per hour">{p ? tiny(p.borrowPerHour) : "–"}</Row>
        <Row label="Profit">{isLong && params.markets[market]!.baseBacked ? "paid in SOL, no cap" : p?.maxProfit ? `in USDC, up to ${money(p.maxProfit)}` : "in USDC, up to 100% of size"}</Row>
      </dl>

      {gate ? (
        <>
          <Button className="mt-4 w-full py-3" loading={gate.loading} disabled={!gate.onClick || gate.loading} onClick={gate.onClick}>
            {gate.label}
          </Button>
          {gate.hint && <p className="mt-2 text-xs text-dim">{gate.hint}</p>}
        </>
      ) : (
        <Button className="mt-4 w-full py-3" variant={isLong ? "good" : "danger"} loading={opening} disabled={!p?.ok || full || closed || view.elsewhere || !!view.blocked || !!view.busy} onClick={() => void submit()}>
          {opening ? "Order landing…" : collateral ? `Open ${live ? "" : "sample "}${isLong ? "long" : "short"}` : "Enter an amount"}
        </Button>
      )}
      {refusal && <p className="mt-2 text-xs text-warn">{refusal}</p>}
      <ErrorNote error={error} />
    </section>
  );
}
