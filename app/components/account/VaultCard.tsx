"use client";
// Your trading vault: a program account on Solana that holds what your agents trade, and that only
// your wallet can withdraw from (solana/programs/shade_vault). Create it once, fund it, take funds
// back at any time. Every transaction here is signed by your wallet; the agent never sees this card.
import { type Asset, createVaultIxs, depositIxs, withdrawIxs } from "@shade/shared";
import { address, createNoopSigner } from "@solana/kit";
import { useState } from "react";
import { useAction } from "@/lib/client/action";
import { pollKeys, useVault, useWalletHoldings } from "@/lib/client/hooks";
import { SOLANA_ASSET_LIST, SOLANA_CLUSTER, SPL, VAULT_PROGRAM_ID, explorerUrl, sendInstructions, shownAssets, toBase } from "@/lib/client/solana";
import { PreviewNote } from "../game";
import { useApp } from "../Providers";
import { Button, ErrorNote, Loading, Mono, fmtUnits } from "../ui";
import { MASK } from "./Holdings";

const input = "rounded-sm border border-line-bright bg-panel-2 px-2 py-1.5";

function AssetSelect({ value, onChange, label }: { value: Asset; onChange: (a: Asset) => void; label: string }) {
  return (
    <select aria-label={label} className={input} value={value} onChange={(e) => onChange(e.target.value as Asset)}>
      {SOLANA_ASSET_LIST.map((a) => (
        <option key={a} value={a}>
          {a}
        </option>
      ))}
    </select>
  );
}

export function VaultCard({ hidden }: { hidden: boolean }) {
  const { accountId, requireWallet } = useApp();
  const vault = useVault();
  const holdings = useWalletHoldings();
  const { run, busy } = useAction();
  const [depAsset, setDepAsset] = useState<Asset>("SOL");
  const [depAmount, setDepAmount] = useState("");
  const [wdAsset, setWdAsset] = useState<Asset>("SOL");
  const [wdAmount, setWdAmount] = useState("");
  const [error, setError] = useState<string | null>(null);

  if (!VAULT_PROGRAM_ID) {
    return <PreviewNote>The vault program isn&apos;t deployed on {SOLANA_CLUSTER} yet. Until it is, your agents trade a mock ledger and nothing moves on chain.</PreviewNote>;
  }
  if (!vault.data) return vault.error ? <ErrorNote error={vault.error} /> : <Loading label="Reading your vault…" />;
  const v = vault.data;
  const programId = VAULT_PROGRAM_ID;
  const owner = createNoopSigner(address(accountId!));
  const reload = [pollKeys.vault(accountId!), pollKeys.walletHoldings(accountId!)];

  const send = (name: string, build: () => Promise<Parameters<typeof sendInstructions>[1]>, success: string) =>
    run(
      name,
      async () => {
        setError(null);
        return sendInstructions(await requireWallet(), await build());
      },
      { success, successBody: (sig) => `Signature ${sig.slice(0, 8)}…`, reload, errorToast: false },
    ).then((r) => {
      if (r && !r.ok && !r.cancelled) setError(r.error);
      return r?.ok ?? false;
    });

  if (!v.state) {
    return (
      <div className="space-y-3 text-sm">
        <p className="text-dim">
          Your agents trade from a vault that only your wallet can withdraw from. Create it once: you pay its rent (about 0.002 SOL), and it holds{" "}
          {SOLANA_ASSET_LIST.join(" and ")}.
        </p>
        <Button
          loading={busy === "create"}
          disabled={!!busy}
          onClick={() => void send("create", () => createVaultIxs({ programId, owner, mints: SOLANA_ASSET_LIST.map((a) => SPL[a].mint!) }), "Vault created")}
        >
          Create vault
        </Button>
        <ErrorNote error={error} />
      </div>
    );
  }

  const depNum = Number(depAmount);
  const wdNum = Number(wdAmount);
  const walletHas = holdings.data?.amounts[depAsset] ?? null;
  return (
    <div className="space-y-4 text-sm" data-testid="vault-card">
      <ul className="divide-y divide-line rounded-sm border border-line">
        {shownAssets(v.amounts).map((a) => (
          <li key={a} className="flex items-center justify-between px-3 py-2">
            <span>{a}</span>
            <span className="font-mono tabular-nums" data-testid={`vault-${a}`}>
              {hidden ? MASK : fmtUnits(v.amounts[a])}
            </span>
          </li>
        ))}
      </ul>

      <div className="space-y-2">
        <div className="font-mono text-[11px] uppercase text-faint">Deposit from your wallet</div>
        <div className="flex flex-wrap gap-2">
          <AssetSelect label="Deposit asset" value={depAsset} onChange={setDepAsset} />
          <input aria-label="Deposit amount" inputMode="decimal" placeholder="0.0" className={`${input} w-28 font-mono`} value={depAmount} onChange={(e) => setDepAmount(e.target.value)} />
          <Button
            loading={busy === "deposit"}
            disabled={!!busy || !(depNum > 0)}
            onClick={() =>
              void send("deposit", () => depositIxs({ programId, owner, mint: SPL[depAsset].mint!, decimals: SPL[depAsset].decimals, amount: toBase(depAsset, depNum) }), `Deposited ${depNum} ${depAsset}`).then(
                (ok) => ok && setDepAmount(""),
              )
            }
          >
            Deposit
          </Button>
        </div>
        {walletHas !== null && (
          <div className="text-xs text-faint">
            In your wallet: {hidden ? MASK : fmtUnits(walletHas)} {depAsset}
            {depAsset === "SOL" && " (keep some for fees)"}
          </div>
        )}
      </div>

      <div className="space-y-2">
        <div className="font-mono text-[11px] uppercase text-faint">Withdraw to your wallet</div>
        <div className="flex flex-wrap gap-2">
          <AssetSelect label="Withdraw asset" value={wdAsset} onChange={setWdAsset} />
          <input aria-label="Withdraw amount" inputMode="decimal" placeholder="0.0" className={`${input} w-28 font-mono`} value={wdAmount} onChange={(e) => setWdAmount(e.target.value)} />
          <button type="button" className="text-xs text-accent hover:underline" onClick={() => setWdAmount(String(v.amounts[wdAsset]))}>
            Max
          </button>
          <Button
            loading={busy === "withdraw"}
            disabled={!!busy || !(wdNum > 0)}
            onClick={() => {
              // Max sends the exact base-unit balance, so no float rounding leaves dust behind.
              const amount = wdNum === v.amounts[wdAsset] ? v.base[wdAsset] : toBase(wdAsset, wdNum);
              void send("withdraw", () => withdrawIxs({ programId, owner, mint: SPL[wdAsset].mint!, amount }), `Withdrew ${wdNum} ${wdAsset}`).then((ok) => ok && setWdAmount(""));
            }}
          >
            Withdraw
          </Button>
        </div>
        <p className="text-xs text-faint">Only your wallet can withdraw, at any time, whatever your agents are doing. There is no other way out of the vault, and no admin key.</p>
      </div>

      <ErrorNote error={error} />
      <p className="text-xs text-faint">
        Vault{" "}
        <a href={explorerUrl("address", v.address)} target="_blank" rel="noopener noreferrer" className="text-accent underline">
          <Mono>{v.address.slice(0, 6)}…{v.address.slice(-4)}</Mono>
        </a>{" "}
        · Balances and trades in this vault are public on chain; only your strategy is sealed. Encrypted balances (Arcium) come next.
      </p>
    </div>
  );
}
