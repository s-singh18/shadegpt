"use client";
// What an owner sees about their agent. Financial numbers are computed in this browser from the
// agent's own sealed receipts; nothing here comes from our server in plaintext.
import { useRouter } from "next/navigation";
import { useState } from "react";
import type { StrategyHealth } from "@shade/shared";
import { AGENT_TYPES, type AgentType } from "@/lib/agentTypes";
import { useAction } from "@/lib/client/action";
import { api } from "@/lib/client/api";
import { type OpenedStrategy, pollKeys, useApprovals, useReceipts, useSnapshot } from "@/lib/client/hooks";
import { clearLog, deleteRevisions, forgetStrategy, logClearedKey } from "@/lib/client/memory";
import { reloadPoll } from "@/lib/client/poll";
import { watchUntil } from "@/lib/client/toast";
import { useApp } from "../Providers";
import { Button, Card, ErrorNote, Modal, Pill, ago, cx, usd } from "../ui";

type SnapshotData = NonNullable<ReturnType<typeof useSnapshot>["data"]>;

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
  // A receipt written before balances could be read (an error) carries $0; counting from it would
  // report the whole portfolio as profit, so only valued receipts count (as in memory.ts).
  const valued = mine.filter((r) => r.portfolioValueUsd > 0);
  const pnl = valued.length >= 2 ? valued[valued.length - 1].portfolioValueUsd - valued[0].portfolioValueUsd : null;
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
  complete: "Complete: it reached its Max lifetime trades limit. Raise the limit before resuming, or it pauses again.",
  drawdown: "Paused by the daily drawdown limit.",
  blocked:
    "Stood down: the guardrails kept refusing its proposals (or it is on Autopilot without Max lifetime trades). Check the activity log, adjust the levers or the brief, then resume.",
  failing: "Stood down: execution failed several times in a row. Check your trading account's balances, then resume.",
};

/** Why the agent paused itself, in words; "complete" names the agent's own trade count, since the activity log may not show every trade. */
function pauseReasonText(h: StrategyHealth | undefined): string | null {
  const reason = h?.pausedReason;
  if (!reason) return null;
  if (reason === "complete" && h.lifetimeTrades !== undefined && h.maxLifetimeTrades !== undefined) {
    return `Complete: it made ${h.lifetimeTrades} of ${h.maxLifetimeTrades} allowed trades (Max lifetime trades). Raise Max lifetime trades before resuming, or Restart to run it again from 0.`;
  }
  return PAUSE_REASON[reason] ?? null;
}

