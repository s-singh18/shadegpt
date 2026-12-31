// Curve (AMM) pools on shade_pool: anyone creates one by depositing both sides, the reserve sets
// the price, and swaps fill along x·y=k against the reserves as they stood at the epoch's start
// (packages/shared/src/amm.ts). Found on chain with getProgramAccounts, so a new pool appears in
// the list without a deploy. Same program, ledgers and epochs as the oracle pool.
import {
  type AmmConfigState,
  type AmmSlotState,
  POOL_PRICE_SOURCE_OFFSET,
  type PoolState,
  HUB_FLAG,
  SHADE_POOL_AMM_CIRCUITS,
  type ShadePoolConfig,
  ammConfigAddress,
  ammSlotAddress,
  compDefAddress,
  curvePoolIndex,
  curvePoolRange,
  decodeAmmConfig,
  decodeAmmSlot,
  decodeMxeX25519,
  decodePool,
  isCurvePool,
  mxeAddress,
} from "@shade/shared/shadePool";
import { POOL_PRICE_SOURCE, WSOL_MINT, accountDiscriminator, ataAddress } from "@shade/shared";
import { MIN_LOCKED_SHARES, type PricingReserves, pricingReserves } from "@shade/shared/amm";
import { address, getBase58Decoder } from "@solana/kit";
import { rpc } from "./solana";
import { CREATE_ACCOUNT_BYTES, type CreateRent } from "./curveTrade";
import { hubAddress, hubCustodyAddress, hubPoolCircuits } from "@shade/shared/shadeHub";
import { SHADE_POOL, readAccountIn } from "./shadePool";

export interface CurvePool {
  address: string;
  state: PoolState;
  config: AmmConfigState | null;
  index: bigint;
  /** The live pool for its pair and fee; an older one (exit mode or emptied) is kept for exits. */
  current: boolean;
  reserves: { base: bigint; quote: bigint };
  custody: { base: bigint; quote: bigint };
  slot: bigint;
  /** The MXE's x25519 key (one per program), null while keygen hasn't finished. */
  mxeKey: Uint8Array | null;
  /** Every circuit a curve pool runs is registered on this cluster. */
  compDefsReady: boolean;
  /** The pool-wide price range (pool price units); both 0 is full range. */
  range: { priceMin: bigint; priceMax: bigint };
  /** What swaps are priced from: the reserves plus the range's offsets. null: the pool can't be priced. */
  pricing: PricingReserves | null;
}

/** The circuits a curve pool needs: shield, unshield and settle are shared with the oracle pool. */
const CURVE_POOL_CIRCUITS = ["settle_epoch_v2", "deposit_v2", "withdraw_v2", ...SHADE_POOL_AMM_CIRCUITS] as const;
/** The same once a pool is on the hub. */
const HUB_CURVE_POOL_CIRCUITS = hubPoolCircuits({ priceSource: POOL_PRICE_SOURCE.curve });

const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const tokenAmount = (data: Uint8Array | null) => (data ? new DataView(data.buffer, data.byteOffset).getBigUint64(64, true) : 0n);
const bs58 = (b: Uint8Array) => getBase58Decoder().decode(b);

async function accounts(addrs: string[]): Promise<(Uint8Array | null)[]> {
  if (!addrs.length) return [];
  const out: (Uint8Array | null)[] = [];
  // getMultipleAccounts takes at most 100 addresses.
  for (let i = 0; i < addrs.length; i += 100) {
    const { value } = await rpc
      .getMultipleAccounts(
        addrs.slice(i, i + 100).map((a) => address(a)),
        { encoding: "base64", commitment: "confirmed" },
      )
      .send();
    out.push(...value.map((v) => (v ? b64(v.data[0]) : null)));
  }
  return out;
}

/** Every curve pool the program owns, newest index first within a pair and fee. */
export async function readCurvePools(): Promise<CurvePool[]> {
  const cfg = SHADE_POOL;
  if (!cfg) return [];
  // On the hub or not, a curve pool's price source differs by a flag.
  const read = (source: number) =>
    rpc
      .getProgramAccounts(address(cfg.programId), {
        encoding: "base64",
        commitment: "confirmed",
        filters: [
          { memcmp: { offset: 0n, bytes: bs58(accountDiscriminator("Pool")) as never, encoding: "base58" } },
          { memcmp: { offset: BigInt(POOL_PRICE_SOURCE_OFFSET), bytes: bs58(Uint8Array.of(source)) as never, encoding: "base58" } },
        ],
      })
      .send();
  const found = (await Promise.all([read(2), read(2 | HUB_FLAG)])).flat();
  const pools = found.map((a) => ({ address: String(a.pubkey), state: decodePool(b64(a.account.data[0])) })).filter((p) => isCurvePool(p.state));
  return withDetails(pools);
}

