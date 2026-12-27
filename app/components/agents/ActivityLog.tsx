"use client";
// One agent's private trade log: every evaluation, decrypted here. Each receipt carries the enclave
// measurement, the quote hash, and the model's signature when NEAR AI returned one.
//
// Most evaluations hold, so a flat list buries the trades. The log filters by outcome, pages, and
// folds a run of consecutive holds into a single expandable row.
import { useEffect, useMemo, useState } from "react";
import type { PerpReceipt } from "@shade/shared";
import { useApp } from "../Providers";
import { type ArchivedReceipt, LOG_CLEARED_EVENT, clearLog, logClearedKey, readLogCleared } from "@/lib/client/memory";
import { useReceipts } from "@/lib/client/hooks";
import { explorerUrl } from "@/lib/client/solana";

/** A Solana transaction signature (base58 of 64 bytes). Mock and simulated receipts carry other ids, which must not link. */
const SOLANA_SIG = /^[1-9A-HJ-NP-Za-km-z]{86,88}$/;
import { Beacon, Button, Card, Modal, FilterGroup, Heartbeat, InfoTip, Loading, Mono, Pager, Pill, ago, fmtUnits, useNow, usePaged, usd } from "../ui";
import { BUCKETS, type Bucket, TONE, inBucket } from "./receiptBuckets";

const PER_PAGE = 10;
/** How many recent evaluations the collapsed header's heartbeat strip shows. */
const PEEK_TICKS = 16;
/** Below this, a run of holds is cheaper to read as individual rows than as a fold. */
const RUN_MIN = 3;

type Row = { kind: "one"; r: ArchivedReceipt } | { kind: "run"; items: ArchivedReceipt[] };

/** A hold that may fold into a run: not one reporting a perp event (a close the chain made, not the agent). */
const foldable = (r: ArchivedReceipt) => r.status === "hold" && !r.perp?.event;

/** Folds adjacent holds into runs. `collapse` is off when the user asked to see holds. */
function toRows(receipts: ArchivedReceipt[], collapse: boolean): Row[] {
  if (!collapse) return receipts.map((r) => ({ kind: "one", r }));
  const rows: Row[] = [];
  for (let i = 0; i < receipts.length; ) {
    if (!foldable(receipts[i]!)) {
      rows.push({ kind: "one", r: receipts[i]! });
      i++;
      continue;
    }
    let j = i;
    while (j < receipts.length && foldable(receipts[j]!)) j++;
    const items = receipts.slice(i, j);
    if (items.length >= RUN_MIN) rows.push({ kind: "run", items });
    else for (const r of items) rows.push({ kind: "one", r });
    i = j;
  }
  return rows;
}

/** The first clause of the model's reasoning, so a collapsed run is scannable once expanded. */
function gist(text: string): string {
  const clause = text.split(/(?<=[.;])\s|\s[-–—]\s/)[0]!.trim();
  return clause.length > 90 ? `${clause.slice(0, 89)}…` : clause;
}

/** A trend reading (a fraction) as a signed percentage. */
const pct = (x: number) => `${x >= 0 ? "+" : "−"}${Math.abs(x * 100).toFixed(1)}%`;
const signedUsd = (x: number) => `${x >= 0 ? "+" : "−"}${usd(Math.abs(x))}`;

/** One line for a perp receipt: what happened to the position, or why the agent held. */
function perpLine(p: PerpReceipt): string {
  const pnl = p.pnlUsd !== null ? ` · P&L ${signedUsd(p.pnlUsd)}` : "";
  const what = `${p.side ?? ""} ${p.sizeUsd > 0 ? usd(p.sizeUsd) : ""}`.replace(/\s+/g, " ").trim();
  if (p.event === "stop_out") return `Stop hit · ${what}${pnl}`;
  if (p.event === "liquidated") return `Liquidated · ${what}${pnl}`;
  if (p.event === "closed_elsewhere") return `Closed outside the agent · ${what}${pnl}`;
  if (p.action === "HOLD") return gist(p.brief);
  if (p.action === "OPEN") return `Perp open ${what}${p.entryPrice !== null ? ` at ${fmtUnits(p.entryPrice)}` : ""}${p.stopPrice !== null ? ` · stop ${fmtUnits(p.stopPrice)}` : ""}`;
  if (p.action === "CLOSE") return `Perp close ${what}${pnl}`;
  return `Perp stop set${p.stopPrice !== null ? ` at ${fmtUnits(p.stopPrice)}` : ""}`;
}

