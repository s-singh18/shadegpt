"use client";
// One-time setup that lets the agent trade for you on NEAR testnet.
//
// On testnet there is no NEAR Intents contract, so the agent calls Rhea Finance directly. That
// needs a FunctionCall access key on your own account for each contract it touches — one key per
// contract, because a NEAR FunctionCall key permits exactly one receiver_id. Each key is added
// with no allowance and an explicit method list, so the agent can swap and can never move NEAR
// out, add keys, or delete the account. Your full-access key stays in your wallet, untouched.
//
// We only show keys whose enclave signature verified in Providers, so our server cannot
// substitute a key of its own for you to authorize.
import { useState } from "react";
import { TESTNET_TOKENS } from "@shade/shared";
import { useTestnetSetup } from "@/lib/client/hooks";
import { ALLOWED_METHODS, REF_METHODS, planSetup } from "@/lib/client/testnetSetup";
import { NEAR_NETWORK } from "@/lib/client/wallet";
import { useApp } from "../Providers";
import { Button, Card, ErrorNote, Mono, Pill } from "../ui";

export const RPC_URL = "https://test.rpc.fastnear.com";

const LABELS: Record<string, string> = {
  [TESTNET_TOKENS.NEAR.tokenId]: "wNEAR token",
  [TESTNET_TOKENS.USDC.tokenId]: "testnet USDC token",
};

export function TestnetSetupCard({ flat }: { flat?: boolean }) {
  const { accountId, enclave, enclaveOk, requireWallet } = useApp();
  const { data: status, error: loadError, reload } = useTestnetSetup(RPC_URL);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const keys = enclave?.agentFunctionKeys ?? [];

  // Only relevant on testnet.
  if (NEAR_NETWORK !== "testnet") return null;

  async function run() {
    if (!accountId || !status) return;
    setBusy(true);
    setError(null);
    try {
      const plan = planSetup(accountId, status);
      if (!plan.length) return;
      const w = await requireWallet();
      await w.runSetup(plan);
      await reload();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const mismatch = status?.keys.find((k) => k.mismatch);

  return (
    <Card
      title={flat ? undefined : "Testnet trading setup"}
      flat={flat}
      action={status?.ready ? <Pill tone="good">✓ ready</Pill> : <Pill tone="warn">setup needed</Pill>}
    >
      {!accountId ? (
        <p className="text-sm text-dim">Connect your testnet wallet to set up trading.</p>
      ) : !keys.length ? (
        <p className="text-sm text-dim">
          The enclave derives its scoped signing keys on its next run after your first strategy. Save a strategy, then come back.
        </p>
      ) : !enclaveOk ? (
        <p className="text-sm text-bad">The enclave did not verify. Don&apos;t register any keys.</p>
      ) : (
        <div className="space-y-3 text-sm">
          {mismatch && (
            <p className="text-bad">
              A key on your account is {mismatch.mismatch}, not scoped to{" "}
              <span className="font-mono">{mismatch.receiverId}</span>. Remove it in your wallet before continuing.
            </p>
          )}

          <ul className="space-y-2">
            {(status?.keys ?? []).map((k) => (
              <li key={k.publicKey} className="flex flex-wrap items-center gap-2">
                {k.registered ? <Pill tone="good">✓</Pill> : <Pill tone="dim">pending</Pill>}
                <span>{LABELS[k.receiverId] ?? "Rhea exchange"}</span>
                <Mono className="text-xs text-faint">{k.receiverId}</Mono>
                <span className="text-xs text-faint">{(ALLOWED_METHODS[k.receiverId] ?? REF_METHODS).join(", ")}</span>
              </li>
            ))}
            {(status?.storage ?? []).map((s) => (
              <li key={s.tokenId} className="flex flex-wrap items-center gap-2">
                {s.registered ? <Pill tone="good">✓</Pill> : <Pill tone="dim">pending</Pill>}
                <span>Storage registration</span>
                <Mono className="text-xs text-faint">{s.tokenId}</Mono>
              </li>
            ))}
          </ul>

          <p className="text-xs text-faint">
            Each key is scoped to one contract with no NEAR allowance, so the agent can swap and can never transfer NEAR out or add
            keys. Storage registration costs about 0.00125 NEAR per token. Your wallet may ask you to approve more than one
            transaction: a NEAR transaction has a single receiver, and these target different contracts. Revoke any key any time from
            your wallet.
          </p>

          {!status ? (
            <p className="text-dim">Checking your account…</p>
          ) : status.ready ? (
            <p className="text-good">Setup complete. The agent can trade once you approve a proposal.</p>
          ) : (
            <Button onClick={() => void run()} disabled={busy}>
              {busy ? "Confirm in wallet…" : "Authorize testnet trading"}
            </Button>
          )}
          <ErrorNote error={error ?? loadError} />
        </div>
      )}
    </Card>
  );
}
