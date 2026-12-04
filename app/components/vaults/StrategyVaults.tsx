"use client";
import Link from "next/link";
import { useState } from "react";
import { RISK_TONE, STATUS_LABEL, VAULTS, type VaultKind, agentById, agentHue } from "@/lib/catalog";
import { AgentPortrait, Chest, PreviewNote, Stars, rarityLabel } from "../game";
import { Button, Pill, cx } from "../ui";

const KINDS: { id: "all" | VaultKind; label: string }[] = [
  { id: "all", label: "All" },
  { id: "stake", label: "Stake" },
  { id: "yield", label: "Yield" },
  { id: "agent", label: "Agent-run" },
];

export function StrategyVaults() {
  const [kind, setKind] = useState<(typeof KINDS)[number]["id"]>("all");
  const list = VAULTS.filter((v) => kind === "all" || v.kind === kind);
  return (
    <>
      <PreviewNote>Sample vaults. Deposits into shared vaults are not open yet; your private vault under My Vaults is live on testnet.</PreviewNote>

      <div className="mb-4 flex flex-wrap gap-1.5" role="group" aria-label="Filter vaults">
        {KINDS.map((k) => (
          <button
            key={k.id}
            onClick={() => setKind(k.id)}
            aria-pressed={kind === k.id}
            className={cx(
              "rounded-sm border px-2.5 py-1 font-mono text-xs uppercase transition",
              kind === k.id ? "border-accent bg-accent/10 text-accent" : "border-line-bright text-dim hover:text-text",
            )}
          >
            {k.label}
          </button>
        ))}
      </div>

      <ul className="grid gap-4 md:grid-cols-2">
        {list.map((v) => {
          const r = rarityLabel(v.rarity);
          return (
            <li key={v.id} className={cx("flex flex-col rounded-md bg-panel/85 p-5 backdrop-blur", v.rarity === "legendary" ? "holo-border" : "border border-line-bright/70 transition hover:border-accent/50 hover:neon-border")}>
              <div className="flex items-start gap-4">
                <Chest rarity={v.rarity} size={76} />
                <div className="min-w-0 flex-1">
                  <div className={cx("font-pixel text-[9px] uppercase", r.text)}>{r.label}</div>
                  <h2 className="mt-1 text-lg font-semibold">{v.name}</h2>
                  <Stars value={v.rating} size={14} className="mt-1" />
                </div>
              </div>
              <p className="mt-3 text-sm text-dim">{v.summary}</p>
              <dl className="mt-3 grid grid-cols-[5.5rem_1fr] gap-y-1 font-mono text-xs">
                <dt className="text-faint">Assets</dt>
                <dd>{v.assets.join(" · ")}</dd>
                <dt className="text-faint">Plugs into</dt>
                <dd>{v.rails.join(" · ")}</dd>
              </dl>
              {v.crew.length > 0 && (
                <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span className="font-mono text-xs text-faint">Crew</span>
                  {v.crew.map((id) => {
                    const a = agentById(id);
                    return a ? (
                      <Link key={id} href={`/agents/${a.id}`} title={a.name} className="flex items-center gap-1 hover:brightness-125">
                        <AgentPortrait hue={agentHue(a)} size={22} />
                        <span className="font-mono text-[11px]" style={{ color: agentHue(a) }}>
                          {a.name}
                        </span>
                      </Link>
                    ) : null;
                  })}
                </div>
              )}
              <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-dashed border-line pt-3">
                <Pill tone={v.status === "mvp" ? "good" : "dim"}>{STATUS_LABEL[v.status]}</Pill>
                <Pill tone={RISK_TONE[v.risk]}>{v.risk} risk</Pill>
                <Button className="ml-auto" disabled>
                  Open chest
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
    </>
  );
}
