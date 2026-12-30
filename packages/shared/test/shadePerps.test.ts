import { describe, expect, it } from "vitest";
import { getAddressEncoder, address, appendTransactionMessageInstructions, compileTransaction, createTransactionMessage, getTransactionEncoder, pipe, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash } from "@solana/kit";
import { serializeLE } from "../src/arcium/cryptography";
import { DEVNET_PERP_PARAMS, type Position, positionCommitment } from "../src/perps";
import { DEVNET_APP_POOL_PARAMS, DEVNET_SHADE_POOL_PROGRAM_ID, PERP_FEED_IDS, claimComputationRentIx, ledgerCipher, lpValue, quoteProvide, pythPushAccount, quoteSwap, x25519PublicKey } from "../src/shadePool";
import {
  PERP_LEDGER_POOL_OFFSET, type PerpBookState, decodePerpBook, decodePerpLedger, encryptPerpOrder, exitPerpIx, indexesAt, initPerpLedgerIx, initPerpsIx, liquidateIx, liquidationMids, perpHolds, perpComputeLimitIx, perpIx, readPositionOpening,
  applyPerpParamsIx, collectIx, exitPayoutIx, payoutOf, payoutSettled, refreshPerpPriceIx, setPerpParamsIx, setPerpsPausedIx, settlePerpEpochIx, unpackPosition, unpricedMarkets,
} from "../src/shadePerps";
import { exitPoolIx, initBalanceIx } from "../src/shadeHub";
import idl from "./fixtures/shade_pool.idl.json";

/**
 * Account bytes built from the program's IDL, every number different, with each field's value by path. So
 * the decoders are held to the program's layout, not to a copy of it.
 */
function build(account: string) {
  const values = new Map<string, bigint>();
  const bytes: number[] = [];
  let next = 1n;
  const num = (path: string, size: number) => {
    const v = next++;
    values.set(path, v);
    for (let i = 0; i < size; i++) bytes.push(Number((v >> BigInt(8 * i)) & 0xffn));
  };
  const SIZES: Record<string, number> = { u8: 1, u16: 2, u32: 4, u64: 8, i64: 8, u128: 16 };
  const emit = (t: unknown, path: string) => {
    if (t === "bool") {
      values.set(path, 1n);
      bytes.push(1);
    } else if (t === "pubkey") num(path, 32);
    else if (typeof t === "string") num(path, SIZES[t]!);
    else if ("array" in (t as object)) {
      const [inner, n] = (t as { array: [unknown, number] }).array;
      if (inner === "u8") num(path, n);
      else for (let i = 0; i < n; i++) emit(inner, `${path}[${i}]`);
    } else struct((t as { defined: { name: string } }).defined.name, `${path}.`);
  };
  const struct = (name: string, prefix: string) => {
    const def = (idl.types as { name: string; type: { fields: { name: string; type: unknown }[] } }[]).find((x) => x.name === name)!;
    for (const f of def.type.fields) emit(f.type, prefix + f.name);
  };
  bytes.push(...(idl.accounts as { name: string; discriminator: number[] }[]).find((a) => a.name === account)!.discriminator);
  struct(account, "");
  return { data: Uint8Array.from(bytes), at: (path: string) => values.get(path)! };
}
const le = (b: Uint8Array) => b.reduceRight((n, x) => (n << 8n) | BigInt(x), 0n);

