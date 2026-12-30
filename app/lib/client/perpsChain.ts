"use client";
// The Perps page on a real pool: reads the public perps book, opens your positions in this tab with your
// ledger key, and sends sealed orders. Nothing about a position goes to our server or into storage; the
// history is kept in memory, so it lasts as long as the tab.
import { type PerpOrder, type PositionOpening, encryptPerpOrder, initPerpLedgerIx, perpComputeLimitIx, perpIx, readPositionOpening, unpricedMarkets } from "@shade/shared/shadePerps";
import { fillPrice, ledgerAddress, ledgerCipher } from "@shade/shared/shadePool";
import { address } from "@solana/kit";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { useApp } from "@/components/Providers";
import { usePrivateBalance } from "@/components/swap/common";
import { useNow } from "@/components/ui";
import { lastChange, likelyRefusal, market, openFeeOf, orderBlock, pricedAt } from "../perps/chain";
import { type HistoryRow, type OrderInput, type PerpsView, REFUSAL_TEXT, previewOn, refusalText } from "../perps/view";
import { useAction } from "./action";
import { pollKeys, usePerpSlots, usePolling } from "./hooks";
import { useTickers } from "./perpsStore";
import { reloadPoll } from "./poll";
import { postFreshPrice } from "./pyth";
import { type PerpSlot, type PoolSnapshot, SHADE_POOL, ledgerIdle, openLedger, postsPrice, priceRefreshIxs, readLedger, readPerpSlots, readPool, runStep } from "./shadePool";
import { rpc } from "./solana";

// ---- this tab's history ---------------------------------------------------------------------------

const NONE: HistoryRow[] = [];
const histories = new Map<string, HistoryRow[]>();
const listeners = new Set<() => void>();
let nextRow = 1;
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};
function log(owner: string, row: Omit<HistoryRow, "id" | "at">) {
  histories.set(owner, [{ ...row, id: nextRow++, at: Date.now() }, ...(histories.get(owner) ?? [])].slice(0, 50));
  listeners.forEach((l) => l());
}

/** The positions last seen per slot, to tell what a liquidation closed. By `owner:slot`. */
const seen = new Map<string, PositionOpening["position"]>();

// ---- liquidations ---------------------------------------------------------------------------------

const changeId = (s: PerpSlot) => `${s.address}:${s.state!.commitment.join()}`;

/** Whether a liquidation is what emptied this slot. Its commitment is new after every change, so each is asked once. */
const emptiedBy = new Map<string, boolean>();
async function wasLiquidated(s: PerpSlot): Promise<boolean> {
  const id = changeId(s);
  const known = emptiedBy.get(id);
  if (known !== undefined) return known;
  const sigs = await rpc.getSignaturesForAddress(address(s.address), { limit: 10, commitment: "confirmed" }).send();
  for (const { signature, err } of sigs) {
    if (err) continue;
    // Arcium's callbacks are larger than a v0 transaction may be, so they come as version 1.
    const tx = await rpc.getTransaction(signature, { commitment: "confirmed", encoding: "base64", maxSupportedTransactionVersion: 1 as 0 }).send();
    if (!tx) throw new Error("the transaction isn't readable yet");
    const change = lastChange(tx.meta?.logMessages ?? []);
    if (!change) continue;
    emptiedBy.set(id, change === "liquidated");
    return change === "liquidated";
  }
  return false;
}

/** The pool at the newest SOL price posted, which the order copies in. BTC's and ETH's are already in the book. */
function newest(pool: PoolSnapshot) {
  const p = fillPrice(pool.state!, pool.pyth);
  return { ...pool.state!, price: p.price, confBps: p.confBps, pricePublishTime: p.publishTime };
}

// ---- the view -------------------------------------------------------------------------------------

export interface ChainPerps {
  view: PerpsView;
  /** Slots whose position was liquidated, and that haven't been used since. */
  liquidated: number;
  /** Your last order in some slot was refused. */
  refused: boolean;
  /** A position account this key can't open. */
  unreadable: boolean;
}

