"use client";
// /pool/create: anyone opens a private curve pool by depositing both sides. The ratio of the two
// amounts sets the opening price; MIN_LOCKED_SHARES of the shares stay locked forever and the rest
// are the creator's, which can't leave before the lock the creator picks (exit mode included).
// One wallet transaction creates the pool, a second starts its first epoch (the encrypted zero).
// Optionally the creator concentrates the liquidity in a price range (amm.ts, "price range").
import { AMM_FEE_TIERS_BPS, type AmmParams, DEVNET_AMM_PARAMS, MIN_LOCKED_SHARES, checkAmmParams, curveSpotPrice, initShares, pricingReserves } from "@shade/shared/amm";
import { WSOL_MINT } from "@shade/shared";
import { ammPoolAddress, createAmmPoolFromWalletIxs, settleEpochIx } from "@shade/shared/shadePool";
import { address, createNoopSigner } from "@solana/kit";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { type PoolIndex, curvePoolHref, mintDecimals, nextPoolIndex, readHubFor, readCreateRent, readCurvePool, readWalletMints } from "@/lib/client/ammPools";
import { type CreateRent, MARKET_GAP_WARN_PCT, createRentLamports, createShortfall, openingPriceGap, parseUnits } from "@/lib/client/curveTrade";
import { useShadePool } from "@/lib/client/hooks";
import { SHADE_POOL, settleTaken } from "@/lib/client/shadePool";
import { SOLANA_CLUSTER, SPL } from "@/lib/client/solana";
import { useApp } from "../Providers";
import { PreviewNote } from "../game";
import { Button, Card, ErrorNote, Pill, cx, fmtUnits, useNow } from "../ui";
import { useShadeAction } from "../swap/common";
import { mintLabel } from "./CurvePoolDetail";

const input = "w-full rounded-sm border border-line-bright bg-panel-2 px-2 py-1.5 font-mono text-sm";
const LOCKS = [
  { label: "1 day", secs: 86_400n },
  { label: "7 days", secs: 7n * 86_400n },
  { label: "30 days", secs: 30n * 86_400n },
];

/** A gap in %, to one decimal ("49.2"). */
const pct = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 1 });

const isAddress = (s: string) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s.trim());

