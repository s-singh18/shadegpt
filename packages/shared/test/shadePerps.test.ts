import { describe, expect, it } from "vitest";
import { DEVNET_SHADE_POOL_PROGRAM_ID } from "../src/shadePool";
import { PERP_LEDGER_POOL_OFFSET, type PerpBookState, decodePerpBook, decodePerpLedger, indexesAt, liquidateIx, liquidationMids, refreshPerpPriceIx, settlePerpEpochIx, unpackPosition } from "../src/shadePerps";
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
    expect([b.maxPriceAgeSecs, b.liqCooldownSlots, b.startsAt, b.accruedAt]).toEqual(["params.max_price_age_secs", "params.liq_cooldown_slots", "starts_at", "accrued_at"].map(at));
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
    expect([b.indexes.quote, b.indexes.base, BigInt(b.utilQuoteBps), BigInt(b.utilBaseBps), b.openCapQuote, b.holdQuote, b.holdBase]).toEqual(["index_quote", "index_base", "util_quote_bps", "util_base_bps", "open_cap_quote", "hold_quote", "hold_base"].map(at));
  });

  it("decodes a PerpLedger laid out as the IDL says", () => {
    const { data, at } = build("PerpLedger");
    const l = decodePerpLedger(data);
    expect([l.keeperCopy.nonce, le(l.keeperCopy.ciphertexts[0]!), le(l.keeperCopy.ciphertexts[1]!), le(l.keeperKey)]).toEqual(["keeper_nonce", "keeper_copy[0]", "keeper_copy[1]", "keeper_key"].map(at));
    expect([BigInt(l.slot), l.liquidatingSince]).toEqual([at("slot"), at("liquidating_since")]);
    expect([l.used, l.exited]).toEqual([true, true]);
    expect(le(data.slice(PERP_LEDGER_POOL_OFFSET, PERP_LEDGER_POOL_OFFSET + 32))).toBe(at("pool"));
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
    const ixs = {
      liquidate: await liquidateIx({ ...base, ledger: key(2), perpLedger: key(3), reserveBase: key(4), reserveQuote: key(5) }),
      settle_perp_epoch: await settlePerpEpochIx(base),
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
  });
});
