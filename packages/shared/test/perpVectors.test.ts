import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as P from "../src/perps";

// Golden vectors for the program's copy of the perps math (solana/pool/programs/shade_pool/src/perps.rs
// reads the same file in `cargo test`). After changing the spec on purpose:
//   UPDATE_PERP_VECTORS=1 pnpm --filter @shade/shared test perpVectors
const FILE = fileURLToPath(new URL("../../../solana/pool/tests/fixtures/perp-vectors.txt", import.meta.url));

const p = P.DEVNET_PERP_PARAMS;
const U = 1_000_000n;
const E9 = 1_000_000_000n;

function vectors(): string {
  let seed = 7;
  const r = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const upTo = (n: bigint) => (BigInt(Math.floor(r() * 2 ** 32)) * n) / 2n ** 32n;
  const out: string[] = [];
  const row = (name: string, ...n: (bigint | string)[]) => out.push([name, ...n].join(" "));
  const mids = () => [upTo(300n * U) + 1n, upTo(150_000n * U) + 1n, upTo(6_000n * U) + 1n];

  for (let i = 0; i < 60; i++) {
    const m = mids();
    const at = m.map((x) => (x * (50n + upTo(100n))) / 100n + 1n);
    const sizes = [2_000n, 5n, 100n].map((n) => n * E9);
    const zero = i % 6 === 0;
    const book: P.Book = p.markets.map((_, k) => {
      const [ls, ss] = zero ? [0n, 0n] : [upTo(sizes[k]!), upTo(sizes[k]!)];
      const [lv, sv] = [P.valueDown(ls, at[k]!), P.valueDown(ss, at[k]!)];
      return { longSize: ls, longEntryValue: lv, longCollateral: lv / 3n + upTo(lv + 1n), shortSize: ss, shortEntryValue: sv, shortCollateral: sv / 3n + upTo(sv + 1n) };
    });
    const flat = book.flatMap((o) => [o.longSize, o.longEntryValue, o.longCollateral, o.shortSize, o.shortEntryValue, o.shortCollateral]);
    const reserves = { quote: upTo(5_000_000n * U), base: upTo(20_000n * E9) };
    const t = P.bookTotals(book, p);
    const l = P.epochLimits(reserves, t, p);
    const u = P.poolUtilization(reserves, t);
    const e = P.exitOwed(book, m, p);
    row("book", ...flat, reserves.quote, reserves.base, ...m, t.collateral, t.lockedQuote, t.lockedBase, l.openCapQuote, l.holdQuote, l.holdBase, u.quote, u.base, P.traderLiability(book, m, p), e.quote, e.base);
  }
  for (let i = 0; i < 20; i++) {
    const [mid, conf] = [mids()[i % 3]!, upTo(51n)];
    const q = P.perpQuote(mid, conf, p.markets[i % 3]!, p);
    row("quote", mid, conf, BigInt(i % 3), q.ask, q.bid);
    const [index, secs, util] = [upTo(10n * E9), upTo(10_000_000n), upTo(10_001n)];
    row("index", index, secs, util, P.advanceBorrowIndex(index, secs, util, p));
  }
  for (let i = 0; i < 80; i++) {
    const m = mids();
    const market = i % 3;
    const size = upTo([1_000n, 2n, 50n][market]! * E9) + 1n;
    const pos: P.Position = { market, isLong: r() < 0.5, size, entryPrice: (m[market]! * (60n + upTo(80n))) / 100n + 1n, collateral: 0n, borrowIndexAtOpen: upTo(E9) };
    pos.collateral = P.entryValue(pos) / (1n + upTo(3n)) + 1n;
    const idx = { quote: upTo(2n * E9), base: upTo(2n * E9) };
    const pay = P.exitPayout(pos, m, idx, p);
    const salt = (upTo(1n << 64n) << 64n) | upTo(1n << 64n);
    row(
      "exit",
      ...[BigInt(market), pos.isLong ? 1n : 0n, pos.size, pos.entryPrice, pos.collateral, pos.borrowIndexAtOpen, salt],
      ...m,
      idx.quote,
      idx.base,
      pay.quote,
      pay.base,
      Buffer.from(P.positionCommitment(pos, salt)).toString("hex"),
    );
  }
  return out.join("\n") + "\n";
}

describe("perp golden vectors", () => {
  it("match the file the program's tests read", () => {
    const now = vectors();
    if (process.env.UPDATE_PERP_VECTORS) writeFileSync(FILE, now);
    expect(readFileSync(FILE, "utf8")).toBe(now);
  });

  it("split what traders are owed without losing any of it", () => {
    for (const line of vectors().split("\n").filter((l) => l.startsWith("book "))) {
      const n = line.split(" ").slice(1).map(BigInt);
      const [mid, owed, quote, base] = [n[20]!, n[31]!, n[32]!, n[33]!];
      const paid = quote + P.valueUp(base, mid);
      expect(paid >= owed && paid <= owed + 3n + mid / E9, line).toBe(true);
    }
  });
});
