"use client";
// Authorize the agent: register the enclave's per-account key on intents.near. We show it only
// after verifying the enclave's signature over (account, key) against the attested identity key,
// so our server can't substitute a key of its own. Revoking is one transaction.
import { useState } from "react";
import { INTENTS_CONTRACT } from "@/lib/client/wallet";
import { useApp } from "../Providers";
import { Button, Card, ErrorNote, InfoTip, Mono, Pill } from "../ui";

export function AgentKeyCard({ flat }: { flat?: boolean }) {
  const { enclave, enclaveOk, requireWallet } = useApp();
  const [busy, setBusy] = useState<"add" | "remove" | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const key = enclave?.agentKey;

  async function run(method: "add_public_key" | "remove_public_key") {
    if (!key) return;
    setBusy(method === "add_public_key" ? "add" : "remove");
    setError(null);
    try {
      const w = await requireWallet();
      await w.callMethod(INTENTS_CONTRACT, method, { public_key: key.publicKey });
      setDone(method === "add_public_key" ? "Agent key registered." : "Agent key revoked.");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card title={flat ? undefined : "Agent signing key"} flat={flat}>
      {!key ? (
        <p className="text-sm text-dim">The enclave derives a signing key for your account on its next run after your first strategy.</p>
      ) : !enclaveOk || !enclave?.agentKeyValid ? (
        <p className="text-sm text-bad">The agent key&apos;s enclave signature did not verify. Don&apos;t register it.</p>
      ) : (
        <div className="space-y-3 text-sm">
          <div className="flex items-center gap-2">
            {enclave.report.mode === "tee" ? (
              <Pill tone="good">✓ signed by the attested enclave</Pill>
            ) : (
              <Pill tone="warn">signed by the dev enclave (not attested)</Pill>
            )}
          </div>
          <Mono className="block text-dim">{key.publicKey}</Mono>
          <div className="relative flex items-center gap-2 text-xs text-faint">
            <span>What registering this key allows</span>
            <InfoTip label="What registering this key allows">
              <span className="block">
                Registering this key on <span className="font-mono">{INTENTS_CONTRACT}</span> lets the agent sign intents
                that spend your Intents balance.
              </span>
              <span className="block">The key never leaves the TEE, and every trade it signs passes your levers first.</span>
              <span className="block">Revoke it any time.</span>
            </InfoTip>
          </div>
          <div className="flex gap-2">
            <Button onClick={() => void run("add_public_key")} disabled={!!busy}>
              {busy === "add" ? "Confirm in wallet…" : "Authorize agent"}
            </Button>
            <Button variant="danger" onClick={() => void run("remove_public_key")} disabled={!!busy}>
              {busy === "remove" ? "Confirm in wallet…" : "Revoke"}
            </Button>
          </div>
          {done && <p className="text-good">{done}</p>}
          <ErrorNote error={error} />
        </div>
      )}
    </Card>
  );
}
