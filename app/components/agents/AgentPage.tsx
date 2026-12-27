"use client";
// One page per agent: profile, metrics, Copilot approvals and activity log (if you own it) and its strategy, together.
// `id` is a marketplace listing id (hire it) or one of your agents' ids (manage it).
import Link from "next/link";
import { useMemo, useState } from "react";
import { AGENT_TYPES, type AgentType } from "@/lib/agentTypes";
import { type AgentListing, RISK_TONE, STATUS_LABEL, agentById, canHire } from "@/lib/catalog";
import type { PerpConfig } from "@shade/shared";
import { type OpenedStrategy, useSnapshot, useStrategies } from "@/lib/client/hooks";
import { Gate } from "../Gate";
import { useApp } from "../Providers";
import { AgentPortrait, PreviewNote, Stars } from "../game";
import { FinancialStrategyForm, PreviewStrategyForm } from "../strategy/StrategyBuilder";
import { LpStrategyForm } from "../strategy/LpStrategyForm";
import { PerpStrategyForm } from "../strategy/PerpStrategyForm";
import { LpPositionCard } from "./LpPositionCard";
import { PerpPositionCard } from "./PerpPositionCard";
import { Loading, Pill } from "../ui";
import { TradingAccessLine } from "../account/TradingAccessLine";
import { ActivityLog } from "./ActivityLog";
import { AgentApprovals } from "./AgentApprovals";
import { AgentMetrics } from "./AgentMetrics";
import { AgentToc } from "./AgentToc";
import { MemoryCard } from "./MemoryCard";
import { TypeBadge } from "./TypeBadge";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function AgentPage({ id }: { id: string }) {
  const listing = agentById(id);
  if (listing) return <ListingPage listing={listing} />;
  if (UUID.test(id))
    return (
      <Gate>
        <OwnedAgentPage id={id} />
      </Gate>
    );
  return <NotFound />;
}

function NotFound() {
  return (
    <div className="space-y-3">
      <BackLink />
      <p className="text-dim">No agent here.</p>
    </div>
  );
}

function Terminated() {
  return (
    <div className="space-y-3">
      <BackLink href="/agents/mine" label="My agents" />
      <p className="text-dim">This agent was terminated.</p>
    </div>
  );
}

function BackLink({ href = "/agents", label = "Marketplace" }: { href?: string; label?: string }) {
  return (
    <Link href={href} className="font-mono text-xs uppercase text-dim hover:text-accent">
      ← {label}
    </Link>
  );
}

function Profile({ name, type, tagline, brief, listing, children }: { name: string; type: AgentType; tagline?: string; brief: string; listing: AgentListing | null; children?: React.ReactNode }) {
  const t = AGENT_TYPES[type];
  return (
    <section className="rounded-md border bg-panel/85 p-5 backdrop-blur sm:p-6" style={{ borderColor: `${t.color}66`, boxShadow: `0 0 24px ${t.color}22` }}>
      <div className="flex flex-col gap-5 sm:flex-row sm:items-start">
        <AgentPortrait hue={t.color} size={104} className="rounded-sm" />
        <div className="min-w-0 flex-1">
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <TypeBadge type={type} />
            {listing && <Pill tone={listing.status === "mvp" ? "good" : "dim"}>{STATUS_LABEL[listing.status]}</Pill>}
            {listing && <Pill tone={RISK_TONE[listing.risk]}>{listing.risk} risk</Pill>}
            {children}
          </div>
          <h1 className="font-pixel text-base leading-relaxed sm:text-lg" style={{ color: t.color, textShadow: `0 0 12px ${t.color}88` }}>
            {name}
          </h1>
          {tagline && <p className="mt-1 font-semibold">{tagline}</p>}
          <p className="mt-2 max-w-3xl text-sm text-dim">{brief}</p>
          {listing && <Stars value={listing.rating} size={18} className="mt-3" />}
          {listing && (
            <details className="mt-3 text-sm">
              <summary className="cursor-pointer font-pixel text-[9px] uppercase text-accent">Intel & proof</summary>
              <div className="mt-3 grid gap-4 sm:grid-cols-2">
                <Bullets title="What it watches" items={listing.intel} />
                <Bullets title="Proof on every action" items={listing.proof} />
              </div>
            </details>
          )}
        </div>
      </div>
    </section>
  );
}