/** Why the agent paused itself, or the model's advice to pause. Read from sealed data in this browser. */
function PauseNote({ id, status, onPause, loading, disabled }: { id: string; status: string; onPause: () => void; loading: boolean; disabled: boolean }) {
  const { data: receipts } = useReceipts();
  const { data: snap } = useSnapshot();
  const reasonText = pauseReasonText(snap?.snapshot?.strategies.find((s) => s.id === id));
  if (status !== "active") {
    return reasonText ? <p className="mb-3 text-sm text-warn">{reasonText}</p> : null;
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
      <Button variant="ghost" loading={loading} disabled={disabled} onClick={onPause}>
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

/**
 * After a resume, wait for the agent's next run to show it running. A run that started before the
 * resume reached the server still reports it paused, so a pause with a reason only counts as the
 * agent pausing itself again from the second newer snapshot on.
 */
function watchResume(accountId: string, id: string, baselineAt: number) {
  const runs = new Set<number>();
  watchUntil<SnapshotData>({
    key: pollKeys.snapshot(accountId),
    id: `resume:${id}:${Date.now()}`,
    check: (d) => {
      const s = d?.snapshot;
      if (!s || s.at <= baselineAt) return null;
      runs.add(s.at);
      const h = s.strategies.find((x) => x.id === id);
      if (!h) return null;
      if (!h.paused) return "ok";
      return h.pausedReason && runs.size >= 2 ? "fail" : null;
    },
    pending: "Waiting for the agent's next run",
    success: () => ({ title: "Agent resumed" }),
    failure: (d) => {
      return { title: "Agent paused itself again", body: pauseReasonText(d?.snapshot?.strategies.find((x) => x.id === id)) || "Check the activity log for why." };
    },
    // The agent also marks the strategy paused on the server; show that now rather than on the next poll.
    onSettled: (outcome) => {
      if (outcome === "fail") void reloadPoll(pollKeys.strategies(accountId)).catch(() => {});
    },
  });
}

/** Metrics plus the owner's controls: pause, resume, delete. */
export function AgentMetrics({ agent }: { agent: OpenedStrategy }) {
  const type = agent.payload?.agentType ?? "financial";
  const router = useRouter();
  const { accountId } = useApp();
  const { data: approvals } = useApprovals();
  const { data: snap } = useSnapshot();
  const { run, busy } = useAction();
  // Straight from the strategies poll: every action reloads it before its toast, so there is no
  // optimistic copy to keep in step (Forget on the Memory card pauses the agent too).
  const status = agent.status;
  const pending = approvals?.filter((a) => a.status === "pending" && a.request?.strategyId === agent.id).length ?? 0;
  const strategiesKey = accountId ? [pollKeys.strategies(accountId)] : [];

  const pause = (name: string) =>
    void run(name, () => api.setStrategyStatus(agent.id, "paused"), { reload: strategiesKey, success: "Agent paused", errorTitle: "Couldn't pause the agent" });

  const resume = () => {
    const baselineAt = snap?.snapshot?.at ?? 0;
    void run("resume", () => api.setStrategyStatus(agent.id, "active"), {
      reload: strategiesKey,
      success: "Resuming on next run",
      errorTitle: "Couldn't resume the agent",
      then: () => {
        if (accountId) watchResume(accountId, agent.id, baselineAt);
      },
    });
  };

  const [confirmingRestart, setConfirmingRestart] = useState(false);
  const [restartError, setRestartError] = useState<string | null>(null);

  async function restart() {
    if (!accountId) return;
    setRestartError(null);
    const res = await run(
      "restart",
      async () => {
        // Server first: a failed request leaves everything intact.
        await forgetStrategy(accountId, agent.id, { restart: true });
        clearLog(logClearedKey(accountId, agent.id));
      },
      {
        reload: accountId ? [pollKeys.strategies(accountId), pollKeys.receipts(accountId), pollKeys.approvals(accountId)] : [],
        success: "Agent restarted",
        successBody: "Clean slate on the same brief and levers. Paused until you resume it.",
        errorToast: false,
      },
    );
    if (res?.ok) setConfirmingRestart(false);
    else if (res && !res.cancelled) setRestartError(res.error);
  }

  const terminate = () => {
    if (!confirm("Terminate this agent and delete all its receipts and memory?")) return;
    void run(
      "terminate",
      async () => {
        await api.deleteStrategy(agent.id);
        if (accountId) {
          await forgetStrategy(accountId, agent.id, { deleted: true }).catch(() => {});
          await deleteRevisions(accountId, agent.id).catch(() => {});
        }
      },
      // Reload first so My agents no longer lists it; this page says "terminated" while we navigate.
      { reload: strategiesKey, success: "Agent terminated", errorTitle: "Couldn't terminate the agent", then: () => router.push("/agents/mine") },
    );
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
      <Modal open={confirmingRestart} onClose={() => !busy && setConfirmingRestart(false)} title="Restart this agent?">
        <div className="space-y-4 text-sm">
          <p className="text-dim">
            This resets the agent to a clean slate. It cannot be undone, and nothing is backed up. It clears:
          </p>
          <ul className="list-disc space-y-1 pl-5 text-dim">
            <li>approval history and any pending proposals</li>
            <li>both memories: this browser&apos;s long-term memory and the enclave&apos;s checkpoint</li>
            <li>the encrypted activity log, and so the stats above</li>
          </ul>
          <p className="text-dim">
            Its name, brief and every lever stay exactly as they are. Your funds are untouched.
          </p>
          <p className="text-warn">
            A thesis that counts trades starts over from zero, so the agent may repeat trades it has already made. It stays
            <span className="text-text"> paused</span> until you press Resume.
          </p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" onClick={() => setConfirmingRestart(false)} disabled={!!busy}>
              Cancel
            </Button>
            <Button onClick={() => void restart()} loading={busy === "restart"} disabled={!!busy}>
              {busy === "restart" ? "Restarting…" : "Restart agent"}
            </Button>
          </div>
          <ErrorNote error={restartError} />
        </div>
      </Modal>
      <PauseNote id={agent.id} status={status} loading={busy === "pause-suggestion"} disabled={!!busy} onPause={() => pause("pause-suggestion")} />
      {type === "financial" ? <FinancialStats id={agent.id} /> : <PlaceholderStats type={type} />}
      <div className="mt-4 flex flex-wrap gap-2 border-t border-dashed border-line pt-3">
        {status === "active" ? (
          <Button variant="ghost" loading={busy === "pause"} disabled={!!busy} onClick={() => pause("pause")}>
            Pause
          </Button>
        ) : (
          <Button variant="good" loading={busy === "resume"} disabled={!!busy} onClick={resume}>
            Resume
          </Button>
        )}
        <Button variant="ghost" loading={busy === "restart"} disabled={!!busy} onClick={() => setConfirmingRestart(true)}>
          Restart
        </Button>
        <Button variant="danger" loading={busy === "terminate"} disabled={!!busy} onClick={terminate}>
          Terminate
        </Button>
      </div>
    </Card>
  );
}
