// A browser-only log of the briefs and levers the user has sealed for an agent. Kept so people can
// see how a strategy changed as they re-seal it. The server never receives it: it is written to the
// encrypted IndexedDB store next to the agent's long-term memory (lib/client/memory.ts).
import { z } from "zod";

export const Revision = z.object({
  at: z.number(),
  name: z.string(),
  thesis: z.string(),
  levers: z.record(z.string(), z.unknown()),
});
export type Revision = z.infer<typeof Revision>;

/** Keys whose value differs between two lever sets, in a stable order. */
export function changedLevers(prev: Revision["levers"] | null, next: Revision["levers"]): string[] {
  if (!prev) return [];
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
  return [...keys].filter((k) => JSON.stringify(prev[k]) !== JSON.stringify(next[k])).sort();
}

/** What changed since the previous revision, in words ("Brief", "Name", "Levers: maxTrades, ..."). */
export function describeChange(prev: Revision | null, next: Revision): string {
  if (!prev) return "Earliest recorded version";
  const parts: string[] = [];
  if (prev.name !== next.name) parts.push("Name");
  if (prev.thesis !== next.thesis) parts.push("Brief");
  const lv = changedLevers(prev.levers, next.levers);
  if (lv.length) parts.push(`Levers: ${lv.join(", ")}`);
  return parts.length ? parts.join(" · ") : "Re-sealed, no changes";
}
