import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type DecodedTx, JUP_IX, type JupExpect, JupiterPerpsVenue, PerpVenueRefusedError, checkJupiterTx } from "../src/adapters/jupiterPerps";

// Real Jupiter Perps transactions for public wallets (read-only quotes, lookup tables resolved),
// captured 2026-12-27 for the spike (docs/jupiter-perps-spike.md).
interface RawTx {
  feePayer: string;
  signers: string[];
  instructions: { program: string; accounts: string[]; dataHex: string }[];
}
const fx = JSON.parse(readFileSync(new URL("./fixtures/jupiter-perps-txs.json", import.meta.url), "utf8")) as Record<string, { tx: RawTx; expect: Record<string, unknown> }> & { capturedAt: string };
const nowSec = Math.floor(Date.parse(fx.capturedAt) / 1000);

function load(name: string): { tx: DecodedTx; e: JupExpect } {
  const f = fx[name]!;
  const tx: DecodedTx = {
    feePayer: f.tx.feePayer,
    signers: [...f.tx.signers],
    instructions: f.tx.instructions.map((ix) => ({ program: ix.program, accounts: [...ix.accounts], data: Uint8Array.from(Buffer.from(ix.dataHex, "hex")) })),
  };
  return { tx, e: { ...(f.expect as object), nowSec } as JupExpect };
}
const PERPS = "PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu";
const find = (tx: DecodedTx, disc: string) => tx.instructions.find((ix) => ix.program === PERPS && Buffer.from(ix.data.subarray(0, 8)).toString("hex") === disc)!;
const setU64 = (d: Uint8Array, o: number, v: bigint) => new DataView(d.buffer, d.byteOffset, d.byteLength).setBigUint64(o, v, true);
const getU64 = (d: Uint8Array, o: number) => new DataView(d.buffer, d.byteOffset, d.byteLength).getBigUint64(o, true);

describe("checkJupiterTx on real Jupiter transactions", () => {
  it.each(["open_long", "open_short", "close_long", "stop"])("%s passes as built", (name) => {
    const { tx, e } = load(name);
    expect(checkJupiterTx(tx, e)).toEqual([]);
  });

  const tampered: [string, (t: DecodedTx, e: JupExpect) => JupExpect | void, RegExp][] = [
    ["another fee payer", (t) => void (t.feePayer = "11111111111111111111111111111112"), /fee payer/],
    ["a System transfer added", (t) => void t.instructions.push({ program: "11111111111111111111111111111111", accounts: [], data: Uint8Array.from([2, 0, 0, 0]) }), /System/],
    ["an unknown program added", (t) => void t.instructions.push({ program: "Evi1111111111111111111111111111111111111111", accounts: [], data: new Uint8Array(1) }), /unexpected program/],
    ["a token transfer added", (t) => void t.instructions.push({ program: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", accounts: [], data: Uint8Array.from([3]) }), /token instruction 3/],
    ["a close instruction in an open", (t) => void t.instructions.push({ program: PERPS, accounts: [], data: Uint8Array.from(Buffer.from(JUP_IX.decrease2 + "00".repeat(42), "hex")) }), /not allowed for open/],
    ["the stop's trigger moved", (t) => { const d = find(t, JUP_IX.createTpsl).data; setU64(d, 24, (getU64(d, 24) * 101n) / 100n); }, /stop trigger/],
    ["the stop turned into a take-profit", (t) => { const d = find(t, JUP_IX.createTpsl).data; d[32] = d[32] === 1 ? 0 : 1; }, /take-profit/],
    ["the stop paying someone else", (t) => void (find(t, JUP_IX.createTpsl).accounts[3] = "11111111111111111111111111111112"), /pays out/],
    ["the side flipped", (t) => { const d = find(t, JUP_IX.increase).data; const o = d[16] === 1 ? 25 : 17; d[o] = d[o] === 1 ? 2 : 1; }, /side/],
    ["a bigger size than quoted", (_t, e) => ({ ...e, sizeUsd: (e as { sizeUsd: number }).sizeUsd * 0.95 }) as JupExpect, /size/],
    ["a stale request", (_t, e) => ({ ...e, nowSec: e.nowSec + 3600 }), /stale/],
    ["the swap spending more", (t) => { const d = find(t, JUP_IX.preSwap).data; setU64(d, 8, getU64(d, 8) + 1_000_000n); }, /swap spends/],
    ["a loose price bound", (t) => { const d = find(t, JUP_IX.increase).data; const o = d[16] === 1 ? 25 : 17; setU64(d, o + 1, getU64(d, o + 1) * 2n); }, /price-slippage/],
  ];
  it.each(tampered)("refuses an open long with %s", (_name, mutate, why) => {
    const { tx, e } = load("open_long");
    const e2 = mutate(tx, e) ?? e;
    const bad = checkJupiterTx(tx, e2);
    expect(bad.join("; ")).toMatch(why);
  });

  it("refuses a short whose collateral differs from the plan", () => {
    const { tx, e } = load("open_short");
    expect(checkJupiterTx(tx, { ...e, collateralUsd: 30 } as JupExpect).join("; ")).toMatch(/collateral/);
  });

  it("refuses a close for another position, for part of it, or with the swap first", () => {
    const { tx, e } = load("close_long");
    expect(checkJupiterTx(tx, { ...e, position: "11111111111111111111111111111112" } as JupExpect).join("; ")).toMatch(/another position/);
    const dec = find(tx, JUP_IX.decrease2).data;
    dec[33] = 0;
    expect(checkJupiterTx(tx, e).join("; ")).toMatch(/entire position/);
    dec[33] = 1;
    const i = tx.instructions.findIndex((ix) => Buffer.from(ix.data.subarray(0, 8)).toString("hex") === JUP_IX.postSwap);
    if (i >= 0) {
      const [post] = tx.instructions.splice(i, 1);
      tx.instructions.unshift(post!);
      expect(checkJupiterTx(tx, e).join("; ")).toMatch(/before the close/);
    }
  });

  it("refuses a stop for another position or at another price", () => {
    const { tx, e } = load("stop");
    expect(checkJupiterTx(tx, { ...e, position: "11111111111111111111111111111112" } as JupExpect).join("; ")).toMatch(/another position/);
    expect(checkJupiterTx(tx, { ...e, stopPrice: (e as { stopPrice: number }).stopPrice * 0.98 } as JupExpect).join("; ")).toMatch(/stop trigger/);
  });
});

describe("JupiterPerpsVenue location refusal", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("a 451 stops every later call, with no further request", async () => {
    const fetchMock = vi.fn(async () => new Response("unavailable for legal reasons", { status: 451 }));
    vi.stubGlobal("fetch", fetchMock);
    const venue = new JupiterPerpsVenue({ rpcUrl: "http://127.0.0.1:1", executionEnabled: false, simulateAs: null });
    await expect(venue.market("SOL-PERP")).rejects.toBeInstanceOf(PerpVenueRefusedError);
    expect(venue.refusedReason()).toMatch(/does not route around it/);
    const calls = fetchMock.mock.calls.length;
    await expect(venue.positions("9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM")).rejects.toBeInstanceOf(PerpVenueRefusedError);
    expect(fetchMock.mock.calls.length).toBe(calls);
  });

  it("a validation error is an error, not a retry with another body", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ code: "invalid_argument" }), { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);
    const venue = new JupiterPerpsVenue({ rpcUrl: "http://127.0.0.1:1", executionEnabled: false, simulateAs: null });
    await expect(venue.positions("9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM")).rejects.toThrow(/HTTP 400/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(venue.refusedReason()).toBeNull();
  });
});
