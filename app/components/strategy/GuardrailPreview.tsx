"use client";
// Try a hypothetical trade against the levers. This runs validateDecision, the exact function
// the enclave runs before signing, on your latest portfolio snapshot (or a $10k USDC example).
import { type Amounts, type Asset, type Levers, type Violation, validateDecision } from "@shade/shared";
import { useState } from "react";
import { usd } from "../ui";
import { APP_ASSETS } from "./LeverPanel";

/**
 * The violations worth showing. A trade the balance can't cover is already refused, and its
 * allocation and reserve-floor checks describe a portfolio that can't exist ("SOL would be 6320%",
 * "would leave $-198.23"), so those are left out. Display only: the enclave's result is unchanged.
 */
export function shownViolations(v: Violation[]): Violation[] {
  if (!v.some((x) => x.rule === "insufficient_balance")) return v;
  return v.filter((x) => x.rule !== "max_allocation" && x.rule !== "reserve_floor");
}

export function GuardrailPreview({
  levers,
  balances,
  prices,
  unreadable = false,
}: {
  levers: Levers;
  balances: Amounts | null;
  prices: Amounts | null;
  /** The latest snapshot is an error snapshot: the agent couldn't read your balance, so the example stands in. */
  unreadable?: boolean;
}) {
  const [to, setTo] = useState<Asset>("SOL");
  const [amount, setAmount] = useState(200);
  const b = balances ?? { USDC: 10_000, NEAR: 0, ETH: 0, SOL: 0 };
  const px = prices ?? { USDC: 1, NEAR: 3.2, ETH: 3400, SOL: 165 };
  const r = validateDecision(
    { action: "SWAP", fromAsset: "USDC", toAsset: to, amountUsd: amount, confidence: 1, thesisConditionsMet: [], reasoning: "preview" },
    { levers, balances: b, prices: px, paused: false, dayStartValueUsd: null, quote: null, requireQuote: false, now: 0, lifetimeTrades: 0, tradesToday: 0, lastTradeAt: null, exit: false }, // a fresh strategy: no quote, no trades yet
  );
  return (
    <div className="space-y-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-dim">If the model proposed</span>
        <input
          type="number"
          aria-label="Preview amount (USD)"
          className="w-24 rounded-sm border border-line-bright bg-panel-2 px-2 py-1 font-mono"
          value={amount}
          min={1}
          onChange={(e) => setAmount(Math.max(1, Number(e.target.value)))}
        />
        <span className="text-dim">USDC →</span>
        <select aria-label="Preview target asset" className="rounded-sm border border-line-bright bg-panel-2 px-2 py-1" value={to} onChange={(e) => setTo(e.target.value as Asset)}>
          {APP_ASSETS.filter((a) => a !== "USDC").map((a) => (
            <option key={a}>{a}</option>
          ))}
        </select>
      </div>
      {r.ok ? (
        <p className="rounded-sm border border-good/40 bg-good/5 px-2 py-1 font-mono text-xs uppercase text-good">✓ Allowed: {usd(amount)} would go to the solvers for a quote</p>
      ) : (
        <ul className="space-y-1" data-testid="guardrail-violations">
          {shownViolations(r.violations).map((v, i) => (
            <li key={i} className="flex gap-2 text-bad">
              <span>✗</span>
              <span>{v.message}</span>
            </li>
          ))}
        </ul>
      )}
      <p className="text-xs text-faint">
        Against {balances ? "your latest portfolio snapshot" : "an example $10,000 USDC portfolio"}
        {!balances && unreadable ? " (the agent can't read your balance right now)" : ""}. Slippage and quote checks run in the enclave against live
        solver quotes.
      </p>
    </div>
  );
}
