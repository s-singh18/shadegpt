"use client";
// An LP strategy: provide liquidity to one allowed Orca or Meteora pool, by rules, inside hard
// limits. The strategy is sealed in this browser exactly like a trading strategy; our server gets
// ciphertext. The position itself is public on chain (anyone can see a wallet's positions).
import {
  LP_DEFAULT_UNREFUNDED_RENT_PCT,
  LP_LOCAL_WALLET_CAP_USD,
  LP_MAX_UNREFUNDED_RENT_PCT,
  LP_MAX_UNREFUNDED_RENT_SOL,
  LP_POOLS,
  LpConfig,
  dlmmMaxRangePct,
  StrategyPayload,
  aad,
  defaultLevers,
  fromB64,
  seal,
} from "@shade/shared";
import { useRouter } from "next/navigation";
import { useState } from "react";
import type { AgentListing } from "@/lib/catalog";
import { useAction } from "@/lib/client/action";
import { api } from "@/lib/client/api";
import { recordRevision } from "@/lib/client/memory";
import { type OpenedStrategy, pollKeys, useSnapshot } from "@/lib/client/hooks";
import { useApp } from "../Providers";
import { Button, Card, ErrorNote, Pill } from "../ui";
import { NumberInput, Row, Segmented } from "./LeverPanel";
import { BriefCard, watchFirstRun, watchPickup } from "./StrategyBuilder";

/**
 * Defaults from the 2026-12-26 backtests (docs/lp-strategy-research.md): provide while trailing
 * fees beat the estimated arbitrage loss (enter at 1.3, leave under 1.0, over 24 h), ±5% range,
 * recentre after an hour out of range, and swap back to the deposit's token mix on stepping out
 * (it cut the worst drawdown against holding from −17% to −4% in the tuning window).
 */
export const LP_DEFAULTS: LpConfig = {
  venue: "orca",
  pool: LP_POOLS[0]!.address,
  mode: "run",
  maxPositionUsd: LP_LOCAL_WALLET_CAP_USD,
  rangeWidthPct: 5,
  minRangeWidthPct: 2,
  gateEnter: 1.3,
  gateLeave: 1.0,
  gateLookbackH: 24,
  recentreWaitMin: 60,
  maxRebalancesPerDay: 4,
  maxSwapSlippageBps: 50,
  exitMix: "deposit",
};

const LP_EXAMPLE =
  "Provide SOL/USDC liquidity in a ±5% range only while fees beat the estimated arbitrage loss. Recentre after an hour out of range; step out when fees fall behind.";

/** The swap levers an LP strategy carries but doesn't use: autopilot, with the check interval the LP path reads. */
function lpLevers() {
  return { ...defaultLevers("conservative"), autonomy: "autopilot" as const, maxLifetimeTrades: 1000, evalIntervalMin: 5 };
}