describe("shade_pool perps accounts", () => {
  it("decodes a PerpBook laid out as the IDL says", () => {
    const { data, at } = build("PerpBook");
    const b = decodePerpBook(data);
    expect(le(b.keeperX25519)).toBe(at("keeper_x25519"));
    expect([b.seedingSince, b.maxPriceAgeSecs, b.liqCooldownSlots, b.startsAt, b.accruedAt]).toEqual(["seeding_since", "params.max_price_age_secs", "params.liq_cooldown_slots", "starts_at", "accrued_at"].map(at));
    expect([b.params.openCloseFeeBps, b.params.liqFeeBps, b.params.maxUtilizationBps, b.params.addBufferBps, b.params.borrowBaseBpsPerHour, b.params.borrowSlopeBpsPerHour, b.params.maxProfitX100, b.params.kConfBps]).toEqual(
      ["open_close_fee_bps", "liq_fee_bps", "max_utilization_bps", "add_buffer_bps", "borrow_base_bps_per_hour", "borrow_slope_bps_per_hour", "max_profit_x100", "k_conf_bps"].map((f) => at(`params.${f}`)),
    );
    b.params.markets.forEach((m, i) => {
      expect([m.maxConfBps, m.spreadBps, m.maxLeverageX100, m.maintMarginBps, m.maxSideValueQuote]).toEqual(["max_conf_bps", "spread_bps", "max_leverage_x100", "maint_margin_bps", "max_side_value"].map((f) => at(`params.markets[${i}].${f}`)));
      expect(b.feedIds[i]!.slice(0, 2)).toBe(at(`params.markets[${i}].feed_id`).toString(16).padStart(2, "0"));
      expect([b.prices[i]!.price, BigInt(b.prices[i]!.confBps), b.prices[i]!.publishTime]).toEqual(["price", "conf_bps", "publish_time"].map((f) => at(`prices[${i}].${f}`)));
      const o = b.revealed[i]!;
      expect([o.longSize, o.longEntryValue, o.longCollateral, o.shortSize, o.shortEntryValue, o.shortCollateral]).toEqual(["long_size", "long_value", "long_collateral", "short_size", "short_value", "short_collateral"].map((f) => at(`revealed[${i}].${f}`)));
    });
    expect([b.paused, b.next!.at, b.params.minValueQuote]).toEqual([true, at("next_params_at"), at("params.min_value")]);
    const n = b.next!;
    expect([n.params.openCloseFeeBps, n.maxPriceAgeSecs, n.liqCooldownSlots, n.params.minValueQuote, n.params.markets[2]!.maxSideValueQuote]).toEqual(
      ["open_close_fee_bps", "max_price_age_secs", "liq_cooldown_slots", "min_value", "markets[2].max_side_value"].map((f) => at(`next_params.${f}`)),
    );
    expect([b.indexes.quote, b.indexes.base, BigInt(b.utilQuoteBps), BigInt(b.utilBaseBps), b.openCapQuote, b.holdQuote, b.holdBase]).toEqual(["index_quote", "index_base", "util_quote_bps", "util_base_bps", "open_cap_quote", "hold_quote", "hold_base"].map(at));
  });

  it("decodes a PerpLedger laid out as the IDL says", () => {
    const { data, at } = build("PerpLedger");
    const l = decodePerpLedger(data);
    expect([l.keeperCopy.nonce, le(l.keeperCopy.ciphertexts[0]!), le(l.keeperCopy.ciphertexts[1]!), le(l.keeperKey)]).toEqual(["keeper_nonce", "keeper_copy[0]", "keeper_copy[1]", "keeper_key"].map(at));
    expect([l.opening.nonce, ...l.opening.ciphertexts.map(le), le(l.commitment)]).toEqual(["opening_nonce", ...[0, 1, 2, 3, 4, 5, 6, 7].map((i) => `opening[${i}]`), "commitment"].map(at));
    expect([BigInt(l.slot), l.epoch, l.liquidatingSince, l.lastCheckSlot, l.payoutEpoch]).toEqual(["slot", "epoch", "liquidating_since", "last_check_slot", "payout_epoch"].map(at));
    expect([l.used, l.payoutPending, l.exited]).toEqual([true, true, true]);
    expect(le(data.slice(PERP_LEDGER_POOL_OFFSET, PERP_LEDGER_POOL_OFFSET + 32))).toBe(at("pool"));
  });

  it("tells a payout from an empty slot, even when nothing was left to pay", () => {
    const empty = { market: 0, isLong: false, size: 0n, entryPrice: 0n, collateral: 0n, borrowIndexAtOpen: 0n };
    expect(payoutOf(empty)).toBeNull();
    expect(payoutOf({ ...empty, isLong: true })).toEqual({ quote: 0n, base: 0n });
    expect(payoutOf({ ...empty, isLong: true, collateral: 5n, entryPrice: 6n })).toEqual({ quote: 5n, base: 6n });
    expect(payoutOf({ ...empty, isLong: true, size: 1n, collateral: 5n })).toBeNull();
    expect([payoutSettled({ payoutPending: true, payoutEpoch: 3n }, 2n), payoutSettled({ payoutPending: true, payoutEpoch: 3n }, 3n), payoutSettled({ payoutPending: false, payoutEpoch: 0n }, 3n)]).toEqual([false, true, false]);
  });

  it("unpacks a position as @arcium-hq/client's packer packs it", () => {
    // createPacker(...).pack({ market: 2, is_long: true, size: 123456789012, entry: 4000000000, collateral: 987654321, borrow_idx: 1234567 })
    const packed = [1619492247730099718419683243526466424886974207465023321217556n, 1234567n];
    expect(unpackPosition(packed)).toEqual({ market: 2, isLong: true, size: 123_456_789_012n, entryPrice: 4_000_000_000n, collateral: 987_654_321n, borrowIndexAtOpen: 1_234_567n });
  });
});