export function ActivityLog({ strategyId }: { strategyId: string }) {
  const { accountId } = useApp();
  const { data: all } = useReceipts();
  const [bucket, setBucket] = useState<Bucket>("all");
  const key = logClearedKey(accountId, strategyId);
  const [clearedAt, setClearedAt] = useState(() => readLogCleared(key));
  // A restart elsewhere on the page clears this log too.
  useEffect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent<{ key: string; at: number }>).detail;
      if (d.key === key) setClearedAt(d.at);
    };
    window.addEventListener(LOG_CLEARED_EVENT, on);
    return () => window.removeEventListener(LOG_CLEARED_EVENT, on);
  }, [key]);
  const [confirming, setConfirming] = useState(false);

  const mine = useMemo(() => all?.filter((r) => r.strategyId === strategyId && r.at > clearedAt), [all, strategyId, clearedAt]);

  function onClear() {
    setClearedAt(clearLog(key));
    setPage(0);
    setConfirming(false);
  }
  // Counts come from the whole strategy's history, so they don't shift as you page.
  const counts = useMemo(() => {
    const base = Object.fromEntries(BUCKETS.map((b) => [b.value, 0])) as Record<Bucket, number>;
    for (const r of mine ?? []) {
      base.all++;
      for (const b of BUCKETS) if (b.value !== "all" && inBucket(r.status, b.value)) base[b.value]++;
    }
    return base;
  }, [mine]);

  const rows = useMemo(() => toRows((mine ?? []).filter((r) => inBucket(r.status, bucket)), bucket !== "holds"), [mine, bucket]);
  const { slice, pagerProps, setPage } = usePaged(rows, PER_PAGE);

  return (
    <Card
      id="activity"
      collapsible
      title="Encrypted activity log"
      action={
        <Button variant="ghost" disabled={!mine?.length} onClick={() => setConfirming(true)}>
          Clear
        </Button>
      }
      peek={mine && mine.length > 0 ? <ActivityPeek receipts={mine} /> : undefined}
      titleAside={
        <InfoTip label="What these entries are">
          <span className="block">
            One line per <strong className="text-text">evaluation</strong>, not per trade. A <strong className="text-text">hold</strong> means the agent ran:
            it priced your portfolio, checked your limits, gathered signals and asked the model, and was told not to trade. Holding is the normal
            outcome.
          </span>
          <span className="block">
            Every line is a sealed receipt, attested by the enclave that produced it, and decrypted here in your browser. Nothing in it reached the
            server in the clear.
          </span>
          <span className="block">
            How often a line appears is set by the <strong className="text-text">Evaluate every</strong> lever in{" "}
            <a href="#strategy" className="text-accent underline">
              Strategy
            </a>
            . Each one costs a model call, so a long interval means a shorter log.
          </span>
        </InfoTip>
      }
    >
      <Modal open={confirming} onClose={() => setConfirming(false)} title="Clear the activity log?">
        <div className="space-y-4 text-sm">
          <p className="text-dim">
            This empties the log below for this agent. New evaluations will appear as they happen. It only hides entries in this
            browser; the agent&apos;s memory is unchanged. To wipe that too, use Forget under Memory.
          </p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
            <Button onClick={onClear}>Clear log</Button>
          </div>
        </div>
      </Modal>
      {!mine ? (
        <Loading className="text-sm" />
      ) : mine.length === 0 ? (
        <p className="text-sm text-dim">No activity yet. The agent evaluates on a shared schedule.</p>
      ) : (
        <>
          <div className="mb-3">
            <FilterGroup
              label="Filter by outcome"
              value={bucket}
              onChange={(v) => {
                setBucket(v);
                setPage(0);
              }}
              options={BUCKETS.map((b) => ({ value: b.value, label: b.label, count: counts[b.value], tone: b.tone }))}
            />
          </div>
          {rows.length === 0 ? (
            <p className="text-sm text-dim">Nothing in this view.</p>
          ) : (
            <ul className="divide-y divide-line" data-testid="receipt-list">
              {slice.map((row) =>
                row.kind === "one" ? (
                  <li key={row.r.id} className="py-3 text-sm">
                    <ReceiptRow r={row.r} />
                  </li>
                ) : (
                  <li key={row.items[0]!.id} className="py-3 text-sm">
                    <details>
                      <summary className="flex cursor-pointer list-none flex-wrap items-center gap-2">
                        <Pill tone="dim">hold</Pill>
                        <span className="text-dim">{row.items.length} consecutive holds</span>
                        <span className="ml-auto text-xs text-faint">
                          {ago(row.items[row.items.length - 1]!.at)} → {ago(row.items[0]!.at)}
                        </span>
                      </summary>
                      <ul className="mt-2 divide-y divide-line border-l border-line pl-3">
                        {row.items.map((r) => (
                          <li key={r.id} className="py-2">
                            <ReceiptRow r={r} />
                          </li>
                        ))}
                      </ul>
                    </details>
                  </li>
                ),
              )}
            </ul>
          )}
          <Pager {...pagerProps} noun={bucket === "all" ? "entries" : BUCKETS.find((b) => b.value === bucket)!.label.toLowerCase()} />
        </>
      )}
    </Card>
  );
}

