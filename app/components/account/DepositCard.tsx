"use client";
import { ASSETS, ASSET_INFO, type Asset } from "@shade/shared";
import { useState } from "react";
import { useAction } from "@/lib/client/action";
import { api } from "@/lib/client/api";
import { useApp } from "../Providers";
import { Button, Card, ErrorNote, Mono } from "../ui";

export function DepositCard({ flat }: { flat?: boolean }) {
  const { deposits } = useApp();
  const [asset, setAsset] = useState<Asset>("USDC");
  const [amount, setAmount] = useState(100);
  const [refund, setRefund] = useState("");
  const [result, setResult] = useState<Awaited<ReturnType<typeof api.deposit>> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { run, busy } = useAction();

  if (deposits === "mock") {
    return (
      <Card title={flat ? undefined : "Fund"} flat={flat}>
        <p className="text-sm text-dim">Mock market: every new account starts with 10,000 USDC in the agent&apos;s ledger, so no deposit is needed.</p>
      </Card>
    );
  }
  return (
    <Card title={flat ? undefined : "Fund via NEAR Intents"} flat={flat}>
      <div className="space-y-3 text-sm">
        <div className="flex flex-wrap gap-2">
          <select aria-label="Deposit asset" className="rounded-sm border border-line-bright bg-panel-2 px-2 py-1.5" value={asset} onChange={(e) => setAsset(e.target.value as Asset)}>
            {ASSETS.map((a) => (
              <option key={a} value={a}>
                {a} ({ASSET_INFO[a].chain})
              </option>
            ))}
          </select>
          <input aria-label="Deposit amount" type="number" min={0} className="w-28 rounded-sm border border-line-bright bg-panel-2 px-2 py-1.5 font-mono" value={amount} onChange={(e) => setAmount(Number(e.target.value))} />
        </div>
        <input
          aria-label="Refund address"
          className="w-full rounded-sm border border-line-bright bg-panel-2 px-2 py-1.5 font-mono"
          placeholder={`Your ${ASSET_INFO[asset].chain.toUpperCase()} address for refunds`}
          value={refund}
          onChange={(e) => setRefund(e.target.value)}
        />
        <Button
          loading={busy === "deposit"}
          disabled={!!busy || !(amount > 0) || refund.length < 10}
          onClick={async () => {
            setError(null);
            // The form keeps its own error note beside the fields, so no error toast as well.
            const r = await run("deposit", () => api.deposit({ asset, amount, refundAddress: refund }), {
              success: "Deposit address ready",
              errorToast: false,
              then: setResult,
            });
            if (r && !r.ok && !r.cancelled) setError(r.error);
          }}
        >
          {busy === "deposit" ? "Getting address…" : "Get deposit address"}
        </Button>
        <ErrorNote error={error} />
        {result?.mode === "live" && (
          <div className="rounded-sm border border-line p-3">
            <div className="text-xs text-dim">Send {result.amountIn ?? amount} {asset} on {result.chain.toUpperCase()} to</div>
            <Mono className="mt-1 block">{result.depositAddress}</Mono>
            {result.deadline && <div className="mt-1 text-xs text-faint">before {new Date(result.deadline).toLocaleString()}</div>}
          </div>
        )}
        <p className="text-xs text-faint">The 1Click request is sent from our server, so the solver network doesn&apos;t see your IP.</p>
      </div>
    </Card>
  );
}