describe("liquidation prices", () => {
  const b = decodePerpBook(build("PerpBook").data);
  const markets = b.params.markets.map((m) => ({ ...m, maxConfBps: 50n }));
  const book: PerpBookState = { ...b, maxPriceAgeSecs: 60n, params: { ...b.params, markets }, prices: [{ price: 90n, confBps: 1, publishTime: 1_010n }, { price: 200n, confBps: 1, publishTime: 1_000n }, { price: 300n, confBps: 1, publishTime: 1_000n }] };
  const pool = { price: 100n, confBps: 1, pricePublishTime: 1_000n };

  it("takes the newer of the pool's and the book's SOL price", () => {
    expect(liquidationMids(book, pool, 1_020n)).toEqual([90n, 200n, 300n]);
    expect(liquidationMids(book, { ...pool, pricePublishTime: 1_015n }, 1_020n)).toEqual([100n, 200n, 300n]);
  });
  it("refuses an old, missing or very uncertain price", () => {
    expect(liquidationMids(book, pool, 1_060n)).not.toBeNull();
    expect(liquidationMids(book, pool, 1_061n)).toBeNull();
    expect(liquidationMids(book, pool, 1_056n, 5n)).toBeNull();
    const withConf = (confBps: number) => ({ ...book, prices: book.prices.map((p, i) => (i === 1 ? { ...p, confBps } : p)) });
    expect(liquidationMids(withConf(200), pool, 1_020n)).not.toBeNull();
    expect(liquidationMids(withConf(201), pool, 1_020n)).toBeNull();
    expect(liquidationMids({ ...book, prices: book.prices.map((p, i) => (i === 2 ? { ...p, price: 0n } : p)) }, pool, 1_020n)).toBeNull();
  });
  it("accrues borrow from the last settle", () => {
    const x = { ...book, indexes: { quote: 5n, base: 7n }, accruedAt: 0n, utilQuoteBps: 10_000, utilBaseBps: 0, params: { ...book.params, borrowBaseBpsPerHour: 0n, borrowSlopeBpsPerHour: 1n } };
    expect(indexesAt(x, 3_600n)).toEqual({ quote: 5n + 100_000n, base: 7n });
  });
});

