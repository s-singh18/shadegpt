"use client";
import Link from "next/link";
import { useState } from "react";
import { api } from "@/lib/client/api";
import { useApprovals, useSnapshot, useStrategies } from "@/lib/client/hooks";
import { useApp } from "../Providers";
import { Button, Card, ErrorNote, Pill, ago, usd } from "../ui";

export function StrategyList() {
  const { enclave } = useApp();
  const { data, reload } = useStrategies();
  const { data: snap } = useSnapshot();
  const [error, setError] = useState<string | null>(null);
  const { data: approvals } = useApprovals();
  const health = new Map(snap?.snapshot?.strategies.map((s) => [s.id, s]) ?? []);
  const awaiting = new Set(approvals?.filter((a) => a.status === "pending").map((a) => a.request?.strategyId) ?? []);

  const act = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      await reload();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <Card
      title="Strategies"
      action={
        <Link href="/strategy" className="text-sm text-accent hover:underline">
          + New
        </Link>
      }
    >
      <ErrorNote error={error} />
      {!data ? (
        <p className="text-sm text-dim">Loading…</p>
      ) : data.length === 0 ? (
        <div className="space-y-3 text-sm text-dim">
          <p>No strategies yet.</p>
          <Link href="/strategy">
            <Button>Build your first strategy</Button>
          </Link>
        </div>
      ) : (
        <ul className="divide-y divide-line" data-testid="strategy-list">
          {data.map((s) => {
            const h = health.get(s.id);
            const stale = enclave && s.kid !== enclave.report.kid;
            return (
              <li key={s.id} className="flex flex-wrap items-start gap-3 py-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{s.payload?.name ?? "Sealed strategy"}</span>
                    {s.status === "active" ? <Pill tone="good">active</Pill> : <Pill tone="warn">paused{h?.pausedReason === "drawdown" ? " · drawdown" : ""}</Pill>}
                    {s.payload && <Pill tone="accent">{s.payload.levers.autonomy}</Pill>}
                    {awaiting.has(s.id) && (
                      <Link href="/approvals">
                        <Pill tone="accent">proposal awaiting you →</Pill>
                      </Link>
                    )}
                    {stale && <Pill tone="bad">sealed to an old enclave key: re-seal</Pill>}
                  </div>
                  {s.payload && <p className="mt-1 line-clamp-2 text-sm text-dim">{s.payload.thesis}</p>}
                  <p className="mt-1 text-xs text-faint">
                    {s.payload && `max ${usd(s.payload.levers.maxTradeUsd)}/trade · ${s.payload.levers.riskPreset} · `}
                    {h?.lastEvalAt ? `evaluated ${ago(h.lastEvalAt)}` : "not evaluated yet"}
                  </p>
                </div>
                <div className="flex gap-2">
                  <Link href={`/strategy?edit=${s.id}`}>
                    <Button variant="ghost">Edit</Button>
                  </Link>
                  {s.status === "active" ? (
                    <Button variant="ghost" onClick={() => void act(() => api.setStrategyStatus(s.id, "paused"))}>
                      Pause
                    </Button>
                  ) : (
                    <Button variant="good" onClick={() => void act(() => api.setStrategyStatus(s.id, "active"))}>
                      Resume
                    </Button>
                  )}
                  <Button
                    variant="danger"
                    onClick={() => {
                      if (confirm("Delete this strategy and all its receipts?")) void act(() => api.deleteStrategy(s.id));
                    }}
                  >
                    Delete
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}
