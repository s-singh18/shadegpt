"use client";
// What an owner sees about their agent. Financial numbers are computed in this browser from the
// agent's own sealed receipts; nothing here comes from our server in plaintext.
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { AGENT_TYPES, type AgentType } from "@/lib/agentTypes";
import { api } from "@/lib/client/api";
import { type OpenedStrategy, useApprovals, useReceipts, useSnapshot } from "@/lib/client/hooks";
import { forgetStrategy } from "@/lib/client/memory";
import { useApp } from "../Providers";
import { Button, Card, ErrorNote, Pill, ago, cx, usd } from "../ui";

function Stat({ label, value, tone }: { label: string; value: string; tone?: "good" | "bad" }) {
  return (
    <div className="rounded-sm border border-line bg-panel-2/60 px-3 py-2">
      <div className="font-mono text-[10px] uppercase text-faint">{label}</div>
      <div className={cx("mt-0.5 font-mono text-lg tabular-nums", tone === "good" && "text-good", tone === "bad" && "text-bad")}>{value}</div>
    </div>
  );
}

function FinancialStats({ id }: { id: string }) {
  const { data: receipts } = useReceipts();
  const { data: snap } = useSnapshot();
  const mine = (receipts ?? []).filter((r) => r.strategyId === id).sort((a, b) => a.at - b.at);
  const trades = mine.filter((r) => r.status === "simulated" || r.status === "submitted");
  const blocked = mine.filter((r) => r.status === "blocked").length;
  const volume = trades.reduce((s, r) => s + (r.quote?.amountInUsd ?? r.proposal?.amountUsd ?? 0), 0);
  const pnl = mine.length >= 2 ? mine[mine.length - 1].portfolioValueUsd - mine[0].portfolioValueUsd : null;
  const health = snap?.snapshot?.strategies.find((s) => s.id === id);
  return (
    <div data-testid="agent-metrics">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
        <Stat label="PnL*" value={pnl === null ? "—" : `${pnl >= 0 ? "+" : "−"}${usd(Math.abs(pnl))}`} tone={pnl === null ? undefined : pnl >= 0 ? "good" : "bad"} />
        <Stat label="Trades made" value={receipts ? String(trades.length) : "…"} />
        <Stat label="Blocked by guardrails" value={receipts ? String(blocked) : "…"} />
        <Stat label="Volume" value={receipts ? usd(volume) : "…"} />
        <Stat label="Last evaluated" value={health?.lastEvalAt ? ago(health.lastEvalAt) : "—"} />
      </div>
      <p className="mt-2 text-xs text-faint">*Change in your portfolio value between this agent&apos;s first and latest receipt. Per-agent PnL comes later.</p>
    </div>
  );
}

const PAUSE_REASON: Record<string, string> = {
  idle: "Stood down: it held too many times in a row. Resume when you want it to look again.",
  complete: "Complete: it reached its Max trades limit. Raise the limit before resuming, or it pauses again.",
  drawdown: "Paused by the daily drawdown limit.",
};

/** Why the agent paused itself, or the model's advice to pause. Read from sealed data in this browser. */
function PauseNote({ id, status, onPause }: { id: string; status: string; onPause: () => void }) {
  const { data: receipts } = useReceipts();
  const { data: snap } = useSnapshot();
  const reason = snap?.snapshot?.strategies.find((s) => s.id === id)?.pausedReason ?? null;
  if (status !== "active") {
    return reason && PAUSE_REASON[reason] ? <p className="mb-3 text-sm text-warn">{PAUSE_REASON[reason]}</p> : null;
  }
  // The newest model decision only: an older suggestion the model has since dropped is stale.
  const latest = (receipts ?? []).filter((r) => r.strategyId === id && r.decision).sort((a, b) => b.at - a.at)[0];
  const suggestion = latest?.decision?.suggestPause?.reason;
  if (!suggestion) return null;
  return (
    <div className="mb-3 flex flex-wrap items-center gap-3 rounded-sm border border-line bg-panel-2/60 px-3 py-2 text-sm">
      <span className="flex-1">
        <span className="text-warn">The agent suggests pausing:</span> {suggestion}
      </span>
      <Button variant="ghost" onClick={onPause}>
        Pause
      </Button>
    </div>
  );
}

function PlaceholderStats({ type }: { type: AgentType }) {
  return (
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
      {AGENT_TYPES[type].metrics.map((m) => (
        <Stat key={m} label={m} value="—" />
      ))}
    </div>
  );
}

/** Metrics plus the owner's controls: pause, resume, delete. */
export function AgentMetrics({ agent }: { agent: OpenedStrategy }) {
  const type = agent.payload?.agentType ?? "financial";
  const router = useRouter();
  const { accountId } = useApp();
  const { data: approvals } = useApprovals();
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState(agent.status);
  // Forget pauses the agent from the Memory card; follow the server's status when it changes.
  useEffect(() => setStatus(agent.status), [agent.status]);
  const pending = approvals?.filter((a) => a.status === "pending" && a.request?.strategyId === agent.id).length ?? 0;

  const act = async (fn: () => Promise<unknown>, after?: () => void) => {
    setError(null);
    try {
      await fn();
      after?.();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <Card
      id="metrics"
      collapsible
      title="Your agent · metrics"
      action={
        <div className="flex flex-wrap items-center gap-2">
          {status === "active" ? <Pill tone="good">active</Pill> : <Pill tone="warn">paused</Pill>}
          {agent.payload && <Pill tone="accent">{agent.payload.levers.autonomy}</Pill>}
          {pending > 0 && (
            <a href="#approvals">
              <Pill tone="accent">{pending} awaiting you ↓</Pill>
            </a>
          )}
        </div>
      }
    >
      <ErrorNote error={error} />
      <PauseNote id={agent.id} status={status} onPause={() => void act(() => api.setStrategyStatus(agent.id, "paused"), () => setStatus("paused"))} />
      {type === "financial" ? <FinancialStats id={agent.id} /> : <PlaceholderStats type={type} />}
      <div className="mt-4 flex flex-wrap gap-2 border-t border-dashed border-line pt-3">
        {status === "active" ? (
          <Button variant="ghost" onClick={() => void act(() => api.setStrategyStatus(agent.id, "paused"), () => setStatus("paused"))}>
            Pause
          </Button>
        ) : (
          <Button variant="good" onClick={() => void act(() => api.setStrategyStatus(agent.id, "active"), () => setStatus("active"))}>
            Resume
          </Button>
        )}
        <Button
          variant="danger"
          onClick={() => {
            if (confirm("Terminate this agent and delete all its receipts and memory?"))
              void act(
                async () => {
                  await api.deleteStrategy(agent.id);
                  if (accountId) await forgetStrategy(accountId, agent.id, { deleted: true }).catch(() => {});
                },
                () => router.push("/agents/mine"),
              );
          }}
        >
          Terminate
        </Button>
      </div>
    </Card>
  );
}