describe("shade_pool perps instructions", () => {
  const key = (n: number) => ["11111111111111111111111111111112", "11111111111111111111111111111113", "11111111111111111111111111111114", "11111111111111111111111111111115", "11111111111111111111111111111116", "11111111111111111111111111111117"][n]!;
  const cfg = { programId: DEVNET_SHADE_POOL_PROGRAM_ID, clusterOffset: 456, baseMint: key(0), quoteMint: key(1) };
  it("match the IDL's accounts, roles and discriminators", async () => {
    const base = { cfg, payer: key(0), pool: key(1), offset: 258n };
    const poolState = { baseMint: key(0), quoteMint: key(1), reserveBase: key(4), reserveQuote: key(5), priceSource: 0 };
    const balances = { quote: { unsettledPool: key(3) }, base: { unsettledPool: key(1) } };
    const exit = { programId: cfg.programId, owner: key(0), pool: key(1), poolState, perpLedger: key(3), ownerBase: key(4), ownerQuote: key(5) };
    const ixs = {
      liquidate: await liquidateIx({ ...base, owner: key(2), perpLedger: key(3), reserveBase: key(4), reserveQuote: key(5) }),
      settle_perp_epoch: await settlePerpEpochIx(base),
      init_perp_ledger: await initPerpLedgerIx({ programId: cfg.programId, owner: key(0), pool: key(1), slot: 2 }),
      perp: await perpIx({ cfg, owner: key(0), pool: key(1), offset: 258n, poolState, balances, slot: 2, order: { pubkey: new Uint8Array(32).fill(7), nonce: 9n, ciphertexts: [1, 2, 3, 4, 5].map((n) => new Uint8Array(32).fill(n)) } }),
      exit_perp: await exitPerpIx({ ...exit, opening: { position: { market: 2, isLong: true, size: 3n, entryPrice: 4n, collateral: 5n, borrowIndexAtOpen: 6n }, salt: 7n } }),
      collect: await collectIx({ ...base, owner: key(2), poolState, balances, perpLedger: key(3) }),
      exit_payout: await exitPayoutIx({ ...exit, payout: { quote: 3n, base: 4n }, salt: 7n }),
      exit_pool: await exitPoolIx({ programId: cfg.programId, caller: key(0), pool: key(1), perpLedger: key(3) }),
      refresh_perp_price: await refreshPerpPriceIx({ programId: cfg.programId, pool: key(1), priceUpdate: key(2), market: 2 }),
    };
    for (const [name, ix] of Object.entries(ixs)) {
      const want = (idl.instructions as { name: string; discriminator: number[]; accounts: { name: string; writable?: boolean; signer?: boolean; address?: string }[] }[]).find((i) => i.name === name)!;
      expect(Array.from(ix.data!.slice(0, 8))).toEqual(want.discriminator);
      expect(ix.accounts!.map((a) => [(a.role & 1) === 1, (a.role & 2) === 2])).toEqual(want.accounts.map((a) => [!!a.writable, !!a.signer]));
      want.accounts.forEach((a, i) => a.address && expect(ix.accounts![i]!.address).toBe(a.address));
    }
    expect(Array.from(ixs.liquidate.data!.slice(8))).toEqual([2, 1, 0, 0, 0, 0, 0, 0]);
    expect(Array.from(ixs.refresh_perp_price.data!.slice(8))).toEqual([2]);
    expect(Array.from(ixs.init_perp_ledger.data!.slice(8))).toEqual([2]);
    const n = (v: number, size: number) => Array.from(serializeLE(BigInt(v), size));
    expect(Array.from(ixs.perp.data!.slice(8))).toEqual([...n(258, 8), ...n(9, 16), ...[1, 2, 3, 4, 5].flatMap((x) => Array(32).fill(x))]);
    expect(Array.from(ixs.exit_perp.data!.slice(8))).toEqual([2, 1, ...n(3, 8), ...n(4, 8), ...n(5, 8), ...n(6, 8), ...n(7, 16)]);
    expect(Array.from(ixs.exit_payout.data!.slice(8))).toEqual([...n(3, 8), ...n(4, 8), ...n(7, 16)]);
    // The other pool a balance is unsettled in goes along; this one, or none, is the program id.
    const at = (name: "perp" | "collect", account: string) => ixs[name].accounts![(idl.instructions as { name: string; accounts: { name: string }[] }[]).find((i) => i.name === name)!.accounts.findIndex((a) => a.name === account)]!.address;
    for (const name of ["perp", "collect"] as const) expect([at(name, "unsettled_quote"), at(name, "unsettled_base")]).toEqual([key(3), cfg.programId]);
  });

  it("manage a pool: pause, announce settings, apply them", async () => {
    const roles = (name: string) => (idl.instructions as { name: string; discriminator: number[]; accounts: { writable?: boolean; signer?: boolean }[] }[]).find((i) => i.name === name)!;
    const at = { programId: cfg.programId, lpAuthority: key(0), pool: key(1) };
    // The bytes the decoder reads a book's parameters from are the ones the instruction must send.
    const raw = build("PerpBook").data;
    const feed = (c: string) => c.repeat(64);
    const now = { params: DEVNET_PERP_PARAMS, feedIds: [feed("1"), feed("2"), feed("3")] };
    const next = { params: { ...DEVNET_PERP_PARAMS, borrowSlopeBpsPerHour: 7n, markets: DEVNET_PERP_PARAMS.markets.map((m, i) => (i === 1 ? { ...m, maxSideValueQuote: 0n } : m)) }, maxPriceAgeSecs: 30n, liqCooldownSlots: 9n };
    const ixs = {
      set_perps_paused: await setPerpsPausedIx({ ...at, paused: true }),
      set_perp_params: await setPerpParamsIx({ ...at, book: now, next }),
      init_perps: await initPerpsIx({ ...at, reserveBase: key(4), reserveQuote: key(5), params: next.params, feedIds: now.feedIds, maxPriceAgeSecs: 30n, liqCooldownSlots: 9n, keeper: key(2), keeperX25519: new Uint8Array(32).fill(6) }),
      apply_perp_params: await applyPerpParamsIx({ programId: cfg.programId, pool: key(1), reserveBase: key(4), reserveQuote: key(5) }),
    };
    for (const [name, ix] of Object.entries(ixs)) {
      expect(Array.from(ix.data!.slice(0, 8))).toEqual(roles(name).discriminator);
      expect(ix.accounts!.map((a) => [(a.role & 1) === 1, (a.role & 2) === 2])).toEqual(roles(name).accounts.map((a) => [!!a.writable, !!a.signer]));
    }
    expect(Array.from(ixs.set_perps_paused.data!.slice(8))).toEqual([1]);
    const args = ixs.set_perp_params.data!.slice(8);
    // The same parameters, then the keeper's two keys.
    expect(Array.from(ixs.init_perps.data!.slice(8))).toEqual([...args, ...getAddressEncoder().encode(address(key(2))), ...Array(32).fill(6)]);
    // next_params sits before next_params_at (8 bytes) and bump (1).
    const from = raw.length - 9 - args.length;
    const book = decodePerpBook(Uint8Array.from([...raw.slice(0, from), ...args, ...raw.slice(-9)]));
    expect(book.next).toMatchObject(next);
    await expect(setPerpParamsIx({ ...at, book: now, next: { ...next, params: { ...next.params, maxProfitX100: 1n } } })).rejects.toThrow("profit cap");
  });

  /** A legacy or v0 transaction may be 1,232 bytes. */
  it("fits an order beside a new slot's account or a rent claim, with both balances unsettled in other pools", async () => {
    const a = (n: number) => String(address(["SysvarC1ock11111111111111111111111111111111", "SysvarRent111111111111111111111111111111111", "Vote111111111111111111111111111111111111111", "Stake11111111111111111111111111111111111111", "Config1111111111111111111111111111111111111"][n]!));
    const MINT = "So11111111111111111111111111111111111111112";
    const size = async (claims: number, newSlot: boolean, others: string[], newBalance = false) => {
      const poolState = { baseMint: MINT, quoteMint: a(1), reserveBase: a(3), reserveQuote: a(4), priceSource: 0 };
      const ixs = [
        perpComputeLimitIx(),
        ...(await Promise.all(Array.from({ length: claims }, (_, i) => claimComputationRentIx({ payer: a(0), clusterOffset: 456, offset: BigInt(i + 1) })))),
        ...(newBalance ? [await initBalanceIx({ programId: cfg.programId, owner: a(0), mint: MINT })] : []),
        ...(newSlot ? [await initPerpLedgerIx({ programId: cfg.programId, owner: a(0), pool: a(1), slot: 0 })] : []),
        await perpIx({ cfg, owner: a(0), pool: a(1), poolState, balances: { quote: { unsettledPool: others[0]! }, base: { unsettledPool: others[1]! } }, slot: 0, offset: 99n, order: encryptPerpOrder(new Uint8Array(32).fill(1), x25519PublicKey(new Uint8Array(32).fill(2)), { kind: "close" }) }),
      ];
      const tx = pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayer(address(a(0)), m),
        (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: a(1) as never, lastValidBlockHeight: 1n }, m),
        (m) => appendTransactionMessageInstructions(ixs, m),
      );
      return getTransactionEncoder().encode(compileTransaction(tx)).length;
    };
    const two = [String(await pythPushAccount(PERP_FEED_IDS[1]!)), String(await pythPushAccount(PERP_FEED_IDS[2]!))];
// The browser sends one claim with an order, and none when it also opens the SOL balance.
    expect(await size(1, true, two)).toBeLessThanOrEqual(1_232);
    expect(await size(0, true, two, true)).toBeLessThanOrEqual(1_232);
    expect(await size(2, true, two), "if this ever fits, the browser could send more claims").toBeGreaterThan(1_232);
  });
});

