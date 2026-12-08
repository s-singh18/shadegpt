// Long-term agent memory. The user's browser keeps the full receipt history locally (IndexedDB)
// and condenses it into this digest, which it seals to the enclave (aad.memory) and uploads as
// one small blob that each upload overwrites. The enclave reads it as advisory context only. Its
// own sealed state is the authoritative short-term memory, and guardrails.ts is the only thing
// that enforces limits.
//
// buildDigest is pure and deterministic, so the same receipts always produce the same digest
// (and the same hash, which the browser uses to skip redundant uploads).
import { z } from "zod";
import { ASSETS } from "./assets";
import type { ExecutionReceipt } from "./receipt";

/** Hard cap on the serialized digest. The server rejects bigger memory uploads. */
export const MEMORY_DIGEST_MAX_BYTES = 8192;
/** How many of the model's own lessons the digest carries back to it. */
export const MEMORY_LESSON_LIMIT = 8;
const BLOCK_REASON_LIMIT = 5;

const count = z.number().int().min(0);
const PAIR_KEY = new RegExp(`^(${ASSETS.join("|")})->(${ASSETS.join("|")})$`);

export const PairStats = z.object({
  trades: count,
  volumeUsd: z.number().min(0),
  /** Mean portfolio move (%) from each trade to the strategy's next receipt. Null until measured. */
  avgNextMovePct: z.number().nullable(),
  movesMeasured: count,
});
export type PairStats = z.infer<typeof PairStats>;

export const MemoryDigest = z
  .object({
    v: z.literal(1),
    strategyId: z.uuid(),
    asOf: z.number(),
    /** The checkpoint lineage of the newest receipt, and the highest seq seen within it. */
    stateEpoch: z.string().max(36).nullable(),
    /** The enclave treats a checkpoint of this epoch with a lower seq as rolled back. */
    lastSeq: count,
    receiptsSeen: count,
    lifetime: z.object({ trades: count, holds: count, blocked: count, rejected: count, expired: count, failed: count, llmInvalid: count }),
    byPair: z.record(z.string().regex(PAIR_KEY), PairStats),
    topBlockReasons: z.array(z.object({ reason: z.string().max(40), count })).max(BLOCK_REASON_LIMIT),
    firstTradeAt: z.number().nullable(),
    lastTradeAt: z.number().nullable(),
    lessons: z.array(z.object({ at: z.number(), text: z.string().max(280) })).max(MEMORY_LESSON_LIMIT),
  })
  .refine((d) => new TextEncoder().encode(JSON.stringify(d)).length <= MEMORY_DIGEST_MAX_BYTES, "memory digest too large");
export type MemoryDigest = z.infer<typeof MemoryDigest>;

/** Did this receipt's trade move balances? Older receipts lack the flag: only "submitted" counts. */
export function receiptTraded(r: ExecutionReceipt): boolean {
  return r.proposal !== null && (r.tradeRecorded ?? r.status === "submitted");
}

const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

/** Condense one strategy's receipts into its long-term memory digest. */
export function buildDigest(strategyId: string, receipts: ExecutionReceipt[], now: number): MemoryDigest {
  const mine = receipts
    .filter((r) => r.strategyId === strategyId)
    .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const lifetime = { trades: 0, holds: 0, blocked: 0, rejected: 0, expired: 0, failed: 0, llmInvalid: 0 };
  const pairs = new Map<string, { trades: number; volumeUsd: number; moveSum: number; moves: number }>();
  const reasons = new Map<string, number>();
  // Seqs only compare within one lineage: track the newest receipt's epoch.
  const stateEpoch = [...mine].reverse().find((r) => r.stateEpoch)?.stateEpoch ?? null;
  let lastSeq = 0;
  let firstTradeAt: number | null = null;
  let lastTradeAt: number | null = null;

  mine.forEach((r, i) => {
    if (stateEpoch && r.stateEpoch === stateEpoch && r.stateSeq !== undefined) lastSeq = Math.max(lastSeq, r.stateSeq);
    if (receiptTraded(r) && r.proposal) {
      lifetime.trades++;
      firstTradeAt ??= r.at;
      lastTradeAt = r.at;
      const key = `${r.proposal.fromAsset}->${r.proposal.toAsset}`;
      const p = pairs.get(key) ?? { trades: 0, volumeUsd: 0, moveSum: 0, moves: 0 };
      p.trades++;
      p.volumeUsd += r.quote?.amountInUsd ?? r.proposal.amountUsd;
      const next = mine[i + 1];
      if (next && r.portfolioValueUsd > 0 && next.portfolioValueUsd > 0) {
        p.moveSum += ((next.portfolioValueUsd - r.portfolioValueUsd) / r.portfolioValueUsd) * 100;
        p.moves++;
      }
      pairs.set(key, p);
      return;
    }
    switch (r.status) {
      case "hold":
        lifetime.holds++;
        break;
      case "blocked": {
        lifetime.blocked++;
        const reason = r.guardrail?.violations[0]?.rule ?? "unknown";
        reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
        break;
      }
      case "rejected":
        lifetime.rejected++;
        break;
      case "expired":
        lifetime.expired++;
        break;
      case "failed":
        lifetime.failed++;
        break;
      case "llm_invalid":
        lifetime.llmInvalid++;
        break;
    }
  });

  const lessons: MemoryDigest["lessons"] = [];
  const seen = new Set<string>();
  for (let i = mine.length - 1; i >= 0 && lessons.length < MEMORY_LESSON_LIMIT; i--) {
    const text = mine[i]!.decision?.memoryNote?.trim();
    if (!text) continue;
    const norm = text.toLowerCase().replace(/\s+/g, " ");
    if (seen.has(norm)) continue;
    seen.add(norm);
    lessons.push({ at: mine[i]!.at, text });
  }

  const byPair: MemoryDigest["byPair"] = {};
  for (const k of [...pairs.keys()].sort()) {
    const p = pairs.get(k)!;
    byPair[k] = { trades: p.trades, volumeUsd: round(p.volumeUsd), avgNextMovePct: p.moves ? round(p.moveSum / p.moves) : null, movesMeasured: p.moves };
  }

  return {
    v: 1,
    strategyId,
    asOf: now,
    stateEpoch,
    lastSeq,
    receiptsSeen: mine.length,
    lifetime,
    byPair,
    topBlockReasons: [...reasons.entries()]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .slice(0, BLOCK_REASON_LIMIT)
      .map(([reason, n]) => ({ reason, count: n })),
    firstTradeAt,
    lastTradeAt,
    lessons,
  };
}