export function CreatePoolForm() {
  const { accountId } = useApp();
  const router = useRouter();
  const { send, step, busy, error, setError } = useShadeAction();
  const usdc = SPL.USDC.mint;
  const [preset, setPreset] = useState<"sol-usdc" | "custom">("sol-usdc");
  const [customBase, setCustomBase] = useState("");
  const [customQuote, setCustomQuote] = useState(usdc ?? "");
  const [fee, setFee] = useState<bigint>(DEVNET_AMM_PARAMS.feeBps);
  const [lock, setLock] = useState<bigint>(LOCKS[0]!.secs);
  const [baseText, setBaseText] = useState("");
  const [quoteText, setQuoteText] = useState("");
  const [ranged, setRanged] = useState(false);
  const [minText, setMinText] = useState("");
  const [maxText, setMaxText] = useState("");
  // What the chain says about the chosen mints and fee, keyed by them so a stale answer reads as none.
  const [chain, setChain] = useState<{ key: string; base: number | null; quote: number | null; slot: PoolIndex; held: { base: bigint; quote: bigint; sol: bigint } | null; rent: CreateRent | null } | null>(null);
  const [created, setCreated] = useState<string | null>(null);

  const baseMint = preset === "sol-usdc" ? WSOL_MINT : customBase.trim();
  const quoteMint = preset === "sol-usdc" ? (usdc ?? "") : customQuote.trim();
  const mintsOk = isAddress(baseMint) && isAddress(quoteMint) && baseMint !== quoteMint;

  const key = `${baseMint}/${quoteMint}/${fee}/${accountId ?? ""}`;
  // Decimals and the pair's slot follow the chosen mints and fee.
  useEffect(() => {
    if (!mintsOk || !SHADE_POOL) return;
    let live = true;
    // What the wallet holds of each side (native SOL for wrapped SOL, which the create wraps) and its SOL for rent and fees.
    const held = accountId
      ? readWalletMints(accountId, [baseMint, quoteMint, WSOL_MINT]).then(([base = 0n, quote = 0n, sol = 0n]) => ({ base, quote, sol }))
      : Promise.resolve(null);
    // Rent is read once per tab; without it the SOL check waits rather than guesses.
    const rent = readCreateRent().catch(() => null);
    void Promise.all([mintDecimals(baseMint), mintDecimals(quoteMint), nextPoolIndex(baseMint, quoteMint, fee), held, rent])
      .then(([base, quote, slot, held, rent]) => live && setChain({ key, base, quote, slot, held, rent }))
      .catch(() => live && setChain({ key, base: null, quote: null, slot: { ok: false, reason: "Couldn't read the chain. Try again in a moment." }, held: null, rent: null }));
    return () => {
      live = false;
    };
  }, [baseMint, quoteMint, fee, mintsOk, key, accountId]);
  const fresh = mintsOk && chain?.key === key ? chain : null;
  const slot = fresh?.slot ?? null;
  const decimals = { base: fresh ? fresh.base : null, quote: fresh ? fresh.quote : null };
  // Pyth SOL/USD, from the oracle pool's reading, to warn when a SOL/USDC opening price is far off.
  const pyth = useShadePool().data?.pyth ?? null;
  const now = useNow(30_000);

  if (!SHADE_POOL) return <PreviewNote>Private pools aren&apos;t deployed on {SOLANA_CLUSTER}. They run on devnet today.</PreviewNote>;
  const cfg = SHADE_POOL;

  const baseAmount = decimals.base === null ? null : parseUnits(baseText, decimals.base);
  const quoteAmount = decimals.quote === null ? null : parseUnits(quoteText, decimals.quote);
  // The range is typed as prices (quote per whole base token) and kept in quote base units.
  const priceMin = ranged && decimals.quote !== null ? parseUnits(minText, decimals.quote) : 0n;
  const priceMax = ranged && decimals.quote !== null ? parseUnits(maxText, decimals.quote) : 0n;
  const params: AmmParams = { ...DEVNET_AMM_PARAMS, feeBps: fee, creatorLockSecs: lock, priceMin: priceMin ?? 0n, priceMax: priceMax ?? 0n };
  const baseScale = decimals.base !== null ? 10n ** BigInt(decimals.base) : null;
  const rangeTyped = !ranged || (priceMin !== null && priceMax !== null);
  const pricing = baseAmount && quoteAmount && baseScale && rangeTyped && !checkAmmParams(params) ? pricingReserves(baseAmount, quoteAmount, params.priceMin, params.priceMax, baseScale) : null;
  const shares = baseAmount && quoteAmount && pricing ? initShares(baseAmount, quoteAmount, pricing) : null;
  const price = baseAmount && quoteAmount && baseScale && pricing ? curveSpotPrice(baseAmount, quoteAmount, params.priceMin, params.priceMax, baseScale) : null;
  const priceHuman = price !== null && decimals.quote !== null ? Number(price) / 10 ** decimals.quote : null;
  const [baseLabel, quoteLabel] = [mintLabel(baseMint), mintLabel(quoteMint)];
  const gap = priceHuman !== null && usdc
    ? openingPriceGap({
        baseMint,
        quoteMint,
        price: priceHuman,
        solUsd: pyth ? { price: Number(pyth.price) / 1e6, publishTime: pyth.publishTime } : null,
        now: now / 1000,
        wsolMint: WSOL_MINT,
        usdcMint: usdc,
      })
    : null;
  const farOff = gap && Math.abs(gap.gapPct) >= MARKET_GAP_WARN_PCT ? gap : null;
  // Refused before the wallet opens: each side from the wallet, and native SOL for the deposit (if a side is SOL), rent and fees.
  const held = fresh?.held ?? null;
  // A replacement reuses the pair and fee's slot account; a first pool (or one not yet allowed) opens it.
  const rent = fresh?.rent ? createRentLamports(fresh.rent, !(slot?.ok && slot.index > 0n)) : null;
  const lack = held && rent !== null && baseAmount && quoteAmount ? createShortfall({ baseMint, quoteMint, baseAmount, quoteAmount, held, wsolMint: WSOL_MINT, rent }) : null;
  const short = !lack
    ? null
    : lack.token === "sol"
      ? `Not enough SOL: this needs about ${fmtUnits(Number(lack.needed) / 1e9)} SOL with rent and fees.`
      : `Not enough ${lack.token === "base" ? baseLabel : quoteLabel} in your wallet.`;
  const problem = !mintsOk
    ? "Enter two different mint addresses."
    : !fresh
      ? "Reading the chain…"
      : decimals.base === null || decimals.quote === null
        ? "One of those addresses isn't a token mint on this cluster."
      : slot && !slot.ok
        ? slot.reason
        : !rangeTyped
          ? "Enter the range's low and high price."
          : (checkAmmParams(params) ??
          (!baseAmount || !quoteAmount ? "Enter both amounts." : !pricing ? "Those amounts are too large for this range." : !shares ? `The quote amount must be over ${MIN_LOCKED_SHARES / 2n} base units.` : price === 0n ? "That price rounds to zero: add more of the quote token." : short));

  const create = async () => {
    if (!accountId || !slot?.ok || !baseAmount || !quoteAmount) return;
    setError(null);
    const index = slot.index;
    const pool = await ammPoolAddress(cfg.programId, baseMint, quoteMint, fee, index);
    const ok = await send(
      "create",
      async () =>
        (
          await createAmmPoolFromWalletIxs({
            programId: cfg.programId,
            creator: createNoopSigner(address(accountId)),
            baseMint,
            quoteMint,
            params,
            index,
            prevPool: slot.prevPool,
            baseAmount,
            quoteAmount,
            hub: await readHubFor([baseMint, quoteMint]),
          })
        ).ixs,
      "Pool created",
    );
    if (!ok) return;
    setCreated(pool);
    // The first epoch: the encrypted zero the pool's flow starts from. Anyone can send it; the keeper would too.
    const started = await step(
      "settle",
      async (offset) => [await settleEpochIx({ cfg, payer: accountId, pool, offset })],
      "Pool open for orders",
      "Starting the pool's first epoch…",
      async () => {
        const p = await readCurvePool(pool);
        return !!p && p.state.flowSeeded && p.state.settleSince === 0n;
      },
      { taken: settleTaken({ epoch: 0n, flowSeeded: false, closing: false }, async () => (await readCurvePool(pool))?.state) },
    );
    if (started) router.push(curvePoolHref(pool));
  };

  return (
    <>
      <PreviewNote>
        {SOLANA_CLUSTER} only: devnet tokens have no value. Curve pools are new and have had no external audit. Each epoch&apos;s net flow is public; who traded and how much stays
        encrypted.
      </PreviewNote>
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <Card title="New pool" flat className="rounded-md border border-line-bright/70 bg-panel/85 p-5">
          <fieldset className="mb-4">
            <legend className="mb-2 text-xs text-faint">Pair</legend>
            <div className="flex gap-2">
              {(["sol-usdc", "custom"] as const).map((p) => (
                <button
                  key={p}
                  type="button"
                  aria-pressed={preset === p}
                  onClick={() => setPreset(p)}
                  className={cx("rounded-sm border px-3 py-1.5 font-mono text-sm", preset === p ? "border-accent text-accent" : "border-line-bright text-dim")}
                >
                  {p === "sol-usdc" ? "SOL / USDC" : "Any SPL mints"}
                </button>
              ))}
            </div>
            {preset === "custom" && (
              <div className="mt-3 grid gap-2 sm:grid-cols-2">
                <label className="text-xs text-faint">
                  Base mint
                  <input className={input} value={customBase} onChange={(e) => setCustomBase(e.target.value)} placeholder="the token being priced" spellCheck={false} />
                </label>
                <label className="text-xs text-faint">
                  Quote mint
                  <input className={input} value={customQuote} onChange={(e) => setCustomQuote(e.target.value)} placeholder="what it is priced in" spellCheck={false} />
                </label>
              </div>
            )}
          </fieldset>

          <fieldset className="mb-4">
            <legend className="mb-2 text-xs text-faint">Fee</legend>
            <div className="flex gap-2">
              {AMM_FEE_TIERS_BPS.map((f) => (
                <button
                  key={String(f)}
                  type="button"
                  aria-pressed={fee === f}
                  onClick={() => setFee(f)}
                  className={cx("rounded-sm border px-3 py-1.5 font-mono text-sm", fee === f ? "border-accent text-accent" : "border-line-bright text-dim")}
                >
                  {Number(f) / 100}%
                </button>
              ))}
            </div>
          </fieldset>

          <div className="mb-4 grid gap-2 sm:grid-cols-2">
            <label className="text-xs text-faint">
              {preset === "sol-usdc" ? "SOL" : "Base"} to deposit
              <input className={input} inputMode="decimal" value={baseText} onChange={(e) => setBaseText(e.target.value)} placeholder="0.0" />
            </label>
            <label className="text-xs text-faint">
              {preset === "sol-usdc" ? "USDC" : "Quote"} to deposit
              <input className={input} inputMode="decimal" value={quoteText} onChange={(e) => setQuoteText(e.target.value)} placeholder="0.0" />
            </label>
          </div>

          <fieldset className="mb-4">
            <legend className="mb-2 text-xs text-faint">Price range</legend>
            <div className="flex gap-2">
              {([false, true] as const).map((r) => (
                <button
                  key={String(r)}
                  type="button"
                  aria-pressed={ranged === r}
                  onClick={() => setRanged(r)}
                  className={cx("rounded-sm border px-3 py-1.5 font-mono text-sm", ranged === r ? "border-accent text-accent" : "border-line-bright text-dim")}
                >
                  {r ? "Custom range" : "Full range"}
                </button>
              ))}
            </div>
            {ranged && (
              <div className="mt-3 grid gap-2 sm:grid-cols-2">
                <label className="text-xs text-faint">
                  Low price ({preset === "sol-usdc" ? "USDC per SOL" : "quote per base"})
                  <input className={input} inputMode="decimal" value={minText} onChange={(e) => setMinText(e.target.value)} placeholder="0.0" />
                </label>
                <label className="text-xs text-faint">
                  High price
                  <input className={input} inputMode="decimal" value={maxText} onChange={(e) => setMaxText(e.target.value)} placeholder="0.0" />
                </label>
              </div>
            )}
          </fieldset>

          <fieldset className="mb-5">
            <legend className="mb-2 text-xs text-faint">Your liquidity is locked for</legend>
            <div className="flex gap-2">
              {LOCKS.map((l) => (
                <button
                  key={l.label}
                  type="button"
                  aria-pressed={lock === l.secs}
                  onClick={() => setLock(l.secs)}
                  className={cx("rounded-sm border px-3 py-1.5 font-mono text-sm", lock === l.secs ? "border-accent text-accent" : "border-line-bright text-dim")}
                >
                  {l.label}
                </button>
              ))}
            </div>
          </fieldset>

          <Button className="w-full" loading={busy === "create" || busy === "settle"} disabled={!accountId || !!problem || !!busy} onClick={() => void create()}>
            {!accountId ? "Connect a wallet to create" : busy === "settle" ? "Starting the first epoch…" : "Create pool"}
          </Button>
          {accountId && problem && <p className="mt-2 text-xs text-warn">{problem}</p>}
          {farOff && priceHuman !== null && (
            <p className="mt-2 text-xs text-warn" data-testid="create-market-gap">
              This opening price is {pct(Math.abs(farOff.gapPct))}% {farOff.gapPct < 0 ? "below" : "above"} the market ({fmtUnits(priceHuman)} vs{" "}
              {fmtUnits(farOff.market)} {quoteLabel} per {baseLabel}, Pyth). Traders will {farOff.gapPct < 0 ? "buy" : "sell"} {baseLabel}{" "}
              {farOff.gapPct < 0 ? "from" : "to"} the pool until its price meets the market, and the difference comes out of your deposit.
            </p>
          )}
          <ErrorNote error={error} />
          {created && !busy && (
            <p className="mt-3 text-xs text-dim">
              Pool created.{" "}
              <Link className="text-accent underline" href={curvePoolHref(created)}>
                Open it
              </Link>
              {error ? " and start its first epoch there." : "."}
            </p>
          )}
        </Card>

        <Card title="What you get" flat className="rounded-md border border-line-bright/70 bg-panel/85 p-5">
          <dl className="grid grid-cols-2 gap-y-1.5 font-mono text-xs text-dim">
            <dt>Opening price</dt>
            <dd className="text-right">{priceHuman !== null ? `${fmtUnits(priceHuman)} ${quoteLabel} per ${baseLabel}` : "—"}</dd>
            <dt>Market</dt>
            <dd className="text-right">{gap ? `${fmtUnits(gap.market)} (${gap.gapPct >= 0 ? "+" : ""}${pct(gap.gapPct)}%)` : "—"}</dd>
            <dt>Shares minted</dt>
            <dd className="text-right">{shares ? shares.totalShares.toString() : "—"}</dd>
            <dt>Locked forever</dt>
            <dd className="text-right">{MIN_LOCKED_SHARES.toString()}</dd>
            <dt>Yours</dt>
            <dd className="text-right">{shares ? shares.creatorShares.toString() : "—"}</dd>
            <dt>Range</dt>
            <dd className="text-right">
              {params.priceMin === 0n || decimals.quote === null
                ? "full"
                : `${fmtUnits(Number(params.priceMin) / 10 ** decimals.quote)} – ${fmtUnits(Number(params.priceMax) / 10 ** decimals.quote)}`}
            </dd>
            <dt>Flow cap</dt>
            <dd className="text-right">{Number(params.maxFlowBps) / 100}% / epoch</dd>
            <dt>Pool</dt>
            <dd className="text-right">{slot?.ok ? (slot.index === 0n ? <Pill tone="good">new</Pill> : <Pill tone="warn">replaces #{String(slot.index - 1n)}</Pill>) : "—"}</dd>
          </dl>
          <p className="mt-4 text-xs text-faint">
            The two amounts set the price{ranged ? ", within the range you pick" : ""}. Swaps then move it along x·y=k, once per epoch, by the epoch&apos;s net.
            {ranged
              ? " A range puts all the liquidity between its two prices: fills are deeper there, and the pool stops selling one side when the price reaches a bound."
              : ""} Each side can take at most {Number(params.maxFlowBps) / 100}% of
            the reserve per epoch. One pool runs per pair and fee; a new one can take over only when the last is in exit mode or empty.
          </p>
          <p className="mt-2 text-xs text-faint">
            Creating costs {rent !== null ? `about ${fmtUnits(Number(rent) / 1e9)} SOL` : "a little SOL"} of rent for the pool&apos;s accounts, plus a small Arcium fee to start its first epoch.
          </p>
        </Card>
      </div>
    </>
  );
}