export function LpStrategyForm({ existing, template }: { existing: OpenedStrategy | null; template: AgentListing | null }) {
  const { accountId, receiptKey, enclaveOk, enclavePubKey, enclave } = useApp();
  const router = useRouter();
  const { data: snap } = useSnapshot();
  const [name, setName] = useState(existing?.payload?.name ?? template?.name ?? "LP guard");
  const [thesis, setThesis] = useState(existing?.payload?.thesis ?? LP_EXAMPLE);
  const [lp, setLp] = useState<LpConfig>(existing?.payload?.lp ?? LP_DEFAULTS);
  const { run, busy } = useAction();
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof LpConfig>(k: K, v: LpConfig[K]) => setLp((c) => ({ ...c, [k]: v }));

  const check = LpConfig.safeParse(lp);
  const problems = [
    ...(thesis.trim().length < 10 ? ["Write a brief of at least 10 characters."] : []),
    ...(check.success ? [] : check.error.issues.map((i) => i.message)),
    ...(lp.maxPositionUsd > LP_LOCAL_WALLET_CAP_USD ? [`A local-wallet position is capped at $${LP_LOCAL_WALLET_CAP_USD}; the agent refuses anything larger.`] : []),
  ];
  const pool = LP_POOLS.find((p) => p.address === lp.pool) ?? LP_POOLS[0]!;
  // One Meteora position holds 70 bins: a wider range would be refused on every check.
  if (pool.venue === "meteora" && lp.rangeWidthPct > dlmmMaxRangePct(pool)) {
    problems.push(`On ${pool.name} the range can be at most ±${dlmmMaxRangePct(pool).toFixed(1)}% (70 bins of ${pool.binStep} bp).`);
  }
  const templateId = existing?.payload?.templateId ?? template?.id;

  async function save(next: LpConfig, label: string) {
    if (!accountId || !receiptKey || !enclavePubKey) return;
    setError(null);
    const id = existing?.id ?? crypto.randomUUID();
    const baselineAt = snap?.snapshot?.at ?? 0;
    const res = await run(
      label,
      async () => {
        const payload = StrategyPayload.parse({
          v: 1,
          strategyId: id,
          accountId,
          name: name.trim() || "LP agent",
          thesis: thesis.trim(),
          agentType: "financial",
          ...(templateId ? { templateId } : {}),
          levers: existing?.payload?.levers ?? lpLevers(),
          lp: next,
          receiptPubKey: receiptKey.publicKeyB64,
          createdAt: existing?.payload?.createdAt ?? Date.now(),
        });
        const a = aad.strategy(id, accountId);
        await api.saveStrategy({ id, envelope: seal(enclavePubKey, a, payload), userEnvelope: seal(fromB64(receiptKey.publicKeyB64), a, payload) });
        await recordRevision(accountId, id, { at: Date.now(), name: payload.name, thesis: payload.thesis, levers: payload.levers }).catch(() => {});
        setLp(next);
      },
      {
        reload: [pollKeys.strategies(accountId)],
        success: next.mode === "exit" ? "Exit sealed: the agent closes the position on its next run" : existing ? "Changes sealed" : "LP agent sealed and activated",
        errorToast: false,
        then: () => {
          if (existing) watchPickup(accountId, id, baselineAt);
          else {
            router.push(`/agents/${id}`);
            watchFirstRun(accountId, id);
          }
        },
      },
    );
    if (res && !res.ok && !res.cancelled) setError(res.error);
  }

  return (
    <div className="grid gap-6 lg:grid-cols-[1fr_22rem]">
      <div className="space-y-6">
        <BriefCard type="financial" name={name} setName={setName} brief={thesis} setBrief={setThesis} examples={[LP_EXAMPLE]} />
        <Card title="Pool and range">
          <Row label="Pool" hint="Only allowed pools; anything else is refused in code.">
            <select aria-label="Pool" className="rounded-sm border border-line-bright bg-panel-2 px-2 py-1.5 text-sm" value={lp.pool}
              onChange={(e) => {
                const next = LP_POOLS.find((p) => p.address === e.target.value);
                if (next) setLp((c) => ({ ...c, pool: next.address, venue: next.venue }));
              }}
            >
              {LP_POOLS.map((p) => (
                <option key={p.address} value={p.address}>
                  {p.venue === "orca" ? `Orca ${p.name}` : p.name}
                </option>
              ))}
            </select>
            {pool.note && <p className="mt-1.5 max-w-md text-xs text-dim">{pool.note}</p>}
          </Row>
          <Row label="Range" hint={`±% around the price, in ${pool.symbolB} per ${pool.symbolA}. Narrower earns more while in range and leaves it more often.`}>
            <NumberInput label="Range width" value={lp.rangeWidthPct} onChange={(v) => set("rangeWidthPct", v)} min={0.1} step={0.5} suffix="± %" />
          </Row>
          <Row label="Size from volatility" hint="Range = k × the trailing daily volatility, between the minimum and 4× the range above.">
            <Segmented
              label="Size from volatility"
              value={lp.sigmaK === undefined ? "fixed" : "sigma"}
              options={[
                { value: "fixed", label: "Fixed" },
                { value: "sigma", label: "k × σ" },
              ]}
              onChange={(v) => set("sigmaK", v === "sigma" ? 2 : undefined)}
            />
            {lp.sigmaK !== undefined && (
              <span className="ml-3">
                <NumberInput label="k" value={lp.sigmaK} onChange={(v) => set("sigmaK", v)} min={0.25} step={0.25} suffix="k" />
              </span>
            )}
          </Row>
          <Row label="Recentre after" hint="Minutes out of range before moving the range. Recentring at once lost the most in the backtests.">
            <NumberInput label="Recentre wait" value={lp.recentreWaitMin} onChange={(v) => set("recentreWaitMin", Math.round(v))} step={15} suffix="min" />
          </Row>
        </Card>
        <Card title="When to provide">
          <Row label="Enter at" hint="Open when trailing fees are at least this many times the estimated loss to arbitrage (LVR).">
            <NumberInput label="Gate enter" value={lp.gateEnter} onChange={(v) => set("gateEnter", v)} step={0.1} suffix="× LVR" />
          </Row>
          <Row label="Leave under" hint="Close when the ratio falls below this. In between, the agent keeps what it has.">
            <NumberInput label="Gate leave" value={lp.gateLeave} onChange={(v) => set("gateLeave", v)} step={0.1} suffix="× LVR" />
          </Row>
          <Row label="On stepping out" hint="After the agent closes because fees fell behind: swap back to the token mix your deposit would hold now, so the result against holding stops drifting while out of the market. An exit you ask for never swaps.">
            <Segmented
              label="On stepping out"
              value={lp.exitMix ?? "deposit"}
              options={[
                { value: "deposit", label: "Back to deposit mix" },
                { value: "keep", label: "Keep tokens as they are" },
              ]}
              onChange={(v) => set("exitMix", v)}
            />
          </Row>
          <Row label="Measured over">
            <Segmented
              label="Gate lookback"
              value={String(lp.gateLookbackH) as "6" | "24" | "72"}
              options={[
                { value: "6", label: "6 h" },
                { value: "24", label: "24 h" },
                { value: "72", label: "72 h" },
              ]}
              onChange={(v) => set("gateLookbackH", Number(v) as 6 | 24 | 72)}
            />
          </Row>
        </Card>
        <Card title="Levers (hard limits)">
          <Row label="Max position" hint={`USD. A local wallet is capped at $${LP_LOCAL_WALLET_CAP_USD} whatever this says.`}>
            <NumberInput label="Max position" value={lp.maxPositionUsd} onChange={(v) => set("maxPositionUsd", v)} min={1} step={5} suffix="USD" />
          </Row>
          <Row label="Narrowest range" hint="The guardrails refuse any range narrower than this.">
            <NumberInput label="Minimum range width" value={lp.minRangeWidthPct} onChange={(v) => set("minRangeWidthPct", v)} min={0.1} step={0.5} suffix="± %" />
          </Row>
          <Row label="Opens and rebalances" hint="Per UTC day.">
            <NumberInput label="Max rebalances per day" value={lp.maxRebalancesPerDay} onChange={(v) => set("maxRebalancesPerDay", Math.round(v))} min={1} suffix="per day" />
          </Row>
          <Row label="Swap price impact" hint="The most any swap (a rebalance's, or the one back to the deposit mix) may lose to price impact.">
            <NumberInput label="Max swap slippage" value={lp.maxSwapSlippageBps} onChange={(v) => set("maxSwapSlippageBps", Math.round(v))} min={1} step={5} suffix="bps" />
          </Row>
          <Row
            label="Rent never refunded"
            hint={`Opening where the pool has no accounts for the range yet (a new Meteora pool's bin arrays, about 0.052 SOL each) costs rent you never get back. The most an open may spend, as a share of the position: up to ${LP_MAX_UNREFUNDED_RENT_PCT}%, and never more than ${LP_MAX_UNREFUNDED_RENT_SOL} SOL. Only fees pay it back.`}
          >
            <NumberInput
              label="Max rent never refunded"
              value={lp.maxUnrefundedRentPct ?? LP_DEFAULT_UNREFUNDED_RENT_PCT}
              onChange={(v) => set("maxUnrefundedRentPct", v)}
              min={0}
              step={1}
              suffix="%"
            />
          </Row>
        </Card>
      </div>

      <aside className="space-y-6 lg:sticky lg:top-20 lg:self-start">
        <Card title={existing ? "Re-brief" : "Hire"}>
          <div className="space-y-3 text-sm">
            {enclaveOk ? (
              <Pill tone={enclave?.report.mode === "dev" ? "warn" : "good"}>Sealing to enclave kid {enclave?.report.kid.slice(0, 8)}</Pill>
            ) : (
              <Pill tone="bad">Enclave not verified: sealing disabled</Pill>
            )}
            {problems.length > 0 && (
              <ul className="space-y-1 text-xs text-warn">
                {problems.map((p) => (
                  <li key={p}>• {p}</li>
                ))}
              </ul>
            )}
            <ErrorNote error={error} />
            <Button className="w-full" loading={busy === "seal"} disabled={!enclaveOk || !receiptKey || problems.length > 0 || !!busy} onClick={() => void save({ ...lp, mode: existing?.payload?.lp?.mode ?? "run" }, "seal")}>
              {busy === "seal" ? "Sealing…" : existing ? "Re-seal & save" : "Hire & activate"}
            </Button>
            {existing?.payload?.lp && (
              <Button
                variant="danger"
                className="w-full"
                loading={busy === "exit"}
                disabled={!enclaveOk || !receiptKey || !!busy}
                onClick={() => void save({ ...existing.payload!.lp!, mode: existing.payload!.lp!.mode === "exit" ? "run" : "exit" }, "exit")}
              >
                {existing.payload.lp.mode === "exit" ? "Resume providing" : "Exit position"}
              </Button>
            )}
            <p className="text-xs text-faint">
              The strategy is encrypted in this browser; our server stores ciphertext. The position is public on chain: anyone can see an Orca position and the wallet that owns it.
            </p>
            <p className="text-xs text-faint">
              The agent opens, recentres and closes by these rules on its own. The limits are checked in code before every transaction and anything over them is refused.
            </p>
          </div>
        </Card>
      </aside>
    </div>
  );
}