/** The collapsed header's live view: a heartbeat of recent outcomes and a light for the latest one. */
function ActivityPeek({ receipts }: { receipts: ArchivedReceipt[] }) {
  useNow(15_000); // keeps "2m ago" fresh while collapsed
  const latest = receipts[0]!;
  const ticks = receipts
    .slice(0, PEEK_TICKS)
    .reverse()
    .map((r) => ({ id: r.id, tone: TONE[r.status] }));
  const status = latest.status.replace("_", " ");
  return (
    <>
      <Heartbeat ticks={ticks} label={`Last ${ticks.length} evaluations, oldest to newest`} />
      <span className="whitespace-nowrap font-mono text-[11px] uppercase text-faint" title={`${receipts.length} entries in this log`}>
        <span className="text-text">{receipts.length.toLocaleString("en-US")}</span> logs
      </span>
      <span className="flex items-center gap-2 font-mono text-[11px] uppercase text-faint">
        <Beacon tone={TONE[latest.status] === "dim" ? "good" : TONE[latest.status]} flashKey={latest.id} label={`Latest: ${status}, ${ago(latest.at)}`} />
        <span className="whitespace-nowrap">{ago(latest.at)}</span>
      </span>
    </>
  );
}

function ReceiptRow({ r }: { r: ArchivedReceipt }) {
  return (
    <details>
      <summary className="flex cursor-pointer list-none flex-wrap items-center gap-2">
        <Pill tone={TONE[r.status]}>{r.status.replace("_", " ")}</Pill>
        {r.lp ? (
          <span className={r.lp.action === "HOLD" ? "text-dim" : undefined}>
            {r.lp.action === "HOLD" ? gist(r.lp.brief) : `LP ${r.lp.action.toLowerCase()}${r.lp.lowerPrice !== null && r.lp.upperPrice !== null ? ` ${fmtUnits(r.lp.lowerPrice)}–${fmtUnits(r.lp.upperPrice)}` : ""}${r.lp.valueUsd > 0 ? ` · ${usd(r.lp.valueUsd)}` : ""}`}
          </span>
        ) : r.perp ? (
          <span className={r.perp.action === "HOLD" && !r.perp.event ? "text-dim" : undefined}>{perpLine(r.perp)}</span>
        ) : r.proposal ? (
          <span>
            {usd(r.proposal.amountUsd)} {r.proposal.fromAsset} → {r.proposal.toAsset}
            {r.proposal.source !== "llm" && <span className="text-faint"> ({r.proposal.source.replace("_", " ")})</span>}
          </span>
        ) : r.decision ? (
          <span className="text-dim">
            {r.decision.action === "HOLD"
              ? r.decision.reasoning
                ? gist(r.decision.reasoning)
                : "Hold"
              : `${r.decision.fromAsset} → ${r.decision.toAsset}`}
          </span>
        ) : null}
        <span className="ml-auto text-xs text-faint">{ago(r.at)}</span>
      </summary>
      <div className="mt-3 space-y-2 rounded-sm border border-line bg-panel-2/50 p-3">
        {r.decision?.reasoning && <p className="text-dim">“{r.decision.reasoning}”</p>}
        {r.decision && r.decision.thesisConditionsMet.length > 0 && <p className="text-xs text-faint">Conditions met: {r.decision.thesisConditionsMet.join("; ")}</p>}
        {r.lp && r.lp.action !== "HOLD" && <p className="text-dim">{r.lp.brief}</p>}
        {r.lp && (
          <p className="text-xs text-faint">
            Price {fmtUnits(r.lp.price ?? 0)} · fees/LVR {r.lp.gateRatio === null ? "unavailable" : r.lp.gateRatio.toFixed(2)}
            {r.lp.feesCollectedUsd > 0 && ` · fees collected ${usd(r.lp.feesCollectedUsd)}`}
            {r.lp.costsUsd > 0 && ` · costs ${usd(r.lp.costsUsd)}`}
          </p>
        )}
        {r.lpViolations && r.lpViolations.length > 0 && (
          <ul className="text-xs text-bad">
            {r.lpViolations.map((v, i) => (
              <li key={i}>✗ {v.message}</li>
            ))}
          </ul>
        )}
        {r.lp && r.lp.signatures.length > 1 && (
          <p className="text-xs text-faint">
            Transactions:{" "}
            {r.lp.signatures.map((sig, i) => (
              <span key={sig}>
                {i > 0 && " · "}
                {SOLANA_SIG.test(sig) ? (
                  <a href={`https://explorer.solana.com/tx/${sig}`} target="_blank" rel="noopener noreferrer" className="text-accent underline">
                    <Mono>{sig.slice(0, 10)}…</Mono>
                  </a>
                ) : (
                  <Mono>{sig}</Mono>
                )}
              </span>
            ))}
          </p>
        )}
        {r.perp && (r.perp.action !== "HOLD" || r.perp.event) && <p className="text-dim">{r.perp.brief}</p>}
        {r.perp && (
          <p className="text-xs text-faint">
            {r.perp.price !== null && `Price ${fmtUnits(r.perp.price)} · `}
            trend {r.perp.readings.length ? r.perp.readings.map(pct).join(" / ") : "unavailable"} · signal {r.perp.signal === null ? "none" : r.perp.signal > 0 ? "long" : r.perp.signal < 0 ? "short" : "flat"}
            {r.perp.btc && ` · BTC ${r.perp.btc.lookbackH % 24 === 0 ? `${r.perp.btc.lookbackH / 24}d` : `${r.perp.btc.lookbackH}h`} ${pct(r.perp.btc.ret)}`}
            {r.perp.liquidationPrice !== null && ` · liquidation ${fmtUnits(r.perp.liquidationPrice)}`}
            {r.perp.feesUsd > 0 && ` · fees ${usd(r.perp.feesUsd)}`}
            {r.perp.borrowUsd > 0 && ` · borrow ${usd(r.perp.borrowUsd)}`}
          </p>
        )}
        {r.perpViolations && r.perpViolations.length > 0 && (
          <ul className="text-xs text-bad">
            {r.perpViolations.map((v, i) => (
              <li key={i}>✗ {v.message}</li>
            ))}
          </ul>
        )}
        {r.perp && r.perp.signatures.length > 1 && (
          <p className="text-xs text-faint">
            Transactions:{" "}
            {r.perp.signatures.map((sig, i) => (
              <span key={sig}>
                {i > 0 && " · "}
                {SOLANA_SIG.test(sig) ? (
                  <a href={`https://explorer.solana.com/tx/${sig}`} target="_blank" rel="noopener noreferrer" className="text-accent underline">
                    <Mono>{sig.slice(0, 10)}…</Mono>
                  </a>
                ) : (
                  <Mono>{sig}</Mono>
                )}
              </span>
            ))}
          </p>
        )}
        {r.note && !(r.lp && r.lp.action === "HOLD") && !(r.perp && r.perp.action === "HOLD" && !r.perp.event) && <p className="text-xs">{r.note}</p>}
        {r.guardrail && !r.guardrail.ok && (
          <ul className="text-xs text-bad">
            {r.guardrail.violations.map((v, i) => (
              <li key={i}>✗ {v.message}</li>
            ))}
          </ul>
        )}
        {r.quote && (
          <p className="text-xs text-faint">
            Quote ({r.quote.provider}): {usd(r.quote.amountInUsd)} → {usd(r.quote.amountOutUsd)} · impact {r.quote.priceImpactBps.toFixed(0)} bps · tolerance{" "}
            {r.quote.slippageToleranceBps} bps
          </p>
        )}
        {r.signals.length > 0 && (
          <p className="text-xs text-faint">
            Signals:{" "}
            {r.signals.map((s) => `${s.source}${s.ok ? ` ${Object.entries(s.values).map(([k, v]) => `${k}=${typeof v === "number" ? fmtUnits(v) : v}`).join(", ")}` : " unavailable"}`).join(" · ")}
            {r.signals.some((s) => s.sample) && <> <Pill tone="warn">sample data — not a live feed</Pill></>}
          </p>
        )}
        <div className="grid gap-1 border-t border-line pt-2 text-xs">
          <div>
            <span className="text-faint">Enclave ({r.attestation.mode}) measurement </span>
            <Mono>{r.attestation.measurementHash.slice(0, 32)}…</Mono>
          </div>
          <div>
            <span className="text-faint">Attestation quote hash </span>
            <Mono>{r.attestationHash.slice(0, 32)}…</Mono>
          </div>
          {r.attestation.llm && (
            <div>
              <span className="text-faint">Model </span>
              <Mono>{r.attestation.llm.modelId}</Mono>
              {r.attestation.llm.signature ? (
                <>
                  <span className="text-faint"> · signed by </span>
                  <Mono>{r.attestation.llm.signingAddress}</Mono>
                </>
              ) : r.attestation.llm.provider === "local" ? (
                <span className="text-faint"> · local dev model, not in a TEE and not attested</span>
              ) : (
                <span className="text-faint"> · no inference signature</span>
              )}
            </div>
          )}
          {/* Only on the NEAR AI E2EE path: the prompt was encrypted to a key bound to the model's
              own attestation quote, so the gateway never saw it. Phala E2EE ends at the gateway, so
              it is described separately below. */}
          {r.attestation.llm?.encrypted && r.attestation.llm.provider !== "phala" && (
            <div>
              <span className="text-faint">Prompt encrypted to </span>
              <Mono>{r.attestation.llm.modelPubKey ? `${r.attestation.llm.modelPubKey.slice(0, 16)}…` : "attested model key"}</Mono>
              {r.attestation.llm.responseVerified ? (
                <span className="text-faint">
                  {" · receipt verified"}
                  {r.attestation.llm.signatureKind ? ` (${r.attestation.llm.signatureKind}` : ""}
                  {r.attestation.llm.signatureKind && r.attestation.llm.tcbStatus ? `, ${r.attestation.llm.tcbStatus}` : ""}
                  {r.attestation.llm.signatureKind ? ")" : ""}
                </span>
              ) : (
                <span className="text-faint"> · receipt unverified</span>
              )}
            </div>
          )}
          {/* Phala: the prompt went over TLS pinned to the attested gateway's keyset, and with
              PHALA_E2EE also field-encrypted to that gateway's attested key. Either way the gateway
              TEE decrypts it and forwards it to the model's TEE over a verified upstream session. A
              response whose receipt did not verify was never acted on. */}
          {r.attestation.llm?.provider === "phala" && (
            <div>
              <span className="text-faint">
                {r.attestation.llm.encrypted
                  ? `Prompt encrypted (E2EE v${r.attestation.llm.e2eeVersion ?? "?"}) to attested gateway `
                  : "Sent over TLS pinned to attested gateway "}
              </span>
              <Mono>{r.attestation.llm.keysetDigest ? `${r.attestation.llm.keysetDigest.slice(0, 23)}…` : "keyset"}</Mono>
              {r.attestation.llm.responseVerified ? (
                <span className="text-faint">
                  {" · receipt verified"}
                  {r.attestation.llm.upstreamVerified ? " · upstream TEE verified" : ""}
                  {r.attestation.llm.tcbStatus ? ` (${r.attestation.llm.tcbStatus})` : ""}
                </span>
              ) : (
                <span className="text-faint"> · receipt unverified, not acted on</span>
              )}
            </div>
          )}
          {r.intentHash && (
            <div>
              <span className="text-faint">Transaction </span>
              {/* A real Solana signature links to the explorer; a mock or simulated id does not. */}
              {SOLANA_SIG.test(r.intentHash) ? (
                <a href={explorerUrl("tx", r.intentHash)} target="_blank" rel="noopener noreferrer" className="text-accent underline">
                  <Mono>{r.intentHash}</Mono>
                </a>
              ) : (
                <Mono>{r.intentHash}</Mono>
              )}
            </div>
          )}
        </div>
      </div>
    </details>
  );
}
