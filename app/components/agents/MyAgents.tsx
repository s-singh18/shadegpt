"use client";
// The agents you run. Each one is a sealed strategy; open it to see metrics and re-brief it.
import Link from "next/link";
import { AGENT_TYPES } from "@/lib/agentTypes";
import { agentById } from "@/lib/catalog";
import { useApprovals, useSnapshot, useStrategies } from "@/lib/client/hooks";
import { AgentPortrait } from "../game";
import { Pill, ago } from "../ui";
import { TypeBadge } from "./TypeBadge";

export function MyAgents() {
  const { data } = useStrategies();
  const { data: snap } = useSnapshot();
  const { data: approvals } = useApprovals();
  const health = new Map(snap?.snapshot?.strategies.map((s) => [s.id, s]) ?? []);
  const awaiting = new Set(approvals?.filter((a) => a.status === "pending").map((a) => a.request?.strategyId) ?? []);

  if (!data) return <p className="text-dim">Loading…</p>;
  return (
    <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3" data-testid="strategy-list">
      {data.map((s) => {
        const type = s.payload?.agentType ?? "financial";
        const color = AGENT_TYPES[type].color;
        const template = s.payload?.templateId ? agentById(s.payload.templateId) : undefined;
        const h = health.get(s.id);
        return (
          <li key={s.id}>
            <Link
              href={`/agents/${s.id}`}
              className="flex h-full flex-col rounded-md border bg-panel/85 p-4 backdrop-blur transition hover:-translate-y-0.5"
              style={{ borderColor: `${color}55` }}
            >
              <div className="flex items-start gap-3">
                <AgentPortrait hue={color} size={56} className="rounded-sm" />
                <div className="min-w-0">
                  <div className="font-pixel text-[11px] leading-relaxed" style={{ color }}>
                    {s.payload?.name ?? "Sealed agent"}
                  </div>
                  <div className="font-mono text-[11px] text-faint">{template ? template.name : "Custom"}</div>
                </div>
              </div>
              {s.payload && <p className="mt-3 line-clamp-2 flex-1 text-sm text-dim">{s.payload.thesis}</p>}
              <div className="mt-3 flex flex-wrap gap-1.5">
                <TypeBadge type={type} />
                {s.status === "active" ? <Pill tone="good">active</Pill> : <Pill tone="warn">paused</Pill>}
                {s.payload && <Pill tone="accent">{s.payload.levers.autonomy}</Pill>}
                {awaiting.has(s.id) && <Pill tone="coin">awaiting you</Pill>}
              </div>
              <p className="mt-2 font-mono text-[11px] text-faint">{h?.lastEvalAt ? `evaluated ${ago(h.lastEvalAt)}` : "not evaluated yet"}</p>
            </Link>
          </li>
        );
      })}
      <li>
        <Link
          href="/agents/new"
          className="flex h-full min-h-40 flex-col items-center justify-center rounded-md border border-dashed border-line-bright p-4 text-center transition hover:border-coin"
        >
          <span className="font-pixel text-[10px] coin-text">+ Recruit</span>
          <p className="mt-2 text-sm text-dim">{data.length === 0 ? "No agents yet. Create your first one." : "Create another agent."}</p>
        </Link>
      </li>
    </ul>
  );
}
