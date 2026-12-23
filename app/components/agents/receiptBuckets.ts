// How the receipt statuses group for display, shared by the activity log and the memory card so
// a status reads the same tone and sits in the same bucket in both.
import type { ReceiptStatus } from "@shade/shared";
import type { Tone } from "../ui";

export const TONE: Record<ReceiptStatus, Tone> = {
  hold: "dim",
  blocked: "bad",
  pending_approval: "accent",
  rejected: "dim",
  expired: "dim",
  simulated: "good",
  submitted: "good",
  failed: "bad",
  paused_drawdown: "warn",
  paused_idle: "warn",
  paused_complete: "warn",
  paused_blocked: "warn",
  paused_failing: "warn",
  llm_invalid: "warn",
  error: "warn",
};

/** `all` is every status; the rest partition the statuses. */
export type Bucket = "all" | "trades" | "holds" | "blocked" | "approvals" | "failed";

export const BUCKETS: { value: Bucket; label: string; tone: Tone; statuses: ReceiptStatus[] }[] = [
  { value: "all", label: "All", tone: "dim", statuses: [] },
  { value: "trades", label: "Trades", tone: "good", statuses: ["submitted", "simulated"] },
  { value: "holds", label: "Holds", tone: "dim", statuses: ["hold"] },
  { value: "blocked", label: "Blocked", tone: "bad", statuses: ["blocked", "paused_drawdown", "paused_idle", "paused_complete", "paused_blocked", "paused_failing"] },
  { value: "approvals", label: "Approvals", tone: "accent", statuses: ["pending_approval", "rejected", "expired"] },
  { value: "failed", label: "Failed", tone: "warn", statuses: ["failed", "error", "llm_invalid"] },
];

const BY_STATUS = new Map<ReceiptStatus, Bucket>(BUCKETS.flatMap((b) => b.statuses.map((s) => [s, b.value] as const)));

export function bucketOf(status: ReceiptStatus): Bucket {
  return BY_STATUS.get(status) ?? "failed";
}

export function inBucket(status: ReceiptStatus, bucket: Bucket): boolean {
  return bucket === "all" || bucketOf(status) === bucket;
}
