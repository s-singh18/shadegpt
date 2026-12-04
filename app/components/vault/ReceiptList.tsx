"use client";
// The private trade log: every evaluation, decrypted here. Each receipt carries the enclave
// measurement, the quote hash, and the model's signature when NEAR AI returned one.
import type { ReceiptStatus } from "@shade/shared";
import { useReceipts, useStrategies } from "@/lib/client/hooks";
import { Card, Mono, Pill, ago, fmtUnits, usd } from "../ui";

const TONE: Record<ReceiptStatus, "good" | "bad" | "warn" | "dim" | "accent"> = {
  hold: "dim",
  blocked: "bad",
  pending_approval: "accent",
  rejected: "dim",
  expired: "dim",
  simulated: "good",
  submitted: "good",
  failed: "bad",
  paused_drawdown: "warn",
  llm_invalid: "warn",
  error: "warn",
};

export function ReceiptList() {
  const { data } = useReceipts();
  const { data: strategies } = useStrategies();
  const names = new Map(strategies?.map((s) => [s.id, s.payload?.name ?? "strategy"]) ?? []);

  return (
    <Card title="Encrypted activity log">
      {!data ? (
        <p className="text-sm text-dim">Loading…</p>
      ) : data.length === 0 ? (
        <p className="text-sm text-dim">No activity yet. The agent evaluates strategies on a shared schedule.</p>
      ) : (
        <ul className="divide-y divide-line" data-testid="receipt-list">
          {data.map((r) => (
            <li key={r.id} className="py-3 text-sm">
              <details>
                <summary className="flex cursor-pointer list-none flex-wrap items-center gap-2">
                  <Pill tone={TONE[r.status]}>{r.status.replace("_", " ")}</Pill>
                  {r.proposal ? (
                    <span>
                      {usd(r.proposal.amountUsd)} {r.proposal.fromAsset} → {r.proposal.toAsset}
                      {r.proposal.source !== "llm" && <span className="text-faint"> ({r.proposal.source.replace("_", " ")})</span>}
                    </span>
                  ) : r.decision ? (
                    <span className="text-dim">{r.decision.action === "HOLD" ? "Hold" : `${r.decision.fromAsset} → ${r.decision.toAsset}`}</span>
                  ) : null}
                  <span className="text-faint">· {names.get(r.strategyId) ?? "strategy"}</span>
                  <span className="ml-auto text-xs text-faint">{ago(r.at)}</span>
                </summary>
                <div className="mt-3 space-y-2 rounded-sm border border-line bg-panel-2/50 p-3">
                  {r.decision?.reasoning && <p className="text-dim">“{r.decision.reasoning}”</p>}
                  {r.decision && r.decision.thesisConditionsMet.length > 0 && <p className="text-xs text-faint">Conditions met: {r.decision.thesisConditionsMet.join("; ")}</p>}
                  {r.note && <p className="text-xs">{r.note}</p>}
                  {r.guardrail && !r.guardrail.ok && (
                    <ul className="text-xs text-bad">
                      {r.guardrail.violations.map((v, i) => (
                        <li key={i}>✗ {v.message}</li>
                      ))}
                    </ul>
                  )}
                  {r.quote && (
                    <p className="text-xs text-faint">
                      Quote ({r.quote.provider}): {usd(r.quote.amountInUsd)} → {usd(r.quote.amountOutUsd)} · impact {r.quote.priceImpactBps.toFixed(0)} bps · tolerance{" "}
                      {r.quote.slippageToleranceBps} bps
                    </p>
                  )}
                  {r.signals.length > 0 && (
                    <p className="text-xs text-faint">
                      Signals:{" "}
                      {r.signals.map((s) => `${s.source}${s.ok ? ` ${Object.entries(s.values).map(([k, v]) => `${k}=${typeof v === "number" ? fmtUnits(v) : v}`).join(", ")}` : " unavailable"}`).join(" · ")}
                    </p>
                  )}
                  <div className="grid gap-1 border-t border-line pt-2 text-xs">
                    <div>
                      <span className="text-faint">Enclave ({r.attestation.mode}) measurement </span>
                      <Mono>{r.attestation.measurementHash.slice(0, 32)}…</Mono>
                    </div>
                    <div>
                      <span className="text-faint">Attestation quote hash </span>
                      <Mono>{r.attestationHash.slice(0, 32)}…</Mono>
                    </div>
                    {r.attestation.llm && (
                      <div>
                        <span className="text-faint">Model </span>
                        <Mono>{r.attestation.llm.modelId}</Mono>
                        {r.attestation.llm.signature ? (
                          <>
                            <span className="text-faint"> · signed by </span>
                            <Mono>{r.attestation.llm.signingAddress}</Mono>
                          </>
                        ) : (
                          <span className="text-faint"> · no inference signature</span>
                        )}
                      </div>
                    )}
                    {r.intentHash && (
                      <div>
                        <span className="text-faint">Intent </span>
                        <Mono>{r.intentHash}</Mono>
                      </div>
                    )}
                  </div>
                </div>
              </details>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