/** null until the pool is read, or when it has no perps. */
export function useChainPerps(): ChainPerps | null {
  const { accountId, requireWallet } = useApp();
  const { pool, ledger, key, balance } = usePrivateBalance();
  const { run, busy } = useAction();
  const book = pool?.perps ?? null;
  const slots = usePerpSlots(!!book).data;
  const mxe = pool?.mxeKey ?? null;
  const now = BigInt(Math.floor(useNow(1000) / 1000));
  const tickers = useTickers().data;
  const history = useSyncExternalStore(subscribe, () => (accountId ? (histories.get(accountId) ?? NONE) : NONE), () => NONE);

  // The rest of the app reads the pool every 6 s. Prices here should move faster.
  useEffect(() => {
    const t = setInterval(() => void reloadPoll(pollKeys.shadePool()), 2_500);
    return () => clearInterval(t);
  }, []);

  // Both keys are new arrays at every read, and building a cipher is slow: go by value.
  const keyId = key && mxe ? `${key.join()}|${mxe.join()}` : null;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const cipher = useMemo(() => (key && mxe ? ledgerCipher(key, mxe) : null), [keyId]);
  const opened = useMemo(() => (slots && cipher ? slots.map((s) => ({ ...s, opening: s.state ? readPositionOpening(s.state, cipher) : null })) : []), [slots, cipher]);

  const emptied = opened.filter((s) => s.opening?.position.size === 0n && s.state!.lastCheckSlot > 0n);
  const emptiedKey = emptied.length ? `perps-emptied:${emptied.map(changeId).join("|")}` : null;
  const check = useMemo(() => {
    if (!emptiedKey) return null;
    return async () => {
      const hit = await Promise.all(emptied.map(wasLiquidated));
      return emptied.filter((_, i) => hit[i]).map(changeId);
    };
    // `emptiedKey` says all of `emptied` that matters here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [emptiedKey]);
  const verdicts = usePolling(emptiedKey, check, 15_000).data;
  const liquidatedSlots = emptied.filter((s) => verdicts?.includes(changeId(s)));

  useEffect(() => {
    if (!accountId) return;
    for (const s of liquidatedSlots) {
      const was = seen.get(`${accountId}:${s.slot}`);
      if (!was) continue;
      seen.delete(`${accountId}:${s.slot}`);
      log(accountId, { kind: "liquidated", market: was.market, isLong: was.isLong, size: was.size, price: null, net: null, payout: null, amount: null });
    }
    for (const s of opened) if (s.opening && s.opening.position.size > 0n) seen.set(`${accountId}:${s.slot}`, s.opening.position);
  });

  if (!pool?.state || !book) return null;
  const posts = postsPrice(pool);
  const posted = newest(pool);
  // Prices are posted with each order, so between orders the pool's own can be hours old. Show the market's.
  const old = posts && unpricedMarkets(book, posted, now).length > 0;
  const shown = old && tickers ? pricedAt(book, posted, tickers.map((t) => BigInt(Math.round(t.price * 1e6))), now) : { book, pool: posted };
  const m = market(shown.book, shown.pool, pool.reserves, now);

  /** Send one order and wait for its result. Resolves with what went wrong, or null. */
  const order = async (name: string, slot: number, make: (fresh: { m: typeof m; usdc: bigint }) => { order: PerpOrder; input: OrderInput | null }, done: string): Promise<string | null> => {
    if (!SHADE_POOL || !key || !accountId) return "Unlock your private balance first.";
    const cfg = SHADE_POOL;
    const reload = [pollKeys.shadePool(), pollKeys.ledger(accountId), pollKeys.perpSlots(accountId), pollKeys.walletHoldings(accountId)];
    const r = await run(
      name,
      async () => {
        const wallet = await requireWallet();
        const read = async () => {
          const [p, l, all] = await Promise.all([readPool(), readLedger(accountId), readPerpSlots(accountId)]);
          const bal = l && p.mxeKey ? openLedger(l, key, p.mxeKey) : null;
          if (!p.state || !p.perps || !p.mxeKey || !l || !bal?.verified) throw new Error("Couldn't read your private balance. Try again.");
          const at = BigInt(Math.floor(Date.now() / 1000));
          const c = ledgerCipher(key, p.mxeKey);
          return { pool: p, state: newest(p), book: p.perps, mxe: p.mxeKey, ledger: l, bal, at, m: market(p.perps, newest(p), p.reserves, at), slots: all.map((s) => ({ ...s, opening: s.state ? readPositionOpening(s.state, c) : null })) };
        };
        // Post, then read again rather than trust the screen: the size is fixed from this price.
        if (posts) await postFreshPrice("perps");
        const before = await read();
        const blocked = orderBlock(before.book, before.state, before.ledger, before.at);
        if (blocked) throw new Error(blocked);
        const { order: o, input } = make({ m: before.m, usdc: before.bal.quote });
        const ledgerAddr = await ledgerAddress(cfg.programId, before.pool.address, accountId);
        const was = before.slots[slot]!;
        await runStep(
          wallet,
          async (offset) => [
            perpComputeLimitIx(),
            ...(await priceRefreshIxs(before.pool, "perps")),
            ...(was.state ? [] : [await initPerpLedgerIx({ programId: cfg.programId, owner: accountId, pool: before.pool.address, ledger: ledgerAddr, slot })]),
            await perpIx({ cfg, owner: accountId, pool: before.pool.address, ledger: ledgerAddr, slot, reserveBase: before.state.reserveBase, reserveQuote: before.state.reserveQuote, offset, order: encryptPerpOrder(key, before.mxe, o) }),
          ],
          ledgerIdle(accountId),
          // Signing can outlast the price. The server skips this when what it posted is still fresh.
          posts ? { beforeSend: () => postFreshPrice("perps"), maxClaims: 1 } : { maxClaims: 3 },
        );
        const after = await read();
        const now = after.slots[slot]!.opening;
        const old = was.opening?.position ?? null;
        if (!now) throw new Error("The order landed, but its result can't be read with this key.");
        if (!now.ok) {
          await Promise.all(reload.map((k) => reloadPoll(k).catch(() => {})));
          const unsettled = after.slots.flatMap((s) => (s.opening && s.opening.position.size > 0n && s.state!.epoch > after.state.epoch ? [s.opening.position] : []));
          throw new Error(`The pool refused this order and nothing changed. ${likelyRefusal(o, input, before.m, before.bal.quote, old, unsettled)}`);
        }
        const p = o.kind === "open" ? now.position : old!;
        const row = { market: p.market, isLong: p.isLong, size: p.size };
        if (o.kind === "open") log(accountId, { ...row, kind: "opened", price: p.entryPrice, net: null, payout: null, amount: p.collateral });
        else if (o.kind === "add") log(accountId, { ...row, kind: "added", price: null, net: null, payout: null, amount: o.collateral });
        else {
          seen.delete(`${accountId}:${slot}`);
          // One request at a time, so the balance's change is what the close paid.
          const payout = { quote: after.bal.quote - before.bal.quote, base: after.bal.base - before.bal.base };
          const worth = payout.quote + (payout.base * after.state.price) / after.state.baseScale;
          log(accountId, { ...row, kind: "closed", price: null, net: worth - p.collateral - openFeeOf(p, after.m.params), payout, amount: null });
        }
      },
      { success: done, pending: "Sealing your order for the Arcium cluster…", reload, errorToast: false },
    );
    if (!r) return "Another action is still running.";
    return r.ok || r.cancelled ? null : r.error;
  };

  const positions = opened.flatMap((s) => (s.opening && s.opening.position.size > 0n ? [{ id: s.slot, pos: s.opening.position, openFee: openFeeOf(s.opening.position, m.params), checking: s.state!.liquidatingSince !== 0n }] : []));
  const freeSlot = opened.find((s) => !s.state || s.opening?.position.size === 0n || !s.state.used);
  const view: PerpsView = {
    live: true,
    ...m,
    usdc: balance ? balance.USDC : null,
    positions,
    history,
    paused: book.paused,
    indicative: old && !!tickers,
    full: opened.length > 0 && !freeSlot,
    blocked: !pool.compDefsReady || !mxe ? "The pool's perps circuits or key aren't ready yet." : key && !slots ? "Reading your positions…" : old && !tickers ? "Reading live prices…" : orderBlock(book, posted, ledger, now, posts),
    busy,
    open: (input) =>
      freeSlot
        ? order(
            "open",
            freeSlot.slot,
            ({ m: f, usdc }) => {
              const p = previewOn({ ...f, usdc }, input);
              if (p.refusal) throw new Error(refusalText(p.refusal, f.params, input.market, book.paused));
              return { order: { kind: "open", market: input.market, isLong: input.isLong, size: p.size, collateral: input.collateral }, input };
            },
            "Position opened",
          )
        : Promise.resolve(REFUSAL_TEXT.slots),
    add: (id, collateral) => order(`add:${id}`, id, ({ usdc }) => {
      if (collateral > usdc) throw new Error(REFUSAL_TEXT.balance);
      return { order: { kind: "add", collateral }, input: null };
    }, "Collateral added"),
    close: (id) => order(`close:${id}`, id, () => ({ order: { kind: "close" }, input: null }), "Position closed"),
  };
  return { view, liquidated: liquidatedSlots.length, refused: opened.some((s) => s.opening && !s.opening.ok), unreadable: opened.some((s) => s.state?.used && !s.opening) };
}
