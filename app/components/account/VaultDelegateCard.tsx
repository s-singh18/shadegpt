"use client";
// Agent access: name the enclave's key as your vault's delegate, with caps the program enforces on
// chain (allowed assets, a maximum per trade, trades per day). The delegate can only swap, and only
// back into the vault; it can never withdraw. These caps sit on top of each agent's own levers,
// which the enclave checks first.
import { type Asset, type VaultState, DELEGATE_FEE_TOPUP_LAMPORTS, revokeDelegateIx, setDelegateIxs, vaultAddress } from "@shade/shared";
import { address, createNoopSigner } from "@solana/kit";
import { useState } from "react";
import { useAction } from "@/lib/client/action";
import { pollKeys, useSnapshot, useVault } from "@/lib/client/hooks";
import { SOLANA_ASSET_LIST, SOLANA_CLUSTER, SPL, VAULT_PROGRAM_ID, explorerUrl, lamportsOf, sendInstructions, toBase } from "@/lib/client/solana";
import { PreviewNote } from "../game";
import { useApp } from "../Providers";
import { Button, ErrorNote, Loading, Mono, Pill, fmtUnits, usd } from "../ui";

const DEFAULT_CAPS: Partial<Record<Asset, string>> = { USDC: "50", SOL: "0.25", ETH: "0.02" };
const input = "rounded-sm border border-line-bright bg-panel-2 px-2 py-1.5 font-mono";

function capsLine(state: VaultState): string {
  return state.caps
    .map((c) => {
      const a = SOLANA_ASSET_LIST.find((x) => SPL[x].mint === c.mint);
      return a ? `${fmtUnits(Number(c.maxIn) / 10 ** SPL[a].decimals)} ${a}` : `${c.maxIn} of ${c.mint.slice(0, 4)}…`;
    })
    .join(", ");
}

