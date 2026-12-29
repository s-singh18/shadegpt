"use client";
// One agent's Copilot queue. Approving signs the proposal hash with your Solana wallet (a signed message). The enclave checks
// that signature, re-quotes and re-runs every guardrail before it signs the intent.
import { NEP413_RECIPIENT, approvalMessage, toB64 } from "@shade/shared";
import { useState } from "react";
import { useAction } from "@/lib/client/action";
import { type ApprovalStatus, api } from "@/lib/client/api";
import { type OpenedApproval, pollKeys, useApprovals } from "@/lib/client/hooks";
import { ledgerCapIssue } from "@/lib/client/ledgerCaps";
import { watchUntil } from "@/lib/client/toast";
import { useApp } from "../Providers";
import { usePrivateBalance } from "../swap/common";
import { Button, Card, ErrorNote, Loading, Modal, Pill, ago, fmtUnits, usd, useNow } from "../ui";

function Countdown({ until, now }: { until: number; now: number }) {
  const s = Math.max(0, Math.round((until - now) / 1000));
  return <span className="font-mono tabular-nums">{Math.floor(s / 60)}:{String(s % 60).padStart(2, "0")}</span>;
}

const DID_NOT_EXECUTE: Partial<Record<ApprovalStatus, string>> = {
  failed: "The enclave re-checked it and didn't trade. The activity log says why.",
  expired: "It expired before the agent's next run.",
  rejected: "It was rejected before the agent ran.",
};

/** After an approval, wait for the agent's next run to execute it (or refuse it). */
function watchExecution(accountId: string, id: string) {
  watchUntil<OpenedApproval[]>({
    key: pollKeys.approvals(accountId),
    id: `execute:${id}`,
    check: (list) => {
      const status = list?.find((x) => x.id === id)?.status;
      if (status === "executed") return "ok";
      return status && status in DID_NOT_EXECUTE ? "fail" : null;
    },
    pending: "Waiting for the agent to execute the trade",
    success: () => ({ title: "Trade executed" }),
    failure: (list) => {
      const status = list?.find((x) => x.id === id)?.status;
      return { title: "Trade didn't execute", body: status ? DID_NOT_EXECUTE[status] : undefined };
    },
  });
}

