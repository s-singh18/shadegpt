"use client";
// The LP authority turns perps on for the pool (init_perps). Shown only to that wallet, and only while the
// pool has no perps. The checks are in lib/perps/setup.ts.
import { DEVNET_PERP_PARAMS } from "@shade/shared/perps";
import { initPerpsIx } from "@shade/shared/shadePerps";
import { useState } from "react";
import { SHADE_POOL, type PoolSnapshot, readPool } from "@/lib/client/shadePool";
import { DEFAULT_SETUP, type SetupForm, readSetup, setupBlock, setupWarnings } from "@/lib/perps/setup";
import { useApp } from "../Providers";
import { useShadeAction } from "../swap/common";
import { Button, ErrorNote } from "../ui";

/** Rent for the perps book (1,029 bytes), at devnet's rate. */
const BOOK_RENT_SOL = 0.003;
const input = "w-full rounded-sm border border-line-bright bg-panel-2 px-2 py-1.5 font-mono text-xs";
const pct = (bps: bigint) => `${Number(bps) / 100}%`;

export function PerpsSetup({ pool }: { pool: PoolSnapshot }) {
  const { accountId } = useApp();
  const { send, busy, error } = useShadeAction();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<SetupForm>(DEFAULT_SETUP);
  const [sure, setSure] = useState(false);
  if (!pool.state || !SHADE_POOL) return null;
  const cfg = SHADE_POOL;
  const s = pool.state;
  const at = { state: s, reserves: pool.reserves, perpDefsReady: pool.perpDefsReady };
  const block = setupBlock(at);
  const read = readSetup(form, s);
  const p = DEVNET_PERP_PARAMS;
  const edit = (patch: Partial<SetupForm>) => {
    setForm({ ...form, ...patch });
    setSure(false);
  };

  const turnOn = () =>
    void send(
      "perps",
      async () => {
        // An order may have landed since the last poll, and this can't be undone: check again first.
        const fresh = await readPool();
        if (!fresh.state) throw new Error("Couldn't read the pool. Try again.");
        if (fresh.perps) throw new Error("Perps are already on.");
        const blocked = setupBlock({ state: fresh.state, reserves: fresh.reserves, perpDefsReady: fresh.perpDefsReady });
        if (blocked) throw new Error(blocked);
        const r = readSetup(form, fresh.state);
        if ("error" in r) throw new Error(r.error);
        return [await initPerpsIx({ ...r.setup, programId: cfg.programId, lpAuthority: accountId!, pool: fresh.address, reserveBase: fresh.state.reserveBase, reserveQuote: fresh.state.reserveQuote })];
      },
      "Perps are on",
    );

  return (
    <div className="space-y-3 border-t border-dashed border-line pt-3" data-testid="perps-setup">
      <p className="text-xs text-faint">Perps are off. Turning them on makes this pool the other side of every SOL, BTC and ETH trade. It can be paused later, but not turned off.</p>
      {block && <p className="text-xs text-warn">{block}</p>}
      {!open ? (
        <Button variant="ghost" onClick={() => setOpen(true)}>
          Set up perps
        </Button>
      ) : (
        <>
          <label className="block space-y-1 text-xs text-dim">
            <span>Liquidation keeper&apos;s address</span>
            <input className={input} value={form.keeper} onChange={(e) => edit({ keeper: e.target.value })} spellCheck={false} autoComplete="off" />
          </label>
          <label className="block space-y-1 text-xs text-dim">
            <span>Keeper&apos;s x25519 key</span>
            <input className={input} value={form.keeperX25519} onChange={(e) => edit({ keeperX25519: e.target.value })} spellCheck={false} autoComplete="off" />
          </label>
          <p className="text-xs text-faint">
            Both are public keys. The agent prints them when it starts with PERP_KEEPER=1. The keeper can read every position, must stay running and needs a little SOL: without it, positions are only
            liquidated if someone else does it.
          </p>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <label className="space-y-1 text-xs text-dim">
              <span>Smallest position ($)</span>
              <input className={input} inputMode="decimal" value={form.minValue} onChange={(e) => edit({ minValue: e.target.value })} />
            </label>
            {p.markets.map((m, i) => (
              <label key={m.symbol} className="space-y-1 text-xs text-dim">
                <span>{m.symbol} limit a side ($)</span>
                <input className={input} inputMode="decimal" value={form.caps[i]} onChange={(e) => edit({ caps: form.caps.map((c, k) => (k === i ? e.target.value : c)) })} />
              </label>
            ))}
          </div>
          <dl className="grid grid-cols-2 gap-y-1 font-mono text-xs text-dim">
            <dt>Highest leverage</dt>
            <dd className="text-right">{p.markets.map((m) => `${m.symbol} ${Number(m.maxLeverageX100) / 100}x`).join(" · ")}</dd>
            <dt>Maintenance margin</dt>
            <dd className="text-right">{p.markets.map((m) => `${m.symbol} ${pct(m.maintMarginBps)}`).join(" · ")}</dd>
            <dt>Fee to open and to close</dt>
            <dd className="text-right">{pct(p.openCloseFeeBps)}</dd>
            <dt>Liquidation fee</dt>
            <dd className="text-right">{pct(p.liqFeeBps)}</dd>
            <dt>Borrow per hour at full use</dt>
            <dd className="text-right">{pct(p.borrowBaseBpsPerHour + p.borrowSlopeBpsPerHour)}</dd>
            <dt>Most of the pool trades may use</dt>
            <dd className="text-right">{pct(p.maxUtilizationBps)}</dd>
          </dl>
          {"error" in read ? (
            <p className="text-xs text-warn">{read.error}</p>
          ) : (
            setupWarnings(at, read.setup.params).map((w) => (
              <p key={w} className="text-xs text-warn">
                {w}
              </p>
            ))
          )}
          <label className="flex items-start gap-2 text-xs text-dim">
            <input type="checkbox" className="mt-0.5" checked={sure} onChange={(e) => setSure(e.target.checked)} />
            <span>I understand that this can&apos;t be undone, and that the pool pays traders&apos; profits.</span>
          </label>
          <div className="flex gap-2">
            <Button className="flex-1" loading={busy === "perps"} disabled={!!busy || !!block || "error" in read || !sure} onClick={turnOn}>
              Turn on perps
            </Button>
            <Button variant="ghost" disabled={!!busy} onClick={() => setOpen(false)}>
              Cancel
            </Button>
          </div>
          <p className="text-xs text-faint">About {BOOK_RENT_SOL} SOL of rent, which stays locked. Settings other than the price feeds and the profit cap can change later, after a day&apos;s notice.</p>
          <ErrorNote error={error} />
        </>
      )}
    </div>
  );
}