export function VaultDelegateCard() {
  const { accountId, enclave, requireWallet } = useApp();
  const vault = useVault();
  const { data: snap } = useSnapshot();
  const { run, busy } = useAction();
  const [caps, setCaps] = useState<Partial<Record<Asset, string>>>(DEFAULT_CAPS);
  const [perDay, setPerDay] = useState("10");
  const [error, setError] = useState<string | null>(null);

  if (!VAULT_PROGRAM_ID) return null;
  if (!vault.data) return vault.error ? <ErrorNote error={vault.error} /> : <Loading label="Reading your vault…" />;
  const state = vault.data.state;
  if (!state) return <p className="text-sm text-dim">Create your vault first. Then you can let your agents trade it.</p>;

  const stmt = enclave?.agentSolanaDelegate ?? null;
  const programId = VAULT_PROGRAM_ID;
  const owner = createNoopSigner(address(accountId!));
  const prices = snap?.snapshot && !snap.snapshot.error ? snap.snapshot.prices : null;
  const current = state.delegate;
  const isAgent = !!stmt && current === stmt.delegate;

  const send = (name: string, build: () => Promise<Parameters<typeof sendInstructions>[1]>, success: string) =>
    run(
      name,
      async () => {
        setError(null);
        return sendInstructions(await requireWallet(), await build());
      },
      { success, reload: [pollKeys.vault(accountId!)], errorToast: false },
    ).then((r) => {
      if (r && !r.ok && !r.cancelled) setError(r.error);
    });

  const capValues = SOLANA_ASSET_LIST.map((a) => ({ a, n: Number(caps[a] ?? "") }));
  const capsValid = capValues.every((c) => c.n > 0) && Number.isInteger(Number(perDay)) && Number(perDay) >= 1 && Number(perDay) <= 1000;

  return (
    <div className="space-y-4 text-sm" data-testid="delegate-card">
      <div className="flex flex-wrap items-center gap-2">
        {isAgent ? <Pill tone="good">✓ agent can trade</Pill> : current ? <Pill tone="warn">another key</Pill> : <Pill tone="dim">not delegated</Pill>}
        {current && <span className="text-xs text-dim">Caps: {capsLine(state)} per trade · {state.maxTradesPerDay} trades a day</span>}
      </div>

      {current && !isAgent && (
        <p className="text-xs text-warn">
          Your vault names <Mono>{current.slice(0, 6)}…</Mono> as its delegate, which is not the attested agent key{stmt ? "" : " (none verified yet)"}. It may belong to an earlier
          enclave. Revoke it, or replace it below.
        </p>
      )}

      {!stmt ? (
        <p className="text-dim">
          Waiting for the agent&apos;s delegate key. It appears once the enclave&apos;s attestation verifies and the agent has seen your account (after its next tick).
        </p>
      ) : (
        <div className="space-y-3">
          <p className="text-xs text-dim">
            Agent key{" "}
            <a href={explorerUrl("address", stmt.delegate)} target="_blank" rel="noopener noreferrer" className="text-accent underline">
              <Mono>{stmt.delegate.slice(0, 6)}…{stmt.delegate.slice(-4)}</Mono>
            </a>
            , signed by the attested enclave. It can only swap inside these caps, and every swap must pay back into your vault in the same transaction.
          </p>
          <div className="grid grid-cols-[auto_1fr] items-center gap-x-3 gap-y-2">
            {SOLANA_ASSET_LIST.map((a) => (
              <label key={a} className="contents">
                <span className="text-xs text-faint">Max {a} per trade</span>
                <span className="flex items-center gap-2">
                  <input
                    aria-label={`Max ${a} per trade`}
                    inputMode="decimal"
                    className={`${input} w-28`}
                    value={caps[a] ?? ""}
                    onChange={(e) => setCaps((c) => ({ ...c, [a]: e.target.value }))}
                  />
                  {prices && Number(caps[a]) > 0 && <span className="text-xs text-faint">≈ {usd(Number(caps[a]) * prices[a])}</span>}
                </span>
              </label>
            ))}
            <span className="text-xs text-faint">Trades per day</span>
            <input aria-label="Trades per day" inputMode="numeric" className={`${input} w-28`} value={perDay} onChange={(e) => setPerDay(e.target.value)} />
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              loading={busy === "delegate"}
              disabled={!!busy || !capsValid}
              onClick={() =>
                void send(
                  "delegate",
                  async () => {
                    // Only top the delegate up to the target, so re-delegating a funded key sends
                    // no SOL (it pays swap fees from the same balance each time).
                    const have = await lamportsOf(stmt.delegate);
                    return setDelegateIxs({
                      programId,
                      owner,
                      delegate: stmt.delegate,
                      caps: capValues.map(({ a, n }) => ({ mint: SPL[a].mint!, maxIn: toBase(a, n) })),
                      maxTradesPerDay: Number(perDay),
                      feeTopUpLamports: have >= DELEGATE_FEE_TOPUP_LAMPORTS ? 0n : DELEGATE_FEE_TOPUP_LAMPORTS - have,
                    });
                  },
                  isAgent ? "Caps updated" : "Agent can now trade your vault",
                )
              }
            >
              {isAgent ? "Update caps" : "Let the agent trade"}
            </Button>
            {current && (
              <Button
                loading={busy === "revoke"}
                disabled={!!busy}
                onClick={() =>
                  void send("revoke", async () => [revokeDelegateIx({ programId, owner: owner.address, vault: await vaultAddress(programId, owner.address) })], "Agent access revoked")
                }
              >
                Revoke
              </Button>
            )}
          </div>
          <p className="text-xs text-faint">
            {isAgent ? "Updating" : "Naming the agent"} tops its key up to 0.01 SOL: it pays the network fee for every swap it sends. A re-delegation adds only what the key is short, so a
            funded key gets nothing. Worst case, a compromised key could lose up to the per-trade cap on each of its daily trades; your levers keep it well inside that.
          </p>
        </div>
      )}

      {SOLANA_CLUSTER !== "mainnet-beta" && (
        <PreviewNote>
          On {SOLANA_CLUSTER} the agent&apos;s trades are simulated: Jupiter, the swap venue, runs on mainnet only. Deposits, withdrawals and the delegate are real {SOLANA_CLUSTER} transactions.
        </PreviewNote>
      )}
      <ErrorNote error={error} />
    </div>
  );
}
