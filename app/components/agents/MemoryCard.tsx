"use client";
// The agent's long-term memory, as this browser holds it. Built from the agent's own receipts,
// archived in IndexedDB. A compact digest of it is sealed to the enclave so the agent can learn
// from its history; the server never sees the contents.
import { buildDigest } from "@shade/shared";
import { useEffect, useMemo, useState } from "react";
import { useApp } from "../Providers";
import { useReceipts } from "@/lib/client/hooks";
import { type ArchivedReceipt, forgetStrategy, knownForgetBefore, memoryReceipts } from "@/lib/client/memory";
import { Button, Card, ErrorNote, InfoTip, Modal, Pager, Pill, ago, usePaged } from "../ui";
import { TONE } from "./receiptBuckets";

export function MemoryCard({ strategyId }: { strategyId: string }) {
  const { accountId } = useApp();
  const { data: receipts, reload } = useReceipts();
  const [mine, setMine] = useState<ArchivedReceipt[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);

  useEffect(() => {
    if (!accountId || !receipts) return;
    let live = true;
    memoryReceipts(accountId, strategyId, receipts)
      .then((r) => live && setMine(r))
      .catch(() => {
        // The cutoff lives in IndexedDB, which is what just failed; fall back to the cached one.
        const before = knownForgetBefore(accountId, strategyId);
        if (live) setMine(receipts.filter((r) => r.strategyId === strategyId && r.at > before));
      });
    return () => {
      live = false;
    };
  }, [accountId, strategyId, receipts]);

  const digest = useMemo(() => (mine ? buildDigest(strategyId, mine, 0) : null), [mine, strategyId]);
  // MEMORY_LESSON_LIMIT caps lessons at 8, so this is at most two pages.
  const lessons = usePaged(digest?.lessons ?? [], 4);
  const raw = usePaged(mine ?? [], 10);

  async function forget() {
    if (!accountId) return;
    setBusy(true);
    setError(null);
    try {
      await forgetStrategy(accountId, strategyId);
      setConfirming(false);
      await reload();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      id="memory"
      collapsible
      title="Memory"
      titleAside={
        <InfoTip label="Where this memory lives" side="top">
          <span className="block">
            Long-term memory is stored only in this browser, encrypted, and the agent gets a sealed summary of it. Clearing site
            data or switching devices loses history older than 7 days. The agent also keeps its own short-term checkpoint inside
            the enclave; Forget clears both.
          </span>
        </InfoTip>
      }
      action={
        <Button variant="ghost" disabled={busy || !digest?.receiptsSeen} onClick={() => setConfirming(true)}>
          Forget
        </Button>
      }
    >
      <Modal open={confirming} onClose={() => !busy && setConfirming(false)} title="Forget this agent's memory?">
        <div className="space-y-4 text-sm">
          <p className="text-dim">
            This clears <span className="text-text">both</span> of the agent&apos;s memories. It cannot be undone, and nothing is
            backed up.
          </p>
          <dl className="space-y-3">
            <div>
              <dt className="font-mono text-[11px] uppercase text-faint">Long-term · this browser</dt>
              <dd className="text-dim">
                Every archived receipt for this agent, its lifetime counts, the reasons it was blocked, and the lessons it wrote
                itself. The sealed copy on the server goes too.
              </dd>
            </div>
            <div>
              <dt className="font-mono text-[11px] uppercase text-faint">Short-term · the enclave</dt>
              <dd className="text-dim">
                The agent&apos;s own checkpoint: its log of executed swaps, its lifetime trade count, the recent proposals that
                were blocked, and its notes to itself. It starts the next evaluation with none of this.
              </dd>
            </div>
          </dl>
          <p className="text-warn">
            A thesis that counts trades — &ldquo;swap five times&rdquo;, &ldquo;at most three a day&rdquo; — starts over from
            zero, so the agent may repeat trades it has already made. Your funds, strategy and levers are untouched.
          </p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" onClick={() => setConfirming(false)} disabled={busy}>
              Cancel
            </Button>
            <Button onClick={() => void forget()} disabled={busy}>
              {busy ? "Forgetting…" : "Forget both memories"}
            </Button>
          </div>
          <ErrorNote error={error} />
        </div>
      </Modal>
      <ErrorNote error={error} />
      {!digest ? (
        <p className="text-sm text-dim">Loading…</p>
      ) : digest.receiptsSeen === 0 ? (
        <p className="text-sm text-dim">Nothing remembered yet.</p>
      ) : (
        <div className="space-y-3 text-sm" data-testid="agent-memory">
          <div className="flex flex-wrap gap-2">
            <Pill tone="good">{digest.lifetime.trades} trades</Pill>
            <Pill>{digest.lifetime.holds} holds</Pill>
            {digest.lifetime.blocked > 0 && <Pill tone="bad">{digest.lifetime.blocked} blocked</Pill>}
            {digest.lifetime.rejected > 0 && <Pill>{digest.lifetime.rejected} rejected</Pill>}
            {digest.lifetime.expired > 0 && <Pill>{digest.lifetime.expired} expired</Pill>}
            <Pill tone="dim">{digest.receiptsSeen} evaluations</Pill>
          </div>
          {digest.topBlockReasons.length > 0 && (
            <p className="text-dim">
              Most often blocked by: {digest.topBlockReasons.map((r) => `${r.reason.replace(/_/g, " ")} (${r.count})`).join(", ")}
            </p>
          )}
          {digest.lessons.length > 0 && (
            <div>
              <h3 className="mb-1 font-mono text-[11px] uppercase text-faint">Lessons the agent wrote itself</h3>
              <ul className="space-y-1">
                {lessons.slice.map((l) => (
                  <li key={l.at} className="flex gap-2">
                    <span aria-hidden className="text-coin">▸</span>
                    <span className="min-w-0 flex-1">{l.text}</span>
                    <span className="shrink-0 font-mono text-xs text-faint">{ago(l.at)}</span>
                  </li>
                ))}
              </ul>
              <Pager {...lessons.pagerProps} noun="lessons" />
            </div>
          )}
          {mine && mine.length > 0 && (
            <Card flat collapsible defaultOpen={false} title="What this digest was built from">
              <ul className="divide-y divide-line text-sm">
                {raw.slice.map((r) => (
                  <li key={r.id} className="flex flex-wrap items-center gap-2 py-2">
                    <Pill tone={TONE[r.status]}>{r.status.replace("_", " ")}</Pill>
                    <span className="min-w-0 text-dim">
                      {r.proposal ? `${r.proposal.fromAsset} → ${r.proposal.toAsset}` : r.decision?.action === "SWAP" ? `${r.decision.fromAsset} → ${r.decision.toAsset}` : "Hold"}
                    </span>
                    {r.decision?.memoryNote && (
                      <span className="min-w-0 flex-1 text-xs text-coin">
                        <span aria-hidden>▸</span> {r.decision.memoryNote}
                      </span>
                    )}
                    <span className="ml-auto shrink-0 font-mono text-xs text-faint">{ago(r.at)}</span>
                  </li>
                ))}
              </ul>
              <Pager {...raw.pagerProps} noun="receipts" />
            </Card>
          )}
        </div>
      )}
    </Card>
  );
}