function Bullets({ title, items }: { title: string; items: string[] }) {
  return (
    <div>
      <h3 className="mb-2 font-mono text-[11px] uppercase text-faint">{title}</h3>
      <ul className="space-y-1">
        {items.map((t) => (
          <li key={t} className="flex gap-2">
            <span aria-hidden className="text-coin">▸</span>
            {t}
          </li>
        ))}
      </ul>
    </div>
  );
}

function StrategyHeading({ children }: { children: React.ReactNode }) {
  return (
    <div className="mb-4 mt-10 flex flex-wrap items-baseline gap-3 border-b border-line pb-2">
      <h2 className="font-pixel text-xs uppercase coin-text">Strategy</h2>
      <span className="text-sm text-dim">{children}</span>
    </div>
  );
}

function ListingPage({ listing }: { listing: AgentListing }) {
  const { accountId } = useApp();
  const { data: strategies } = useStrategies();
  const hired = strategies?.filter((s) => s.payload?.templateId === listing.id) ?? [];
  return (
    <div>
      <div className="mb-4">
        <BackLink />
      </div>
      <PreviewNote>Stars are placeholders until auditor agents score live track records.</PreviewNote>
      <Profile name={listing.name} type={listing.type} tagline={listing.tagline} brief={listing.brief} listing={listing} />
      {accountId && hired.length > 0 && (
        <p className="mt-4 text-sm text-dim">
          You already run this agent:{" "}
          {hired.map((s, i) => (
            <span key={s.id}>
              {i > 0 && ", "}
              <Link className="text-accent hover:underline" href={`/agents/${s.id}`}>
                {s.payload?.name}
              </Link>
            </span>
          ))}
        </p>
      )}
      <StrategyHeading>Give this agent its job, then set the limits it works within.</StrategyHeading>
      <Gate>
        {listing.id === "lp-manager" ? (
          <LpStrategyForm existing={null} template={listing} />
        ) : listing.id === "leverage-trader" ? (
          <PerpStrategyForm existing={null} template={listing} />
        ) : listing.type === "financial" ? (
          canHire(listing) ? (
            <FinancialStrategyForm existing={null} template={listing} />
          ) : (
            <>
              <PreviewNote>This agent is {STATUS_LABEL[listing.status].toLowerCase()}. You can still hire it today as a custom financial agent with this brief. It runs as a general trader inside your levers.</PreviewNote>
              <FinancialStrategyForm existing={null} template={listing} linkTemplate={false} />
            </>
          )
        ) : (
          <PreviewStrategyForm type={listing.type} template={listing} />
        )}
      </Gate>
    </div>
  );
}

function OwnedAgentPage({ id }: { id: string }) {
  const { data: strategies } = useStrategies();
  // An agent that disappears while its page is open was terminated (here, while we navigate
  // away, or in another tab). Say so rather than "No agent here."
  const [seen, setSeen] = useState(false);
  const agent = strategies?.find((s) => s.id === id);
  if (agent && !seen) setSeen(true);
  if (!strategies) return <Loading />;
  if (!agent) return seen ? <Terminated /> : <NotFound />;
  return <OwnedAgent agent={agent} />;
}

