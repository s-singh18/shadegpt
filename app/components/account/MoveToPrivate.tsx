"use client";
// "Move to private": your agents now trade your private balance, so any funds left in the old public
// trading vault (shade_vault) can move into it in one transaction per asset: the vault pays your
// wallet's token account, and the pool shields from it, in the same transaction your wallet signs.
// The vault program stays deployed; only your wallet can ever withdraw from it.
import { initLedgerIx, ledgerAddress, shieldFromVaultIxs } from "@shade/shared/shadePool";
import { address, createNoopSigner } from "@solana/kit";
import { useVault } from "@/lib/client/hooks";
import { SHADE_POOL, ledgerPublicKey } from "@/lib/client/shadePool";
import { SPL, VAULT_PROGRAM_ID } from "@/lib/client/solana";
import { useApp } from "../Providers";
import { Button, ErrorNote, fmtUnits } from "../ui";
import { type Side, human, usePrivateBalance, useShadeAction } from "../swap/common";

export function MoveToPrivate({ hidden }: { hidden: boolean }) {
  const { accountId } = useApp();
  const { data: vault } = useVault();
  const { pool, ledger, key } = usePrivateBalance();
  const { step, busy, error } = useShadeAction();
  if (!SHADE_POOL || !VAULT_PROGRAM_ID || !accountId || !vault?.state || !pool?.state) return null;
  const cfg = SHADE_POOL;
  const vaultProgramId = VAULT_PROGRAM_ID;
  const s = pool.state;
  // Only assets the pool trades, by mint: the vault's USDC must be the pool's quote mint.
  const movable = (["SOL", "USDC"] as const).filter((a) => vault.base[a] > 0n && SPL[a].mint === (a === "SOL" ? cfg.baseMint : cfg.quoteMint));
  if (!movable.length) return null;
  const ready = !!pool.mxeKey && pool.compDefsReady && s.flowSeeded && !s.exitMode;
  const pending = !!ledger && ledger.pendingSince !== 0n;
  const owner = createNoopSigner(address(accountId));

  const move = (a: Side) => {
    const isBase = a === "SOL";
    const amount = vault.base[a];
    void step(
      `migrate-${a}`,
      async (offset) => {
        const ixs = await shieldFromVaultIxs({ cfg, vaultProgramId, owner, pool: pool.address, custody: isBase ? s.custodyBase : s.custodyQuote, offset, isBase, amount });
        if (ledger) return ixs;
        // First time: create the private balance under the key this tab derived.
        const l = await ledgerAddress(cfg.programId, pool.address, accountId);
        return [initLedgerIx({ programId: cfg.programId, owner: accountId, pool: pool.address, ledger: l, x25519: ledgerPublicKey(key!) }), ...ixs];
      },
      `Moved ${fmtUnits(human(amount, a))} ${a} to your private balance`,
      "Shielding from your vault…",
    );
  };

  return (
    <div className="space-y-2 rounded-sm border border-accent/40 bg-accent/5 px-3 py-3 text-sm" data-testid="move-to-private">
      <p className="font-semibold text-accent">Move to private</p>
      <p className="text-xs text-dim">
        Your agents now trade your private balance. Your old public vault still holds funds; move them across in one transaction per asset. The amount moved is public, as any shield is.
      </p>
      {!key && <p className="text-xs text-faint">Unlock your private balance below first.</p>}
      <div className="flex flex-wrap gap-2">
        {movable.map((a) => (
          <Button key={a} className="px-3 py-1.5 text-xs" loading={busy === `migrate-${a}`} disabled={!!busy || !key || !ready || pending} onClick={() => move(a)}>
            Move {hidden ? "•••" : fmtUnits(human(vault.base[a], a))} {a}
          </Button>
        ))}
      </div>
      {pending && <p className="text-xs text-faint">One request at a time: wait for the one in flight to land.</p>}
      <ErrorNote error={error} />
    </div>
  );
}