function ApprovalCard({ a, now, onDone }: { a: OpenedApproval; now: number; onDone: () => Promise<void> }) {
  const { accountId, requireWallet } = useApp();
  const { run, busy } = useAction();
  // Approve has two waits: the wallet's signature, then our API.
  const [phase, setPhase] = useState<"signing" | "submitting">("signing");
  const [error, setError] = useState<string | null>(null);
  const { ledger } = usePrivateBalance();
  const r = a.request;
  if (!r) return <li className="py-3 text-sm text-dim">Sealed proposal (not readable in this browser)</li>;
  const pending = a.status === "pending" && a.expiresAt > now;
  // The code guardrails ran in the enclave; the caps you set on chain are checked here too, since
  // the enclave refuses a trade over them at execution.
  const capIssue = pending ? ledgerCapIssue(r.proposal, ledger, now) : null;

  const decide = async (decision: "approve" | "reject") => {
    setError(null);
    setPhase("signing");
    const res = await run(
      decision,
      async () => {
        let signed = null;
        if (decision === "approve") {
          const w = await requireWallet();
          const nonce = crypto.getRandomValues(new Uint8Array(32));
          const s = await w.signMessage({ message: approvalMessage(r.id, r.proposalHash), recipient: NEP413_RECIPIENT, nonce });
          signed = { publicKey: s.publicKey, signature: s.signature, nonce: toB64(nonce) };
          setPhase("submitting");
        }
        await api.decide(a.id, decision, signed);
      },
      {
        reload: [onDone],
        success: decision === "approve" ? "Approved. Executes on the agent's next run" : "Proposal rejected",
        // The card shows the error next to the proposal it belongs to.
        errorToast: false,
        then: () => {
          if (decision === "approve" && accountId) watchExecution(accountId, a.id);
        },
      },
    );
    if (res && !res.ok && !res.cancelled) setError(res.error);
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
        {/* You approve the dollar amount. The enclave converts it at the price when it executes, so the token amount can differ a little. */}
        <span title={`You approve ${usd(r.proposal.amountUsd)}. The ${r.proposal.fromAsset} amount is worked out again at the price when the trade executes.`}>
          Sell ≈{fmtUnits(r.proposal.amountIn)} {r.proposal.fromAsset} (estimate, set at execution)
        </span>
        <span>
          Quote: {usd(r.quote.amountInUsd)} → {usd(r.quote.amountOutUsd)} ({r.quote.priceImpactBps.toFixed(0)} bps)
        </span>
        <span>Max slippage {r.quote.slippageToleranceBps} bps</span>
        <span>Guardrails: {r.guardrail.ok ? "all passed" : "failed"}</span>
        {ledger && ledger.maxTradesPerDay > 0 && pending && <span className={capIssue ? "text-warn" : undefined}>On-chain caps: {capIssue ? "over" : "within"}</span>}
      </div>
      {capIssue && (
        <p className="text-xs text-warn" data-testid="approval-cap-issue">
          {capIssue} The agent would refuse it at execution. Raise the cap in Agent access, or reject it.
        </p>
      )}
      {pending && (
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="good" loading={busy === "approve"} disabled={!!busy || !!capIssue} onClick={() => void decide("approve")}>
            {busy === "approve" ? (phase === "signing" ? "Confirm in wallet…" : "Submitting…") : "Approve & sign"}
          </Button>
          <Button variant="ghost" loading={busy === "reject"} disabled={!!busy} onClick={() => void decide("reject")}>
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
  const { run, busy } = useAction();
  const [confirming, setConfirming] = useState(false);
  const [clearError, setClearError] = useState<string | null>(null);
  const isPending = (a: OpenedApproval) => a.status === "pending" && a.expiresAt > now;
  const pending = data?.filter(isPending) ?? [];
  const history = data?.filter((a) => !isPending(a)) ?? [];
  if (!copilot && data?.length === 0) return null;

  async function clearHistory() {
    setClearError(null);
    const res = await run("clear-approvals", () => api.clearApprovalHistory(strategyId), {
      reload: [reload],
      success: "Approval history cleared",
      errorToast: false,
    });
    if (res?.ok) setConfirming(false);
    else if (res && !res.cancelled) setClearError(res.error);
  }
  return (
    <div className="space-y-6">
      <Card collapsible title={`Awaiting approval (${pending.length})`}>
        {!data ? (
          <Loading className="text-sm" />
        ) : pending.length === 0 ? (
          <p className="text-sm text-dim">Nothing to approve. In Copilot mode this agent puts its proposals here for you to sign.</p>
        ) : (
          <ul className="divide-y divide-line">
            {pending.map((a) => (
              <ApprovalCard key={a.id} a={a} now={now} onDone={reload} />
            ))}
          </ul>
        )}
      </Card>
      {history.length > 0 && (
        <Card
          collapsible
          title="Approval history"
          action={
            <Button variant="ghost" disabled={!!busy} onClick={() => setConfirming(true)}>
              Clear
            </Button>
          }
        >
          <Modal open={confirming} onClose={() => !busy && setConfirming(false)} title="Clear approval history?">
            <div className="space-y-4 text-sm">
              <p className="text-dim">
                This permanently deletes this agent&apos;s finished proposals (executed, failed, rejected and expired). Proposals still
                awaiting you, or approved and waiting to execute, stay. It does not touch the agent&apos;s memory or activity log.
              </p>
              <div className="flex flex-wrap justify-end gap-2">
                <Button variant="ghost" onClick={() => setConfirming(false)} disabled={!!busy}>
                  Cancel
                </Button>
                <Button onClick={() => void clearHistory()} loading={busy === "clear-approvals"} disabled={!!busy}>
                  Clear history
                </Button>
              </div>
              <ErrorNote error={clearError} />
            </div>
          </Modal>
          <ul className="divide-y divide-line">
            {history.map((a) => (
              <ApprovalCard key={a.id} a={a} now={now} onDone={reload} />
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}