function OwnedAgent({ agent }: { agent: OpenedStrategy }) {
  const p = agent.payload;
  const listing = p?.templateId ? (agentById(p.templateId) ?? null) : null;
  const type = p?.agentType ?? "financial";
  const financial = type === "financial";
  // Remount the form only when the sealed strategy itself changes (a re-seal), not on every
  // updated_at bump: pause, resume, forget and the agent pausing itself also bump it, and a
  // remount there would silently throw away edits the user hasn't saved yet.
  const formKey = useMemo(() => JSON.stringify(p), [p]);
  const isLp = !!p?.lp;
  const isPerp = !!p?.perp;
  const sections = [
    { id: "metrics", label: "Metrics" },
    ...(isLp || isPerp
      ? [
          { id: "position", label: "Position" },
          { id: "activity", label: "Activity log" },
        ]
      : financial
      ? [
          { id: "trading-account", label: "Trading account" },
          { id: "approvals", label: "Approvals" },
          { id: "memory", label: "Memory" },
          { id: "activity", label: "Activity log" },
        ]
      : []),
    { id: "strategy", label: "Strategy" },
  ];
  return (
    <div>
      <BackLink href="/agents/mine" label="My agents" />
      <Profile name={p?.name ?? "Sealed agent"} type={type} tagline={listing ? `Hired from ${listing.name}` : "Custom agent"} brief={p?.thesis ?? "This agent was sealed in another browser and can't be opened here."} listing={null}>
        <Pill tone="accent">Yours</Pill>
      </Profile>
      <div className="mt-6 lg:grid lg:grid-cols-[160px_1fr] lg:items-start lg:gap-8">
        <AgentToc items={sections} className="hidden lg:sticky lg:top-20 lg:block" />
        <div className="space-y-6">
          <AgentMetrics agent={agent} />
          {isLp && (
            <>
              <section id="position" className="scroll-mt-20">
                <LpPositionCard strategyId={agent.id} />
              </section>
              <ActivityLog strategyId={agent.id} />
            </>
          )}
          {p?.perp && (
            <>
              <section id="position" className="scroll-mt-20">
                <PerpPosition strategyId={agent.id} config={p.perp} />
              </section>
              <ActivityLog strategyId={agent.id} />
            </>
          )}
          {financial && !isLp && !isPerp && (
            <>
              <section id="trading-account" className="scroll-mt-20">
                <TradingAccessLine />
              </section>
              <section id="approvals" className="scroll-mt-20">
                <AgentApprovals strategyId={agent.id} copilot={p?.levers.autonomy !== "autopilot"} />
              </section>
              <MemoryCard strategyId={agent.id} />
              <ActivityLog strategyId={agent.id} />
            </>
          )}
          <section id="strategy" className="scroll-mt-20">
            <StrategyHeading>Re-brief your agent or tighten its levers. Saving re-seals it to the enclave.</StrategyHeading>
            {p?.lp ? (
              <LpStrategyForm key={formKey} existing={agent} template={listing} />
            ) : p?.perp ? (
              <PerpForm key={formKey} agent={agent} template={listing} />
            ) : p ? (
              <FinancialStrategyForm key={formKey} existing={agent} template={listing} />
            ) : (
              <p className="text-dim">Open this agent in the browser that created it to edit its strategy.</p>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}

/** The perp strategy form, previewing today's stop distance and borrow from the agent's last run. */
function PerpForm({ agent, template }: { agent: OpenedStrategy; template: AgentListing | null }) {
  const { data } = useSnapshot();
  const s = data?.snapshot?.strategies.find((x) => x.id === agent.id)?.perp?.summary;
  return <PerpStrategyForm existing={agent} template={template} dailySigma={s?.dailySigma ?? null} borrowPctPerHour={s?.borrowPctPerHour ?? null} />;
}

/** The perp position from the snapshot the enclave seals to this browser (mock until the first run says otherwise). */
function PerpPosition({ strategyId, config }: { strategyId: string; config: PerpConfig }) {
  const { data } = useSnapshot();
  const health = data?.snapshot?.strategies.find((s) => s.id === strategyId);
  return (
    <PerpPositionCard
      summary={health?.perp?.summary ?? null}
      wallet={health?.perp?.wallet ?? null}
      venue={health?.perp?.venue ?? "mock"}
      lookbacksH={config.lookbacksH}
      maxLossPct={config.maxLossPct}
      checkedAt={health?.lastEvalAt ?? null}
    />
  );
}
