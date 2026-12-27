import type { Metadata } from "next";
import { MODEL_CATALOG, type ModelInfo } from "@shade/shared";
import { PageTitle, PreviewNote } from "@/components/game";
import { Card, Pill } from "@/components/ui";
import { HOST_LABEL, PRIVACY_LABEL } from "@/lib/models";

export const metadata: Metadata = { title: "Models" };

function price(m: ModelInfo): string {
  if (!m.pricePer1M) return m.host === "local" ? "Free (your machine)" : "See provider";
  return `$${m.pricePer1M.in} in · $${m.pricePer1M.out} out per 1M tokens`;
}

function ModelCard({ m }: { m: ModelInfo }) {
  const p = PRIVACY_LABEL[m.privacy];
  return (
    <Card>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="font-pixel text-[11px] uppercase leading-relaxed text-text">{m.label}</h2>
          <p className="mt-1 font-mono text-xs text-faint">{m.kind === "finetune" ? `Fine-tune of ${m.baseModel}` : m.baseModel}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Pill tone={p.tone}>{p.short}</Pill>
          {m.kind === "finetune" && <Pill tone="accent">Our fine-tune</Pill>}
        </div>
      </div>
      <p className="mt-3 text-sm text-dim">{m.note}</p>
      <dl className="mt-4 grid gap-x-6 gap-y-2 border-t border-dashed border-line pt-4 text-sm sm:grid-cols-2">
        <div>
          <dt className="text-xs text-faint">Served by</dt>
          <dd>{HOST_LABEL[m.host]}</dd>
        </div>
        <div>
          <dt className="text-xs text-faint">Price</dt>
          <dd>{price(m)}</dd>
        </div>
        <div className="sm:col-span-2">
          <dt className="text-xs text-faint">Privacy</dt>
          <dd className="text-dim">{p.long}</dd>
        </div>
      </dl>
      {m.evals.length > 0 && (
        <div className="mt-4 border-t border-dashed border-line pt-4">
          <p className="mb-2 font-pixel text-[9px] uppercase tracking-widest text-accent">Measured offline</p>
          <ul className="grid gap-2 sm:grid-cols-3">
            {m.evals.map((e) => (
              <li key={e.label} title={e.source}>
                <p className="text-xs text-faint">{e.label}</p>
                <p className="font-mono text-sm">{e.value}</p>
                <p className="text-[11px] text-faint">{e.source}</p>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Card>
  );
}

export default function ModelsPage() {
  const live = MODEL_CATALOG.filter((m) => !m.devOnly);
  const dev = MODEL_CATALOG.filter((m) => m.devOnly);
  return (
    <>
      <PageTitle kicker="▶ Brains" title="Models">
        The open-weight models your agents can think with, each served from a TEE so the prompt (your brief, balances and limits) stays private.
        Soon you&apos;ll pick one per agent, sealed with the rest of its strategy so our server never sees the choice. Until then, agents run on the
        default.
      </PageTitle>
      <PreviewNote>
        Only the models under &quot;Run your agents&quot; can run real strategies today. Our fine-tune runs on a developer&apos;s machine for testing,
        without a TEE; it becomes selectable once it&apos;s served from a GPU TEE and passes its readiness bars.
      </PreviewNote>
      <section className="space-y-4">
        <h2 className="font-pixel text-[10px] uppercase tracking-widest text-faint">Run your agents</h2>
        {live.map((m) => (
          <ModelCard key={m.id} m={m} />
        ))}
      </section>
      <section className="mt-8 space-y-4">
        <h2 className="font-pixel text-[10px] uppercase tracking-widest text-faint">In testing (dev only)</h2>
        {dev.map((m) => (
          <ModelCard key={m.id} m={m} />
        ))}
      </section>
    </>
  );
}
