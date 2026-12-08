"use client";
// One agent's Copilot queue. Approving signs the proposal hash with your wallet (NEP-413). The enclave checks
// that signature, re-quotes and re-runs every guardrail before it signs the intent.
import { NEP413_RECIPIENT, approvalMessage, toB64 } from "@shade/shared";
import { useState } from "react";
import { api } from "@/lib/client/api";
import { type OpenedApproval, useApprovals } from "@/lib/client/hooks";
import { useApp } from "../Providers";
import { Button, Card, ErrorNote, Pill, ago, fmtUnits, usd, useNow } from "../ui";

function Countdown({ until, now }: { until: number; now: number }) {
  const s = Math.max(0, Math.round((until - now) / 1000));
  return <span className="font-mono tabular-nums">{Math.floor(s / 60)}:{String(s % 60).padStart(2, "0")}</span>;
}

function ApprovalCard({ a, now, onDone }: { a: OpenedApproval; now: number; onDone: () => void }) {
  const { requireWallet } = useApp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const r = a.request;
  if (!r) return <li className="py-3 text-sm text-dim">Sealed proposal (not readable in this browser)</li>;
  const pending = a.status === "pending" && a.expiresAt > now;

  const decide = async (decision: "approve" | "reject") => {
    setBusy(true);
    setError(null);
    try {
      let signed = null;
      if (decision === "approve") {
        const w = await requireWallet();
        const nonce = crypto.getRandomValues(new Uint8Array(32));
        const s = await w.signMessage({ message: approvalMessage(r.id, r.proposalHash), recipient: NEP413_RECIPIENT, nonce });
        signed = { publicKey: s.publicKey, signature: s.signature, nonce: toB64(nonce) };
      }
      await api.decide(a.id, decision, signed);
      onDone();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <li className="space-y-3 py-4" data-testid="approval-card">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-lg font-semibold">
          {usd(r.proposal.amountUsd)} {r.proposal.fromAsset} → {r.proposal.toAsset}
        </span>
        <Pill tone={pending ? "accent" : a.status === "executed" ? "good" : a.status === "failed" ? "bad" : "dim"}>{pending ? "awaiting you" : a.status}</Pill>
        {r.proposal.source !== "llm" && <Pill tone="warn">{r.proposal.source.replace("_", " ")}</Pill>}
        <span className="ml-auto text-xs text-faint">{ago(a.createdAt)}</span>
      </div>
      <p className="text-sm text-dim">“{r.proposal.reasoning}”</p>
      <div className="grid gap-1 text-xs text-faint sm:grid-cols-2">
        <span>
          Sell {fmtUnits(r.proposal.amountIn)} {r.proposal.fromAsset}
        </span>
        <span>
          Quote: {usd(r.quote.amountInUsd)} → {usd(r.quote.amountOutUsd)} ({r.quote.priceImpactBps.toFixed(0)} bps)
        </span>
        <span>Max slippage {r.quote.slippageToleranceBps} bps</span>
        <span>Guardrails: {r.guardrail.ok ? "all passed" : "failed"}</span>
      </div>
      {pending && (
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="good" disabled={busy} onClick={() => void decide("approve")}>
            {busy ? "Waiting for wallet…" : "Approve & sign"}
          </Button>
          <Button variant="ghost" disabled={busy} onClick={() => void decide("reject")}>
            Reject
          </Button>
          <span className="text-xs text-faint">
            expires in <Countdown until={a.expiresAt} now={now} />
          </span>
        </div>
      )}
      {a.status === "approved" && <p className="text-xs text-dim">Approved. The enclave will re-check and execute on its next run.</p>}
      <ErrorNote error={error} />
    </li>
  );
}

/** Hidden for an Autopilot agent that has never asked for approval. */
export function AgentApprovals({ strategyId, copilot }: { strategyId: string; copilot: boolean }) {
  const { data: all, reload } = useApprovals();
  const data = all?.filter((a) => a.strategyId === strategyId);
  const now = useNow();
  const isPending = (a: OpenedApproval) => a.status === "pending" && a.expiresAt > now;
  const pending = data?.filter(isPending) ?? [];
  const history = data?.filter((a) => !isPending(a)) ?? [];
  if (!copilot && data?.length === 0) return null;
  return (
    <div className="space-y-6">
      <Card collapsible title={`Awaiting approval (${pending.length})`}>
        {!data ? (
          <p className="text-sm text-dim">Loading…</p>
        ) : pending.length === 0 ? (
          <p className="text-sm text-dim">Nothing to approve. In Copilot mode this agent puts its proposals here for you to sign.</p>
        ) : (
          <ul className="divide-y divide-line">
            {pending.map((a) => (
              <ApprovalCard key={a.id} a={a} now={now} onDone={() => void reload()} />
            ))}
          </ul>
        )}
      </Card>
      {history.length > 0 && (
        <Card collapsible title="Approval history">
          <ul className="divide-y divide-line">
            {history.map((a) => (
              <ApprovalCard key={a.id} a={a} now={now} onDone={() => void reload()} />
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}
