"use client";
// Your positions and history. On a real pool the positions are decrypted in this tab with your key.
import { liquidationPrice } from "@shade/shared";
import { useState } from "react";
import { PERP_SYMBOLS, fmtPrice } from "@/lib/perps/markets";
import { ELSEWHERE, type HistoryRow, type OpenedPosition, type PerpsView, REFUSAL_TEXT, type WaitingPayout, livePnl } from "@/lib/perps/view";
import { parseAmount } from "../swap/common";
import { Button, ErrorNote, Pill, Tabs, cx, fmtUnits, tabPanelId } from "../ui";

export type BottomTab = "positions" | "orders" | "history";
const money = (micros: bigint) => fmtPrice(Number(micros) / 1e6);
const signed = (micros: bigint) => `${micros < 0n ? "−" : "+"}${money(micros < 0n ? -micros : micros)}`;
const Th = ({ children }: { children?: React.ReactNode }) => <th className="whitespace-nowrap px-3 py-2 text-left font-normal">{children}</th>;
const Td = ({ children, className }: { children: React.ReactNode; className?: string }) => <td className={cx("whitespace-nowrap px-3 py-2.5 font-mono", className)}>{children}</td>;
const SideTag = ({ market, isLong }: { market: number; isLong: boolean }) => (
  <>
    {PERP_SYMBOLS[market]} <span className={isLong ? "text-good" : "text-bad"}>{isLong ? "Long" : "Short"}</span>
  </>
);
const amounts = (p: { quote: bigint; base: bigint }) => `${fmtUnits(Number(p.quote) / 1e6)} USDC${p.base > 0n ? ` + ${fmtUnits(Number(p.base) / 1e9)} SOL` : ""}`;
const Quiet = ({ children }: { children: React.ReactNode }) => <p className="px-3 py-8 text-center text-sm text-faint">{children}</p>;

const KIND: Record<HistoryRow["kind"], string> = { opened: "Opened", closed: "Closed", liquidated: "Liquidated", added: "Added collateral" };