describe("perps orders and positions", () => {
  const owner = new Uint8Array(32).fill(3);
  const mxe = new Uint8Array(32).fill(4);
  const mxeSide = ledgerCipher(mxe, x25519PublicKey(owner));
  const nonce = new Uint8Array(16).fill(5);
  const opened = (o: Parameters<typeof encryptPerpOrder>[2]) => {
    const e = encryptPerpOrder(owner, x25519PublicKey(mxe), o, nonce);
    expect(e.pubkey).toEqual(x25519PublicKey(owner));
    return mxeSide.decrypt(e.ciphertexts.map((c) => Array.from(c)), serializeLE(e.nonce, 16));
  };
  it("seals orders the MXE's key opens, with zeros where a field isn't used", () => {
    expect(opened({ kind: "open", market: 2, isLong: true, size: 11n, collateral: 12n })).toEqual([0n, 2n, 1n, 11n, 12n]);
    expect(opened({ kind: "close" })).toEqual([1n, 0n, 0n, 0n, 0n]);
    expect(opened({ kind: "add", collateral: 13n })).toEqual([2n, 0n, 0n, 0n, 13n]);
    expect(() => opened({ kind: "open", market: 3, isLong: true, size: 1n, collateral: 1n })).toThrow("market");
    expect(() => opened({ kind: "add", collateral: 1n << 64n })).toThrow("range");
  });
  it("opens the owner's position only when it matches the commitment", () => {
    const position: Position = { market: 1, isLong: false, size: 5n, entryPrice: 6n, collateral: 7n, borrowIndexAtOpen: 8n };
    const salt = (1n << 100n) + 9n;
    const cts = mxeSide.encrypt([1n, 0n, 5n, 6n, 7n, 8n, salt, 0n], nonce).map((c) => Uint8Array.from(c));
    const l = { used: true, opening: { nonce: BigInt("0x" + "05".repeat(16)), ciphertexts: cts }, commitment: positionCommitment(position, salt) };
    const cipher = ledgerCipher(owner, x25519PublicKey(mxe));
    expect(readPositionOpening(l, cipher)).toEqual({ position, salt, ok: false });
    expect(readPositionOpening({ ...l, commitment: positionCommitment(position, salt + 1n) }, cipher)).toBeNull();
    expect(readPositionOpening({ ...l, used: false }, cipher)).toBeNull();
    expect(readPositionOpening(l, ledgerCipher(new Uint8Array(32).fill(6), x25519PublicKey(mxe)))).toBeNull();
  });
});

