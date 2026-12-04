"use client";
import Link from "next/link";
import { useState } from "react";
import { AGENTS, type AgentClass, type AgentListing, RISK_TONE, STATUS_LABEL } from "@/lib/catalog";
import { AgentPortrait, PreviewNote, Stars } from "../game";
import { Button, Modal, Pill, cx } from "../ui";

const CLASSES: ("All" | AgentClass)[] = ["All", "Intel", "Infiltrator", "Guardian", "Quartermaster", "Marksman", "Warden", "Swarm"];

export function Marketplace() {
  const [cls, setCls] = useState<(typeof CLASSES)[number]>("All");
  const [open, setOpen] = useState<AgentListing | null>(null);
  const featured = AGENTS.find((a) => a.featured);
  const list = AGENTS.filter((a) => !a.featured && (cls === "All" || a.cls === cls));

  return (
    <>
      <PreviewNote>Sample roster. Stars are placeholders until WARDEN, our auditor agent, scores live track records. Publishing is not open yet.</PreviewNote>

      {featured && (
        <button onClick={() => setOpen(featured)} className="holo-border mb-8 block w-full rounded-md p-5 text-left transition hover:brightness-110 sm:p-6">
          <div className="flex flex-col gap-5 sm:flex-row sm:items-center">
            <AgentPortrait hue={featured.hue} size={112} className="rounded-sm" />
            <div className="min-w-0 flex-1">
              <div className="mb-2 flex flex-wrap items-center gap-2">
                <span className="rounded-sm bg-coin px-1.5 py-0.5 font-pixel text-[8px] uppercase text-ink">★ Featured</span>
                <Pill tone="good">{STATUS_LABEL[featured.status]}</Pill>
                <Pill tone={RISK_TONE[featured.risk]}>{featured.risk} risk</Pill>
              </div>
              <h2 className="font-pixel text-base leading-relaxed text-accent neon-text sm:text-lg">{featured.codename}</h2>
              <p className="mt-1 font-semibold">{featured.tagline}</p>
              <p className="mt-2 max-w-2xl text-sm text-dim">{featured.brief}</p>
              <div className="mt-3 flex items-center gap-3">
                <Stars value={featured.rating} size={20} />
                <span className="font-mono text-xs text-faint">class · {featured.cls}</span>
              </div>
            </div>
          </div>
        </button>
      )}

      <div className="mb-4 flex flex-wrap gap-1.5" role="group" aria-label="Filter by class">
        {CLASSES.map((c) => (
          <button
            key={c}
            onClick={() => setCls(c)}
            aria-pressed={cls === c}
            className={cx(
              "rounded-sm border px-2.5 py-1 font-mono text-xs uppercase transition",
              cls === c ? "border-accent bg-accent/10 text-accent" : "border-line-bright text-dim hover:text-text",
            )}
          >
            {c}
          </button>
        ))}
      </div>

      <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {list.map((a) => (
          <li key={a.id}>
            <button
              onClick={() => setOpen(a)}
              className="group flex h-full w-full flex-col rounded-md border border-line-bright/70 bg-panel/85 p-4 text-left backdrop-blur transition hover:-translate-y-0.5 hover:border-accent/60 hover:neon-border"
            >
              <div className="flex items-start gap-3">
                <AgentPortrait hue={a.hue} size={56} className="rounded-sm" />
                <div className="min-w-0">
                  <div className="font-pixel text-[11px] leading-relaxed" style={{ color: a.hue }}>
                    {a.codename}
                  </div>
                  <div className="font-mono text-[11px] uppercase text-faint">{a.cls}</div>
                  <Stars value={a.rating} size={14} className="mt-1" />
                </div>
              </div>
              <p className="mt-3 flex-1 text-sm text-dim">{a.tagline}</p>
              <div className="mt-3 flex flex-wrap gap-1.5">
                <Pill tone={a.status === "mvp" ? "good" : "dim"}>{STATUS_LABEL[a.status]}</Pill>
                <Pill tone={RISK_TONE[a.risk]}>{a.risk}</Pill>
              </div>
            </button>
          </li>
        ))}
        <li>
          <div className="flex h-full flex-col items-center justify-center rounded-md border border-dashed border-line-bright p-4 text-center">
            <span className="font-pixel text-[10px] text-faint">SLOT OPEN</span>
            <p className="mt-2 text-sm text-dim">Build an agent and list it here. Promoted slots coming soon.</p>
          </div>
        </li>
      </ul>

      <Modal open={!!open} onClose={() => setOpen(null)} title={open ? `Dossier · ${open.codename}` : ""}>
        {open && <Dossier a={open} />}
      </Modal>
    </>
  );
}

function Dossier({ a }: { a: AgentListing }) {
  return (
    <div className="space-y-5">
      <div className="flex items-center gap-4">
        <AgentPortrait hue={a.hue} size={80} className="rounded-sm" />
        <div>
          <p className="font-semibold">{a.tagline}</p>
          <Stars value={a.rating} size={18} className="mt-1" />
          <div className="mt-2 flex flex-wrap gap-1.5">
            <Pill tone="accent">{a.cls}</Pill>
            <Pill tone={a.status === "mvp" ? "good" : "dim"}>{STATUS_LABEL[a.status]}</Pill>
            <Pill tone={RISK_TONE[a.risk]}>{a.risk} risk</Pill>
          </div>
        </div>
      </div>
      <p className="text-sm text-dim">{a.brief}</p>
      <Section title="Intel sources">{a.intel}</Section>
      <Section title="Proof you get on every call">{a.proof}</Section>
      <div className="flex flex-wrap items-center gap-3 border-t border-line pt-4">
        {a.status === "mvp" ? (
          <Link href="/strategy">
            <Button>Deploy on testnet →</Button>
          </Link>
        ) : (
          <Button disabled>{STATUS_LABEL[a.status]}</Button>
        )}
        <span className="font-mono text-xs text-faint">Runs inside a TEE. Your levers still cap every trade.</span>
      </div>
    </div>
  );
}

function Section({ title, children }: { title: string; children: string[] }) {
  return (
    <div>
      <h3 className="mb-2 font-pixel text-[9px] uppercase text-accent">{title}</h3>
      <ul className="space-y-1 text-sm">
        {children.map((t) => (
          <li key={t} className="flex gap-2">
            <span aria-hidden className="text-coin">▸</span>
            {t}
          </li>
        ))}
      </ul>
    </div>
  );
}
