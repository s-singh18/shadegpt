"use client";
// An agent's strategy: a brief (the prompt it works from) plus the levers for its type.
// Financial strategies are encrypted twice in this browser: once to the attested enclave key (so the
// agent can run them) and once to your own receipt key (so you can read and edit them later). Our
// server only ever receives the two ciphertexts.
import { type Levers, Levers as LeversSchema, type SealedEnvelope, StrategyPayload, aad, defaultLevers, fromB64, seal, sealViolations, thesisSignalGaps, withFrequencyLimits } from "@shade/shared";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { AGENT_TYPES, type AgentType } from "@/lib/agentTypes";
import type { AgentListing } from "@/lib/catalog";
import { useAction } from "@/lib/client/action";
import { api } from "@/lib/client/api";
import { recordRevision } from "@/lib/client/memory";
import { type OpenedStrategy, pollKeys, useSnapshot } from "@/lib/client/hooks";
import { watchUntil } from "@/lib/client/toast";
import { useApp } from "../Providers";
import { PreviewLevers } from "../agents/levers/PreviewLevers";
import { Button, Card, ErrorNote, Mono, Pill } from "../ui";
import { GuardrailPreview } from "./GuardrailPreview";
import { LeverPanel, withAppAssets } from "./LeverPanel";
import { ModelPicker } from "./ModelPicker";
import { devModelsEnabled, pickViolations } from "@/lib/models";

type SnapshotData = NonNullable<ReturnType<typeof useSnapshot>["data"]>;

const FINANCIAL_EXAMPLES = [
  "Accumulate SOL on dips when market sentiment turns fearful (Fear & Greed under 30). Take profit at 15%.",
  "Buy ETH when perp funding turns negative while sentiment is neutral or better; otherwise hold USDC.",
  "Keep most capital in USDC. Rotate a small slice into SOL only when sentiment is improving day over day.",
];

export function BriefCard({
  type,
  name,
  setName,
  brief,
  setBrief,
  examples,
}: {
  type: AgentType;
  name: string;
  setName: (s: string) => void;
  brief: string;
  setBrief: (s: string) => void;
  examples: string[];
}) {
  const t = AGENT_TYPES[type];
  return (
    <Card title="Brief your agent">
      <input
        aria-label="Strategy name"
        className="mb-3 w-full rounded-sm border border-line-bright bg-panel-2 px-3 py-2"
        placeholder="Agent name"
        value={name}
        maxLength={80}
        onChange={(e) => setName(e.target.value)}
      />
      <textarea
        aria-label="Trading thesis"
        className="h-40 w-full resize-y rounded-sm border border-line-bright bg-panel-2 px-3 py-2 leading-relaxed"
        placeholder={`Tell your ${t.label.toLowerCase()} agent its job in plain English: what to do, when, and when to stop.`}
        value={brief}
        maxLength={2000}
        onChange={(e) => setBrief(e.target.value)}
      />
      {examples.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-2">
          {examples.map((ex) => (
            <button key={ex} onClick={() => setBrief(ex)} className="rounded-sm border border-line px-3 py-1 text-left text-xs text-dim hover:border-accent hover:text-text">
              {ex.length > 64 ? `${ex.slice(0, 64)}…` : ex}
            </button>
          ))}
        </div>
      )}
      <p className="mt-3 text-xs text-faint">
        {type === "financial"
          ? "The model reads this brief as your strategy. It can only propose trades. The levers below are enforced in code inside the enclave, and the model cannot override them."
          : "The agent works from this brief. The levers below are hard limits it cannot go past."}
      </p>
    </Card>
  );
}

