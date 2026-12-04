"use client";
// Create agent: choose a Type, then the same strategy form an agent's page uses.
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { AGENT_TYPE_LIST, AGENT_TYPES, isAgentType } from "@/lib/agentTypes";
import { AgentPortrait } from "../game";
import { FinancialStrategyForm, PreviewStrategyForm } from "../strategy/StrategyBuilder";
import { cx } from "../ui";

export function CreateAgent() {
  const raw = useSearchParams().get("type");
  const type = isAgentType(raw) ? raw : null;
  return (
    <div className="space-y-8">
      <ul className="grid gap-4 md:grid-cols-3" aria-label="Agent type">
        {AGENT_TYPE_LIST.map((t) => {
          const active = type === t.id;
          return (
            <li key={t.id}>
              <Link
                href={`/agents/new?type=${t.id}`}
                aria-current={active ? "true" : undefined}
                className={cx("flex h-full flex-col rounded-md border bg-panel/85 p-5 backdrop-blur transition hover:-translate-y-0.5", !active && type && "opacity-50 hover:opacity-100")}
                style={{ borderColor: active ? t.color : `${t.color}55`, boxShadow: active ? `0 0 24px ${t.color}55` : undefined }}
              >
                <div className="flex items-center gap-3">
                  <AgentPortrait hue={t.color} size={48} className="rounded-sm" />
                  <div>
                    <div className="font-pixel text-xs uppercase" style={{ color: t.color }}>
                      {t.label}
                    </div>
                    {!t.deployable && <div className="mt-1 font-mono text-[10px] uppercase text-faint">Preview · coming soon</div>}
                  </div>
                </div>
                <p className="mt-3 flex-1 text-sm text-dim">{t.blurb}</p>
                <p className="mt-3 font-mono text-xs text-faint">{t.examples.join(" · ")}</p>
              </Link>
            </li>
          );
        })}
      </ul>

      {type && (
        <section>
          <h2 className="mb-4 border-b border-line pb-2 font-pixel text-xs uppercase" style={{ color: AGENT_TYPES[type].color }}>
            New {AGENT_TYPES[type].label} agent
          </h2>
          {type === "financial" ? <FinancialStrategyForm existing={null} template={null} /> : <PreviewStrategyForm key={type} type={type} template={null} />}
        </section>
      )}
    </div>
  );
}
