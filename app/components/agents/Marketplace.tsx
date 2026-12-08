"use client";
import Link from "next/link";
import { useState } from "react";
import { AGENT_TYPE_LIST, type AgentType } from "@/lib/agentTypes";
import { AGENTS, RISK_TONE, STATUS_LABEL, agentHue } from "@/lib/catalog";
import { AgentPortrait, PreviewNote, Stars } from "../game";
import { FilterGroup, Pill } from "../ui";
import { TypeBadge } from "./TypeBadge";

export function Marketplace() {
  const [type, setType] = useState<"all" | AgentType>("all");
  const featured = AGENTS.find((a) => a.featured);
  const listed = AGENTS.filter((a) => !a.featured);
  const list = listed.filter((a) => type === "all" || a.type === type);

  return (
    <>
      <PreviewNote>Sample roster. Stars are placeholders until auditor agents score live track records. Publishing is not open yet.</PreviewNote>

      {featured && (
        <Link href={`/agents/${featured.id}`} className="holo-border mb-8 block w-full rounded-md p-5 text-left transition hover:brightness-110 sm:p-6">
          <div className="flex flex-col gap-5 sm:flex-row sm:items-center">
            <AgentPortrait hue={agentHue(featured)} size={112} className="rounded-sm" />
            <div className="min-w-0 flex-1">
              <div className="mb-2 flex flex-wrap items-center gap-2">
                <span className="rounded-sm bg-coin px-1.5 py-0.5 font-pixel text-[8px] uppercase text-ink">★ Featured</span>
                <TypeBadge type={featured.type} />
                <Pill tone="good">{STATUS_LABEL[featured.status]}</Pill>
                <Pill tone={RISK_TONE[featured.risk]}>{featured.risk} risk</Pill>
              </div>
              <h2 className="font-pixel text-base leading-relaxed text-accent neon-text sm:text-lg">{featured.name}</h2>
              <p className="mt-1 font-semibold">{featured.tagline}</p>
              <p className="mt-2 max-w-2xl text-sm text-dim">{featured.brief}</p>
              <div className="mt-3 flex items-center gap-3">
                <Stars value={featured.rating} size={20} />
                <span className="font-mono text-xs text-accent">View agent →</span>
              </div>
            </div>
          </div>
        </Link>
      )}

      <div className="mb-4">
        <FilterGroup
          label="Filter by type"
          value={type}
          onChange={setType}
          options={[
            { value: "all" as const, label: "All", count: listed.length },
            ...AGENT_TYPE_LIST.map((t) => ({ value: t.id, label: t.label, count: listed.filter((a) => a.type === t.id).length, color: t.color })),
          ]}
        />
      </div>

      <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {list.map((a) => (
          <li key={a.id}>
            <Link
              href={`/agents/${a.id}`}
              className="group flex h-full w-full flex-col rounded-md border border-line-bright/70 bg-panel/85 p-4 text-left backdrop-blur transition hover:-translate-y-0.5 hover:border-glow/60 hover:neon-border"
            >
              <div className="flex items-start gap-3">
                <AgentPortrait hue={agentHue(a)} size={56} className="rounded-sm" />
                <div className="min-w-0">
                  <div className="font-pixel text-[11px] leading-relaxed" style={{ color: agentHue(a) }}>
                    {a.name}
                  </div>
                  <Stars value={a.rating} size={14} className="mt-1" />
                </div>
              </div>
              <p className="mt-3 flex-1 text-sm text-dim">{a.tagline}</p>
              <div className="mt-3 flex flex-wrap gap-1.5">
                <TypeBadge type={a.type} />
                <Pill tone={a.status === "mvp" ? "good" : "dim"}>{STATUS_LABEL[a.status]}</Pill>
                <Pill tone={RISK_TONE[a.risk]}>{a.risk}</Pill>
              </div>
            </Link>
          </li>
        ))}
        <li>
          <Link
            href="/agents/new"
            className="flex h-full flex-col items-center justify-center rounded-md border border-dashed border-line-bright p-4 text-center transition hover:border-coin"
          >
            <span className="font-pixel text-[10px] text-faint">SLOT OPEN</span>
            <p className="mt-2 text-sm text-dim">Build an agent and list it here. Promoted slots coming soon.</p>
          </Link>
        </li>
      </ul>
    </>
  );
}