export async function readCurvePool(addr: string): Promise<CurvePool | null> {
  const [data] = await accounts([addr]);
  if (!data) return null;
  const state = decodePool(data);
  if (!isCurvePool(state)) return null;
  const [p] = await withDetails([{ address: addr, state }]);
  return p ?? null;
}

/**
 * The pool page's read: like readCurvePool, but says why an address has no curve pool to show, so
 * the page can say so instead of waiting for one forever.
 */
export async function loadCurvePool(addr: string): Promise<CurvePool> {
  if (!isBase58Address(addr)) throw new Error("That isn't a Solana address.");
  const [data] = await accounts([addr]);
  if (!data) throw new Error("Nothing is at this address on this cluster.");
  let state: PoolState;
  try {
    state = decodePool(data);
  } catch {
    throw new Error("This address isn't a shade_pool pool.");
  }
  if (!isCurvePool(state)) throw new Error("This is an oracle-priced pool, not a curve pool. Open it from the pools list.");
  const [p] = await withDetails([{ address: addr, state }]);
  if (!p) throw new Error("Couldn't read the pool's details.");
  return p;
}

const isBase58Address = (s: string) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);

async function withDetails(pools: { address: string; state: PoolState }[]): Promise<CurvePool[]> {
  const cfg = SHADE_POOL!;
  const configs = await Promise.all(pools.map((p) => ammConfigAddress(cfg.programId, p.address)));
  const slots = await Promise.all(pools.map((p) => ammSlotAddress(cfg.programId, p.state.baseMint, p.state.quoteMint, BigInt(p.state.feeBps))));
  const tokens = pools.flatMap((p) => [p.state.reserveBase, p.state.reserveQuote, p.state.custodyBase, p.state.custodyQuote]);
  const shared = [await mxeAddress(cfg.programId), ...(await Promise.all([...CURVE_POOL_CIRCUITS, ...HUB_CURVE_POOL_CIRCUITS].map((c) => compDefAddress(cfg.programId, c))))];
  const data = await accounts([...configs, ...slots, ...tokens, ...shared]);
  const [mxe, ...defs] = data.slice(data.length - shared.length);
  const mxeKey = mxe ? decodeMxeX25519(mxe) : null;
  const have = (from: number, n: number) => defs.slice(from, from + n).every((d) => d !== null);
  const [ownReady, hubReady] = [have(0, CURVE_POOL_CIRCUITS.length), have(CURVE_POOL_CIRCUITS.length, HUB_CURVE_POOL_CIRCUITS.length)];
  const slot = BigInt(await rpc.getSlot({ commitment: "confirmed" }).send());
  const n = pools.length;
  return pools
    .map((p, i) => {
      const c = data[i];
      const s = data[n + i];
      const t = (k: number) => tokenAmount(data[2 * n + 4 * i + k] ?? null);
      const slotState: AmmSlotState | null = s ? decodeAmmSlot(s) : null;
      const range = curvePoolRange(p.state);
      return {
        address: p.address,
        state: p.state,
        config: c ? decodeAmmConfig(c) : null,
        index: curvePoolIndex(p.state),
        current: slotState?.currentPool === p.address,
        reserves: { base: t(0), quote: t(1) },
        custody: { base: t(2), quote: t(3) },
        slot,
        mxeKey,
        compDefsReady: p.state.onHub ? hubReady : ownReady,
        range,
        pricing: pricingReserves(t(0), t(1), range.priceMin, range.priceMax, p.state.baseScale),
      };
    })
    .sort((a, b) => (a.state.baseMint + a.state.quoteMint + a.state.feeBps).localeCompare(b.state.baseMint + b.state.quoteMint + b.state.feeBps) || Number(b.index - a.index));
}

export type PoolIndex = { ok: true; index: bigint; prevPool?: string } | { ok: false; reason: string };

/**
 * Which index a new pool for this pair and fee takes: 0 for the first, the next one when the live
 * pool is in exit mode or emptied down to its locked shares (the program checks the same).
 */