/** Hire a financial agent from a template, create a custom one, or re-brief one you own. */
export function FinancialStrategyForm({
  existing,
  template,
  linkTemplate = true,
}: {
  existing: OpenedStrategy | null;
  template: AgentListing | null;
  /** False when the template only pre-fills the form (it isn't runnable yet): the agent is saved as custom. */
  linkTemplate?: boolean;
}) {
  const { accountId, receiptKey, enclaveOk, enclavePubKey, enclave } = useApp();
  const router = useRouter();
  const { data: snap } = useSnapshot();

  const [name, setName] = useState(existing?.payload?.name ?? template?.name ?? "My agent");
  const [thesis, setThesis] = useState(existing?.payload?.thesis ?? template?.examplePrompt ?? "");
  // Frequency limits written out explicitly, so the panel shows them and the agent's prompt carries them.
  const [levers, setLevers] = useState<Levers>(() => withAppAssets(withFrequencyLimits(existing?.payload?.levers ?? defaultLevers("conservative"))));
  const [model, setModel] = useState<string | undefined>(existing?.payload?.model);
  const { run, busy } = useAction();
  const [error, setError] = useState<string | null>(null);
  const [sealedPreview, setSealedPreview] = useState<SealedEnvelope | null>(null);

  const leverCheck = LeversSchema.safeParse(levers);
  const problems = [
    ...(thesis.trim().length < 10 ? ["Write a brief of at least 10 characters."] : []),
    ...(leverCheck.success ? [] : leverCheck.error.issues.map((i) => i.message)),
    ...sealViolations(levers).map((v) => `${v}.`),
    ...pickViolations(model).map((v) => `${v}.`),
  ];
  // A brief that names a signal the agent won't fetch can never be met: warn, but let it seal.
  const signalGaps = thesisSignalGaps(thesis, levers.signals);
  const templateId = existing?.payload?.templateId ?? (linkTemplate ? template?.id : undefined);
  const examples = template ? [template.examplePrompt, ...FINANCIAL_EXAMPLES] : FINANCIAL_EXAMPLES;

  async function save() {
    if (!accountId || !receiptKey || !enclavePubKey) return;
    setError(null);
    const id = existing?.id ?? crypto.randomUUID();
    // The newest snapshot in hand, so "picked up your changes" waits for the agent's runs after this save.
    const baselineAt = snap?.snapshot?.at ?? 0;
    const res = await run(
      "seal",
      async () => {
        const payload = StrategyPayload.parse({
          v: 1,
          strategyId: id,
          accountId,
          name: name.trim() || "Agent",
          thesis: thesis.trim(),
          agentType: "financial",
          ...(templateId ? { templateId } : {}),
          levers,
          ...(model ? { model } : {}),
          receiptPubKey: receiptKey.publicKeyB64,
          createdAt: existing?.payload?.createdAt ?? Date.now(),
        });
        const a = aad.strategy(id, accountId);
        const envelope = seal(enclavePubKey, a, payload);
        const userEnvelope = seal(fromB64(receiptKey.publicKeyB64), a, payload);
        setSealedPreview(envelope);
        await api.saveStrategy({ id, envelope, userEnvelope });
        // The history is a convenience: a failed write must not fail a save that already landed.
        await recordRevision(accountId, id, { at: Date.now(), name: payload.name, thesis: payload.thesis, levers: payload.levers }).catch(() => {});
      },
      {
        // A new agent must be in the list before we navigate to it, or its page shows "No agent here."
        reload: [pollKeys.strategies(accountId)],
        success: existing ? "Changes sealed" : "Agent sealed and activated",
        errorToast: false,
        then: () => {
          if (existing) watchPickup(accountId, id, baselineAt);
          else {
            router.push(`/agents/${id}`);
            watchFirstRun(accountId, id);
          }
        },
      },
    );
    if (res && !res.ok && !res.cancelled) setError(res.error);
  }

  return (
    <div className="grid gap-6 lg:grid-cols-[1fr_22rem]">
      <div className="space-y-6">
        <BriefCard type="financial" name={name} setName={setName} brief={thesis} setBrief={setThesis} examples={examples} />
        <Card title="Levers (hard limits)">
          <LeverPanel levers={levers} onChange={setLevers} />
        </Card>
        {/* Dev builds only until the agent's model registry lands: today the agent runs its default model whatever is sealed. */}
        {devModelsEnabled && (
          <Card title="Model">
            <ModelPicker value={model} onChange={setModel} />
          </Card>
        )}
      </div>

      <aside className="space-y-6 lg:sticky lg:top-20 lg:self-start">
        <Card title="Guardrail preview">
          {/* An error snapshot carries zeros, not your balance (the agent couldn't read it): use the example instead. */}
          <GuardrailPreview
            levers={levers}
            balances={snap?.snapshot && !snap.snapshot.error ? snap.snapshot.balances : null}
            prices={snap?.snapshot && !snap.snapshot.error ? snap.snapshot.prices : null}
            unreadable={!!snap?.snapshot?.error}
          />
        </Card>
        <Card title={existing ? "Re-brief" : templateId ? "Hire" : "Seal & activate"}>
          <div className="space-y-3 text-sm">
            <div className="flex items-center gap-2">
              {enclaveOk ? (
                <Pill tone={enclave?.report.mode === "dev" ? "warn" : "good"}>Sealing to enclave kid {enclave?.report.kid.slice(0, 8)}</Pill>
              ) : (
                <Pill tone="bad">Enclave not verified: sealing disabled</Pill>
              )}
            </div>
            {problems.length > 0 && (
              <ul className="space-y-1 text-xs text-warn">
                {problems.map((p) => (
                  <li key={p}>• {p}</li>
                ))}
              </ul>
            )}
            {signalGaps.length > 0 && (
              <ul className="space-y-1 text-xs text-warn" aria-label="Signal warnings">
                {signalGaps.map((g) => (
                  <li key={g.source}>
                    • Your brief mentions {g.label}, but that signal is off, so the agent never sees it and a condition on it can never be met.{" "}
                    {g.source === "webhook" ? (
                      "Add the webhook under Off-chain signals."
                    ) : (
                      <button type="button" className="underline" onClick={() => setLevers({ ...levers, signals: { ...levers.signals, [g.source]: true } })}>
                        Turn on {g.label}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
            <ErrorNote error={error} />
            <Button className="w-full" loading={busy === "seal"} disabled={!enclaveOk || !receiptKey || problems.length > 0 || !!busy} onClick={() => void save()}>
              {busy === "seal" ? "Sealing…" : existing ? "Re-seal & save" : templateId ? "Hire & activate" : "Seal & activate"}
            </Button>
            <p className="text-xs text-faint">
              Encrypted in this browser with X25519 + AES-256-GCM. Our server stores the ciphertext and your account id, nothing else.
            </p>
            {sealedPreview && (
              <details className="text-xs">
                <summary className="cursor-pointer text-dim">What our server received</summary>
                <Mono className="mt-2 block text-faint">{JSON.stringify({ ...sealedPreview, ct: sealedPreview.ct.slice(0, 64) + "…" }, null, 1)}</Mono>
              </details>
            )}
          </div>
        </Card>
      </aside>
    </div>
  );
}

/** A new agent appears in the snapshot only once the enclave has read it, so lastEvalAt being set is its first run. */
export function watchFirstRun(accountId: string, id: string) {
  watchUntil<SnapshotData>({
    key: pollKeys.snapshot(accountId),
    id: `first-run:${id}`,
    check: (d) => (d?.snapshot?.strategies.find((s) => s.id === id)?.lastEvalAt ? "ok" : null),
    pending: "Waiting for the agent's first check",
    pendingBody: "The enclave picks up new agents on its next run.",
    success: () => ({ title: "Agent ran its first check" }),
  });
}

/**
 * The agent re-reads every strategy on each run and seals a fresh snapshot at the end of it. The
 * first snapshot after the save can come from a run that started before the save landed, so wait
 * for a second one. lastEvalAt is no use here: it only moves when the agent's eval interval is
 * due (15 minutes by default), well past the watcher's timeout.
 */
export function watchPickup(accountId: string, id: string, baselineAt: number) {
  const runs = new Set<number>();
  watchUntil<SnapshotData>({
    key: pollKeys.snapshot(accountId),
    id: `pickup:${id}:${Date.now()}`,
    check: (d) => {
      const at = d?.snapshot?.at;
      if (at && at > baselineAt) runs.add(at);
      return runs.size >= 2 ? "ok" : null;
    },
    pending: "Waiting for the agent to pick up your changes",
    success: () => ({ title: "Agent picked up your changes" }),
  });
}

/** Security and content agents: brief and levers are shown, but they can't be deployed yet. */
export function PreviewStrategyForm({ type, template }: { type: Exclude<AgentType, "financial">; template: AgentListing | null }) {
  const [name, setName] = useState(template?.name ?? `My ${AGENT_TYPES[type].label.toLowerCase()} agent`);
  const [brief, setBrief] = useState(template?.examplePrompt ?? "");
  return (
    <div className="grid gap-6 lg:grid-cols-[1fr_22rem]">
      <div className="space-y-6">
        <BriefCard type={type} name={name} setName={setName} brief={brief} setBrief={setBrief} examples={template ? [template.examplePrompt] : []} />
        <Card title="Levers (hard limits)">
          <PreviewLevers type={type} />
        </Card>
      </div>
      <aside className="space-y-6 lg:sticky lg:top-20 lg:self-start">
        <Card title="Deploy">
          <div className="space-y-3 text-sm">
            <Button className="w-full" disabled>
              Coming soon
            </Button>
            <p className="text-xs text-faint">
              {AGENT_TYPES[type].label} agents can&apos;t run in the enclave yet. You can shape the brief and levers now; nothing is saved or sent.
            </p>
          </div>
        </Card>
      </aside>
    </div>
  );
}

