"use client";
// Write a thesis, set levers, seal. The strategy is encrypted twice in this browser: once to the
// attested enclave key (so the agent can run it) and once to your own receipt key (so you can read
// and edit it later). Our server only ever receives the two ciphertexts.
import { type Levers, Levers as LeversSchema, type SealedEnvelope, StrategyPayload, aad, defaultLevers, fromB64, seal } from "@shade/shared";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { api } from "@/lib/client/api";
import { type OpenedStrategy, useSnapshot, useStrategies } from "@/lib/client/hooks";
import { useApp } from "../Providers";
import { Button, Card, ErrorNote, Mono, Pill } from "../ui";
import { GuardrailPreview } from "./GuardrailPreview";
import { LeverPanel } from "./LeverPanel";

const EXAMPLES = [
  "Accumulate SOL on dips when market sentiment turns fearful (Fear & Greed under 30). Take profit at 15%.",
  "Buy ETH when perp funding turns negative while sentiment is neutral or better; otherwise hold USDC.",
  "Keep most capital in USDC. Rotate a small slice into NEAR only when sentiment is improving day over day.",
];

export function StrategyBuilder({ editId }: { editId: string | null }) {
  const { accountId } = useApp();
  const { data: strategies } = useStrategies();
  if (!accountId) return <p className="text-dim">Connect your wallet to build a strategy.</p>;
  if (!editId) return <BuilderForm existing={null} />;
  if (!strategies) return <p className="text-dim">Loading…</p>;
  const existing = strategies.find((s) => s.id === editId);
  if (!existing) return <p className="text-dim">Strategy not found.</p>;
  if (!existing.payload) return <p className="text-dim">This strategy was sealed in another browser and can&apos;t be opened here.</p>;
  return <BuilderForm existing={existing} />;
}

function BuilderForm({ existing }: { existing: OpenedStrategy | null }) {
  const { accountId, receiptKey, enclaveOk, enclavePubKey, enclave } = useApp();
  const router = useRouter();
  const { data: snap } = useSnapshot();

  const [name, setName] = useState(existing?.payload?.name ?? "My strategy");
  const [thesis, setThesis] = useState(existing?.payload?.thesis ?? "");
  const [levers, setLevers] = useState<Levers>(existing?.payload?.levers ?? defaultLevers("conservative"));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sealedPreview, setSealedPreview] = useState<SealedEnvelope | null>(null);

  const leverCheck = LeversSchema.safeParse(levers);
  const problems = [
    ...(thesis.trim().length < 10 ? ["Write a thesis of at least 10 characters."] : []),
    ...(leverCheck.success ? [] : leverCheck.error.issues.map((i) => i.message)),
  ];

  async function save() {
    if (!accountId || !receiptKey || !enclavePubKey) return;
    setSaving(true);
    setError(null);
    try {
      const id = existing?.id ?? crypto.randomUUID();
      const payload = StrategyPayload.parse({
        v: 1,
        strategyId: id,
        accountId,
        name: name.trim() || "Strategy",
        thesis: thesis.trim(),
        levers,
        receiptPubKey: receiptKey.publicKeyB64,
        createdAt: existing?.payload?.createdAt ?? Date.now(),
      });
      const a = aad.strategy(id, accountId);
      const envelope = seal(enclavePubKey, a, payload);
      const userEnvelope = seal(fromB64(receiptKey.publicKeyB64), a, payload);
      setSealedPreview(envelope);
      await api.saveStrategy({ id, envelope, userEnvelope });
      router.push("/vault");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="grid gap-6 lg:grid-cols-[1fr_22rem]">
      <div className="space-y-6">
        <Card title="Thesis">
          <input
            aria-label="Strategy name"
            className="mb-3 w-full rounded-lg border border-line-bright bg-panel-2 px-3 py-2"
            value={name}
            maxLength={80}
            onChange={(e) => setName(e.target.value)}
          />
          <textarea
            aria-label="Trading thesis"
            className="h-36 w-full resize-y rounded-lg border border-line-bright bg-panel-2 px-3 py-2 leading-relaxed"
            placeholder="Describe when to buy, what, and when to take profit, in plain English."
            value={thesis}
            maxLength={2000}
            onChange={(e) => setThesis(e.target.value)}
          />
          <div className="mt-2 flex flex-wrap gap-2">
            {EXAMPLES.map((ex) => (
              <button key={ex} onClick={() => setThesis(ex)} className="rounded-full border border-line px-3 py-1 text-left text-xs text-dim hover:border-accent hover:text-text">
                {ex.slice(0, 60)}…
              </button>
            ))}
          </div>
          <p className="mt-3 text-xs text-faint">
            The model reads this as your strategy. It can only propose trades. The levers below are enforced in code inside the enclave, and the model cannot override
            them.
          </p>
        </Card>
        <Card title="Levers (hard limits)">
          <LeverPanel levers={levers} onChange={setLevers} />
        </Card>
      </div>

      <aside className="space-y-6 lg:sticky lg:top-20 lg:self-start">
        <Card title="Guardrail preview">
          <GuardrailPreview levers={levers} balances={snap?.snapshot?.balances ?? null} prices={snap?.snapshot?.prices ?? null} />
        </Card>
        <Card title="Seal & activate">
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
            <ErrorNote error={error} />
            <Button className="w-full" disabled={!enclaveOk || !receiptKey || problems.length > 0 || saving} onClick={() => void save()}>
              {saving ? "Sealing…" : existing ? "Re-seal & save" : "Seal & activate"}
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