describe("quotes on a pool with perps", () => {
  const U = 1_000_000n;
  const E9 = 1_000_000_000n;
  // A skewed pool, so a price taken from the free part instead of the whole reserve would show.
  const pool = { ...DEVNET_APP_POOL_PARAMS, baseScale: E9, price: 100n * U, confBps: 5, pricePublishTime: 1_000n, totalShares: 40_000n * U };
  const reserves = { base: 300n * E9, quote: 20_000n * U };
  const zero = { longSize: 0n, longEntryValue: 0n, longCollateral: 0n, shortSize: 0n, shortEntryValue: 0n, shortCollateral: 0n };
  const book = {
    ...decodePerpBook(build("PerpBook").data),
    params: DEVNET_PERP_PARAMS,
    maxPriceAgeSecs: 60n,
    prices: [{ price: 1n, confBps: 0, publishTime: 1n }, { price: 50_000n * U, confBps: 5, publishTime: 1_000n }, { price: 2_000n * U, confBps: 5, publishTime: 900n }],
    holdQuote: 17_000n * U,
    holdBase: 240n * E9,
    // A SOL long opened at 90 with 500 USDC: owed 500 + 10 × 10.
    revealed: [{ ...zero, longSize: 10n * E9, longEntryValue: 900n * U, longCollateral: 500n * U }, zero, zero],
  };
  const holds = perpHolds(book, reserves, pool)!;

  it("takes what traders are owed and what must stay from the book", () => {
    expect(holds).toEqual({ free: { base: 60n * E9, quote: 3_000n * U }, owed: 600n * U });
    expect(perpHolds(null, reserves, pool)).toBeNull();
    expect(lpValue(reserves, pool.price, E9, holds)).toBe(50_000n * U - 600n * U);
    expect(lpValue(reserves, pool.price, E9, { ...holds, owed: 60_000n * U })).toBe(0n);
  });
  it("prices swaps on the whole reserve, and pays only from the free part", () => {
    expect(quoteSwap(pool, reserves, true, 1_000n * U, holds)).toEqual(quoteSwap(pool, reserves, true, 1_000n * U));
    expect(quoteSwap(pool, holds.free, true, 1_000n * U)!.ask).not.toBe(quoteSwap(pool, reserves, true, 1_000n * U)!.ask);
    expect(quoteSwap(pool, reserves, false, 31n * E9)).not.toBeNull();
    expect(quoteSwap(pool, reserves, false, 31n * E9, holds)).toBeNull();
  });
  it("prices shares net of what traders are owed, and pays only from the free part", () => {
    const add = { add: true, isBase: false, amount: 100n * U };
    expect(quoteProvide(pool, reserves, add, holds)!.out).toBe((100n * U * pool.totalShares) / (49_400n * U));
    expect(quoteProvide(pool, reserves, add)!.out).toBe((100n * U * pool.totalShares) / (50_000n * U));
    const remove = { add: false, isBase: false, amount: 3_000n * U }; // worth 3,705
    expect(quoteProvide(pool, reserves, remove)).not.toBeNull();
    expect(quoteProvide(pool, reserves, remove, holds)).toBeNull();
  });
  it("names the markets without a usable price: all for an order, only open ones to move liquidity", () => {
    expect(unpricedMarkets(book, pool, 1_000n)).toEqual([2]);
    expect(unpricedMarkets(book, pool, 1_000n, true)).toEqual([]);
    expect(unpricedMarkets(book, pool, 1_061n, true)).toEqual([0]);
    expect(unpricedMarkets(book, { ...pool, confBps: 51 }, 1_000n, true)).toEqual([0]);
  });
});
