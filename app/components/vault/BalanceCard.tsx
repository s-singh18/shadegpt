"use client";
import { ASSETS, allocationPct, drawdownPct } from "@shade/shared";
import { useSnapshot } from "@/lib/client/hooks";
import { Card, Pill, ago, fmtUnits, usd } from "../ui";

function DayChange({ pct }: { pct: number }) {
  if (Math.abs(pct) < 0.005) return <span className="text-dim">0.00% today</span>;
  return (
    <span className={pct > 0 ? "text-good" : "text-bad"}>
      {pct > 0 ? "▲" : "▼"} {Math.abs(pct).toFixed(2)}% today
    </span>
  );
}

export function BalanceCard() {
  const { data } = useSnapshot();
  const s = data?.snapshot;
  return (
    <Card
      title="Confidential balance"
      action={
        s ? (
          <Pill tone={s.balanceSource === "confidential" ? "good" : "warn"}>
            {s.balanceSource === "confidential" ? "encrypted shard" : s.balanceSource === "mock" ? "mock ledger" : "intents balance (public)"}
          </Pill>
        ) : null
      }
    >
      {!s ? (
        <p className="text-sm text-dim">Waiting for the agent&apos;s first sealed snapshot. It arrives after you activate a strategy.</p>
      ) : (
        <div data-testid="balance-card">
          <div className="flex items-baseline gap-3">
            <div className="text-3xl font-semibold tabular-nums">{usd(s.valueUsd)}</div>
            {s.dayStartValueUsd !== null && s.dayStartValueUsd > 0 && <DayChange pct={((s.valueUsd - s.dayStartValueUsd) / s.dayStartValueUsd) * 100} />}
          </div>
          <p className="mt-1 text-xs text-faint">
            Decrypted in this browser · snapshot {data?.updatedAt ? ago(data.updatedAt) : ""}
            {s.dayStartValueUsd !== null && drawdownPct(s.dayStartValueUsd, s.valueUsd) > 0 && ` · drawdown ${drawdownPct(s.dayStartValueUsd, s.valueUsd).toFixed(2)}%`}
          </p>
          <table className="mt-4 w-full text-sm">
            <thead className="text-left text-xs text-faint">
              <tr>
                <th className="py-1 font-normal">Asset</th>
                <th className="py-1 text-right font-normal">Balance</th>
                <th className="py-1 text-right font-normal">Price</th>
                <th className="py-1 text-right font-normal">Value</th>
                <th className="py-1 text-right font-normal">Alloc.</th>
              </tr>
            </thead>
            <tbody>
              {ASSETS.map((a) => {
                const alloc = allocationPct(s.balances, s.prices)[a];
                return (
                  <tr key={a} className="border-t border-line">
                    <td className="py-2 font-mono">{a}</td>
                    <td className="py-2 text-right font-mono tabular-nums">{fmtUnits(s.balances[a])}</td>
                    <td className="py-2 text-right font-mono tabular-nums text-dim">{usd(s.prices[a])}</td>
                    <td className="py-2 text-right font-mono tabular-nums">{usd(s.balances[a] * s.prices[a])}</td>
                    <td className="py-2 text-right">
                      <div className="ml-auto flex w-24 items-center gap-2">
                        <div className="h-1.5 flex-1 rounded bg-panel-2">
                          <div className="h-1.5 rounded bg-accent" style={{ width: `${Math.min(100, alloc)}%` }} />
                        </div>
                        <span className="w-9 text-right font-mono text-xs tabular-nums">{alloc.toFixed(0)}%</span>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