/** `empty` replaces "No open positions." while they can't be read. */
export function Positions({ view, empty, tab, onTab }: { view: PerpsView; empty?: string; tab: BottomTab; onTab: (t: BottomTab) => void }) {
  const { mids, params, live } = view;
  const waiting = !!view.busy || !!view.blocked;
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState<number | null>(null);
  const [text, setText] = useState("");
  const report = async (r: Promise<string | null>) => {
    setError(null);
    const e = await r;
    setError(e);
    return e === null;
  };
  const add = async (id: number) => {
    const n = parseAmount(text, "USDC");
    if (!n) return setError(REFUSAL_TEXT.empty);
    if (await report(view.add(id, n))) setAdding(null);
  };

  const row = (p: OpenedPosition) => {
    const { pos } = p;
    const pnl = livePnl(view, pos);
    const pct = (Number(pnl) / Number(pos.collateral)) * 100;
    return (
      <tr key={p.id} className="border-t border-line" data-testid="position-row">
        <Td>
          <SideTag market={pos.market} isLong={pos.isLong} /> {p.checking && <Pill tone="warn">liquidation check</Pill>}
        </Td>
        <Td>
          {fmtUnits(Number(pos.size) / 1e9)} <span className="text-faint">{money((pos.size * mids[pos.market]!) / 1_000_000_000n)}</span>
        </Td>
        <Td>{money(pos.entryPrice)}</Td>
        <Td>{money(mids[pos.market]!)}</Td>
        <Td className="text-warn">{money(liquidationPrice(pos, view.idx, params))}</Td>
        <Td>{money(pos.collateral)}</Td>
        <Td className={pnl >= 0n ? "text-good" : "text-bad"}>
          {signed(pnl)} ({pct.toFixed(1)}%)
        </Td>
        <Td>
          {adding === p.id ? (
            <form
              className="flex items-center gap-1.5"
              onSubmit={(e) => {
                e.preventDefault();
                void add(p.id);
              }}
            >
              <input
                autoFocus
                aria-label="USDC to add"
                inputMode="decimal"
                placeholder="USDC"
                value={text}
                onChange={(e) => setText(e.target.value.replace(",", "."))}
                className="w-20 rounded-sm border border-line bg-panel-2 px-2 py-1 text-sm outline-none focus:border-accent/60"
              />
              <Button type="submit" variant="ghost" className="px-2 py-1 text-xs" loading={view.busy === `add:${p.id}`} disabled={waiting || view.elsewhere}>
                Add
              </Button>
              <button type="button" className="px-1 text-xs text-dim hover:text-text" onClick={() => setAdding(null)}>
                Cancel
              </button>
            </form>
          ) : (
            <span className="flex gap-1.5">
              <Button
                variant="ghost"
                className="px-2 py-1 text-xs"
                disabled={waiting || view.elsewhere}
                title={view.elsewhere ? ELSEWHERE : undefined}
                onClick={() => {
                  setAdding(p.id);
                  setText("");
                  setError(null);
                }}
              >
                Add collateral
              </Button>
              <Button variant="ghost" className="px-2 py-1 text-xs" loading={view.busy === `close:${p.id}`} disabled={waiting} onClick={() => void report(view.close(p.id))}>
                Close
              </Button>
            </span>
          )}
        </Td>
      </tr>
    );
  };

  const payout = (p: WaitingPayout) => (
    <div key={p.id} className="flex flex-wrap items-center justify-between gap-2 border-t border-line px-3 py-2.5" data-testid="payout-row">
      <span>
        <span className="font-mono">{amounts(p)}</span> <span className="text-dim">from a closed position. {p.ready ? "It moves to your private balance by itself in a minute, or you can move it now." : "It moves to your private balance once this epoch settles."}</span>
      </span>
      {p.ready && (
        <Button variant="ghost" className="px-2 py-1 text-xs" loading={view.busy === `collect:${p.id}`} disabled={waiting} onClick={() => void report(view.collect(p.id))}>
          Move now
        </Button>
      )}
    </div>
  );

  return (
    <section className="rounded-md border border-line-bright/70 bg-panel/85 backdrop-blur" aria-label={live ? "Your positions" : "Your sample positions"}>
      <Tabs
        label="Your activity"
        idBase="perps"
        value={tab}
        onChange={onTab}
        tabs={[
          { value: "positions", label: `Positions (${view.positions.length})` },
          { value: "orders", label: "Orders" },
          { value: "history", label: "History" },
        ]}
      />
      <div id={tabPanelId("perps", tab)} role="tabpanel" aria-labelledby={`perps-tab-${tab}`} className="overflow-x-auto text-sm">
        {tab === "positions" &&
          (view.positions.length === 0 ? (
            <Quiet>{empty ?? "No open positions."}</Quiet>
          ) : (
            <table className="w-full">
              <thead className="text-xs text-faint">
                <tr>
                  <Th>Position</Th>
                  <Th>Size</Th>
                  <Th>Entry</Th>
                  <Th>Mark</Th>
                  <Th>Liquidation</Th>
                  <Th>Collateral</Th>
                  <Th>PnL after borrow</Th>
                  <Th />
                </tr>
              </thead>
              <tbody>{view.positions.map(row)}</tbody>
            </table>
          ))}
        {tab === "positions" && view.payouts.map(payout)}
        {tab === "orders" && <Quiet>Limit orders, take profit and stop loss are planned.</Quiet>}
        {tab === "history" &&
          (view.history.length === 0 ? (
            <Quiet>Nothing yet.</Quiet>
          ) : (
            <table className="w-full">
              <thead className="text-xs text-faint">
                <tr>
                  <Th>Time</Th>
                  <Th>Action</Th>
                  <Th>Position</Th>
                  <Th>Size</Th>
                  <Th>Price</Th>
                  <Th>Net after fees</Th>
                  <Th>USDC / SOL</Th>
                </tr>
              </thead>
              <tbody>
                {view.history.map((h) => (
                  <tr key={h.id} className="border-t border-line">
                    <Td className="text-dim">{new Date(h.at).toLocaleTimeString("en-US", { hour12: false })}</Td>
                    <Td className={h.kind === "liquidated" ? "text-warn" : undefined}>{KIND[h.kind]}</Td>
                    <Td>
                      <SideTag market={h.market} isLong={h.isLong} />
                    </Td>
                    <Td>{fmtUnits(Number(h.size) / 1e9)}</Td>
                    <Td>{h.price === null || h.kind === "added" ? "–" : money(h.price)}</Td>
                    <Td className={h.net === null ? "text-faint" : h.net >= 0n ? "text-good" : "text-bad"}>{h.net === null ? "–" : signed(h.net)}</Td>
                    <Td className="text-dim">
                      {h.kind === "liquidated" && !h.payout
                        ? "what was left is in your private balance"
                        : h.payout
                        ? `received ${amounts(h.payout)}`
                        : `put in ${fmtUnits(Number(h.amount ?? 0n) / 1e6)} USDC`}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </table>
          ))}
      </div>
      {live && tab === "history" && <p className="px-3 pt-2 text-xs text-faint">Kept in this tab only: reloading the page clears it. Your positions stay.</p>}
      <div className="px-3 pb-2">
        <ErrorNote error={error} />
      </div>
    </section>
  );
}