export async function nextPoolIndex(baseMint: string, quoteMint: string, feeBps: bigint): Promise<PoolIndex> {
  const cfg = SHADE_POOL!;
  const [slotData, reverseData] = await accounts([
    await ammSlotAddress(cfg.programId, baseMint, quoteMint, feeBps),
    await ammSlotAddress(cfg.programId, quoteMint, baseMint, feeBps),
  ]);
  const slot = slotData ? decodeAmmSlot(slotData) : null;
  // The program keys a slot by (base, quote, fee), so the same two tokens the other way round would
  // open a second market at this fee and split its liquidity. The app refuses that.
  const reverse = reverseData ? decodeAmmSlot(reverseData) : null;
  const isLive = async (addr: string | undefined) => {
    if (!addr) return false;
    const [d] = await accounts([addr]);
    const p = d ? decodePool(d) : null;
    return !!p && !p.exitMode && p.totalShares > MIN_LOCKED_SHARES;
  };
  if (reverse && (await isLive(reverse.currentPool)))
    return { ok: false, reason: `A pool at this fee already runs for these two tokens the other way round (${reverse.currentPool.slice(0, 4)}…). Add to it, or pick another fee.` };
  if (!slot) return { ok: true, index: 0n };
  if (await isLive(slot.currentPool)) return { ok: false, reason: `A pool at this fee already runs for this pair (${slot.currentPool.slice(0, 4)}…). Add to it, or pick another fee.` };
  return { ok: true, index: slot.currentIndex + 1n, prevPool: slot.currentPool };
}

let createRent: Promise<CreateRent> | null = null;
/** Rent for each account a new pool opens. Asked of the chain, once per tab, because the network's rate changes. */
export function readCreateRent(): Promise<CreateRent> {
  const of = (bytes: number) => rpc.getMinimumBalanceForRentExemption(BigInt(bytes)).send();
  const b = CREATE_ACCOUNT_BYTES;
  createRent ??= Promise.all([of(b.pool), of(b.config), of(b.token), of(b.slot)]).then(([pool, config, token, slot]) => ({ pool, config, token, slot }));
  createRent.catch(() => (createRent = null)); // ask again next time
  return createRent;
}

/** A mint's decimals (byte 44 of an SPL mint account), or null when the address isn't a mint. */
export async function mintDecimals(mint: string): Promise<number | null> {
  try {
    const [data] = await accounts([mint]);
    return data && data.length >= 82 ? data[44]! : null;
  } catch {
    return null;
  }
}

export const curvePoolHref = (addr: string) => `/pool/amm/${addr}`;
export { ammConfigAddress };

/** The config the shared instruction builders take, for this pool's own pair. */
export const curvePoolConfig = (state: Pick<PoolState, "baseMint" | "quoteMint">): ShadePoolConfig => ({ ...SHADE_POOL!, baseMint: state.baseMint, quoteMint: state.quoteMint });

/** Your private account in one curve pool, still encrypted. Null before your first shield. */
export const readCurveLedger = readAccountIn;

/** Whether the deployed program has the hub, and if so which of these mints still need a custody account there. */
export async function readHubFor(mints: string[]): Promise<{ newCustody: string[] } | undefined> {
  const id = SHADE_POOL!.programId;
  const [hub, ...custody] = await accounts([await hubAddress(id), ...(await Promise.all(mints.map((m) => hubCustodyAddress(id, m))))]);
  return hub ? { newCustody: mints.filter((_, i) => !custody[i]) } : undefined;
}

/** A pool of either kind, as it is now. */
export async function readPoolState(pool: string): Promise<PoolState> {
  const [data] = await accounts([pool]);
  if (!data) throw new Error("Couldn't read the pool. Try again.");
  return decodePool(data);
}

/** What moving a pool to the hub needs from the chain. `newCustody`: null while the hub itself isn't set up. */
export interface HubMove {
  newCustody: string[] | null;
  circuitsReady: boolean;
}
export async function readHubMove(pool: Pick<PoolState, "priceSource" | "baseMint" | "quoteMint">): Promise<HubMove> {
  const id = SHADE_POOL!.programId;
  const [hub, defs] = await Promise.all([
    readHubFor([pool.baseMint, pool.quoteMint]),
    Promise.all(hubPoolCircuits(pool).map((c) => compDefAddress(id, c))).then(accounts),
  ]);
  return { newCustody: hub?.newCustody ?? null, circuitsReady: defs.every((d) => d !== null) };
}

/**
 * What the wallet holds of each mint, in base units: native SOL for wrapped SOL (shielding wraps it
 * in the same transaction), otherwise the associated token account, which is what a shield spends.
 */
export async function readWalletMints(owner: string, mints: string[]): Promise<bigint[]> {
  const atas = await Promise.all(mints.map((m) => ataAddress(owner, m)));
  const [data, lamports] = await Promise.all([accounts(atas), rpc.getBalance(address(owner), { commitment: "confirmed" }).send()]);
  return mints.map((m, i) => (m === WSOL_MINT ? BigInt(lamports.value) : tokenAmount(data[i] ?? null)));
}
