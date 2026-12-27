"use client";
// A leverage agent's position, from the snapshot the enclave seals to this browser each run, and a
// Fund button that tops up the agent's wallet from the connected one in a single transaction.
//
// The agent's key signs for its wallet, so that wallet can't be connected at jup.ag, and Jupiter's
// site shows positions only for a wallet connected in the browser: this card is where to watch it.
import {
  DEFAULT_PERP_CONFIG,
  PERP_FEE_RESERVE_SOL,
  PERP_LOCAL_WALLET_CAP_USD,
  PERP_STOP_GRACE_MS,
  type PerpPositionSummary,
  ataAddress,
  perpLiqDistancePct,
  perpStopDistancePct,
} from "@shade/shared";
import { getTransferSolInstruction } from "@solana-program/system";
import { getCreateAssociatedTokenIdempotentInstruction, getTransferCheckedInstruction } from "@solana-program/token";
import { type Instruction, address, createNoopSigner } from "@solana/kit";
import { type ReactNode, useState } from "react";
import { useAction } from "@/lib/client/action";
import { pollKeys, useWalletHoldings } from "@/lib/client/hooks";
import { SOLANA_CLUSTER, SPL, sendInstructions, toBase } from "@/lib/client/solana";
import { PreviewNote } from "../game";
import { useApp } from "../Providers";
import { Button, Card, ErrorNote, InfoTip, Mono, Pill, ago, cx, fmtUnits } from "../ui";

/** SOL the Fund button sends unless changed: the reserve the wallet keeps for fees and rent, plus room for an open with its stop (about 0.007). */
const FUND_SOL_DEFAULT = 0.03;
/** More SOL than this in one funding is refused here, to catch a typo: the agent spends SOL only on fees and rent. */
const FUND_SOL_MAX = 0.1;
/** Jupiter Perps is on mainnet, so the link goes to mainnet whatever cluster this app is on. */
const explorer = (a: string) => `https://explorer.solana.com/address/${a}`;

const usd2 = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
const price = (n: number | null) => (n === null ? "—" : usd2(n));
const signedPct = (n: number) => `${n > 0 ? "+" : ""}${n.toFixed(1)}%`;
const days = (h: number) => (h % 24 === 0 ? `${h / 24}d` : `${h}h`);
const utc = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const signalWord = (s: number | null) => (s === 1 ? "long" : s === -1 ? "short" : s === 0 ? "flat" : "none yet");

/**
 * The Fund transaction, signed by `from`: SOL for the agent's fees and rent, then USDC into the
 * agent's token account, which is created first if missing (`from` pays its rent).
 */
export async function perpFundIxs(p: { from: string; to: string; usdcMint: string; usdc: number; sol: number }): Promise<Instruction[]> {
  const funder = createNoopSigner(address(p.from));
  const ixs: Instruction[] = [];
  if (p.sol > 0) ixs.push(getTransferSolInstruction({ source: funder, destination: address(p.to), amount: toBase("SOL", p.sol) }));
  if (p.usdc > 0) {
    const mint = address(p.usdcMint);
    const destination = await ataAddress(p.to, p.usdcMint);
    ixs.push(
      getCreateAssociatedTokenIdempotentInstruction({ payer: funder, ata: destination, owner: address(p.to), mint }),
      getTransferCheckedInstruction({ source: await ataAddress(p.from, p.usdcMint), mint, destination, authority: funder, amount: toBase("USDC", p.usdc), decimals: SPL.USDC.decimals }),
    );
  }
  if (!ixs.length) throw new Error("Nothing to send: enter a USDC or SOL amount.");
  return ixs;
}

export interface PerpPositionCardProps {
  /** The position as the agent's last run sealed it (StrategyHealth.perp.summary); null before its first run. */
  summary: PerpPositionSummary | null;
  /** The agent's perp wallet, public. Null falls back to summary.wallet. */
  wallet: string | null;
  /** mock: an in-memory market (PERP_VENUE=mock), sample data. jupiter: a real position on Jupiter Perps, mainnet. */
  venue: "mock" | "jupiter";
  /** The strategy's lookbacks in hours, to label the trend readings. Default: DEFAULT_PERP_CONFIG's. */
  lookbacksH?: readonly number[];
  /** The strategy's loss limit, percent under the first funded value. Default: DEFAULT_PERP_CONFIG's. */
  maxLossPct?: number;
  /** When the agent last evaluated the strategy (StrategyHealth.lastEvalAt). */
  checkedAt?: number | null;
}

export function PerpPositionCard({ summary, wallet, venue, lookbacksH = DEFAULT_PERP_CONFIG.lookbacksH, maxLossPct = DEFAULT_PERP_CONFIG.maxLossPct, checkedAt = null }: PerpPositionCardProps) {
  const addr = wallet ?? summary?.wallet ?? null;
  return (
    <Card title="Position">
      {venue === "mock" && <PreviewNote>Sample data: this agent trades an in-memory market (PERP_VENUE=mock). No real position exists.</PreviewNote>}
      {summary ? (
        <Position s={summary} lookbacksH={lookbacksH} maxLossPct={maxLossPct} checkedAt={checkedAt} />
      ) : (
        <p className="text-sm text-dim">
          {addr ? "The agent hasn't read the market yet. Its next run shows the position here." : "The agent hasn't run yet. Its first run shows the wallet to fund here."}
        </p>
      )}
      {addr && <AgentWallet address={addr} venue={venue} equityUsd={summary?.equityUsd ?? null} />}
    </Card>
  );
}

function Stat({ label, value, sub, hint }: { label: string; value: ReactNode; sub?: ReactNode; hint?: string }) {
  return (
    <div>
      <div className="flex items-center gap-1 text-xs text-faint">
        {label}
        {hint && <InfoTip label={label}>{hint}</InfoTip>}
      </div>
      <div className="font-mono text-sm tabular-nums">{value}</div>
      {sub && <div className="text-xs text-faint">{sub}</div>}
    </div>
  );
}

function Signed({ n }: { n: number }) {
  const v = Math.abs(n) < 0.005 ? 0 : n;
  return <span className={v > 0 ? "text-good" : v < 0 ? "text-bad" : undefined}>{`${v > 0 ? "+" : ""}${usd2(v)}`}</span>;
}

function Position({ s, lookbacksH, maxLossPct, checkedAt }: { s: PerpPositionSummary; lookbacksH: readonly number[]; maxLossPct: number; checkedAt: number | null }) {
  const open = s.side !== null;
  // Distances from the mark: how far the price has to move from here.
  const liqAway = open && s.liquidationPrice !== null && s.markPrice > 0 ? perpLiqDistancePct(s.markPrice, s.liquidationPrice) : null;
  const stopAway = s.side && s.markPrice > 0 ? perpStopDistancePct(s.markPrice, s.side, s.stopPrice) : null;
  const labels = s.readings.length === lookbacksH.length ? lookbacksH.map(days) : [];
  return (
    <>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <span className="font-pixel text-xs uppercase">{s.market}</span>
        {s.side ? (
          <Pill tone="accent">
            {s.side}
            {s.leverage !== null && ` ${s.leverage.toFixed(1)}x`}
          </Pill>
        ) : (
          <Pill tone="dim">Flat</Pill>
        )}
        {checkedAt !== null && <span className="ml-auto text-xs text-faint">checked {ago(checkedAt)}</span>}
      </div>
      {s.brief && <p className="mb-4 text-sm text-dim">{s.brief}</p>}
      <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
        <Stat label="Size" value={open ? usd2(s.sizeUsd) : "—"} />
        <Stat label="Collateral" value={open ? usd2(s.collateralUsd) : "—"} hint="Posted on the venue after the open's fees. A long holds it as SOL, a short as USDC." />
        <Stat label="Leverage" value={s.leverage !== null ? `${s.leverage.toFixed(2)}x` : "—"} />
        <Stat label="Equity" value={usd2(s.equityUsd)} hint={`USDC in the wallet, the position's value, and SOL above the ${PERP_FEE_RESERVE_SOL} SOL kept for fees and rent.`} />
        <Stat label="Entry" value={price(s.entryPrice)} />
        <Stat label="Mark" value={price(s.markPrice)} hint="The venue's oracle price, USD per SOL." />
        <Stat
          label="Liquidation"
          value={open ? price(s.liquidationPrice) : "—"}
          sub={liqAway !== null ? `${liqAway.toFixed(1)}% away` : undefined}
          hint="The venue's liquidation price. There all remaining collateral is taken, with no margin call. Borrow owed moves it closer over time."
        />
        <Stat
          label="Stop"
          value={!open ? "—" : s.stopPrice === null ? <span className="text-warn">None</span> : price(s.stopPrice)}
          sub={stopAway !== null ? `${stopAway.toFixed(1)}% away` : open && s.stopPrice !== null ? "price is past it" : undefined}
          hint={`The stop-loss order resting on the venue. It fires at the oracle price even while the agent is offline. A position left without one for ${PERP_STOP_GRACE_MS / 60_000} minutes is closed.`}
        />
        <Stat label="Unrealized P&L" value={open ? <Signed n={s.unrealizedPnlUsd} /> : "—"} hint="The open position at the mark, after the close fee and the borrow owed." />
        <Stat label="Realized P&L" value={<Signed n={s.realizedPnlUsd} />} hint="Closed positions, after fees and borrow." />
        <Stat label="Fees paid" value={usd2(s.feesPaidUsd)} />
        <Stat label="Borrow paid" value={usd2(s.borrowPaidUsd)} hint="Charged hourly on the full position size, and paid when the position closes." />
      </div>
      <div className="relative mt-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
        <span className="flex items-center gap-1 text-faint">
          Trend
          <InfoTip label="Trend readings">
            Each reading is the decision bar&apos;s close against the close that many hours earlier. The signal is how they agree, by the strategy&apos;s entry rule.
          </InfoTip>
        </span>
        {s.readings.length === 0 ? (
          <span className="text-faint">no reading yet</span>
        ) : (
          s.readings.map((r, i) => (
            <span key={i} className="font-mono">
              <span className="text-faint">{labels[i] ?? `#${i + 1}`}</span> <span className={r > 0 ? "text-good" : "text-bad"}>{signedPct(r * 100)}</span>
            </span>
          ))
        )}
        <span className="text-faint">
          → signal <span className="font-mono text-text">{signalWord(s.signal)}</span>
        </span>
        {s.btc && (
          <span className="flex items-center gap-1 font-mono">
            <span className="text-faint">BTC {days(s.btc.lookbackH)}</span> <span className={s.btc.ret > 0 ? "text-good" : "text-bad"}>{signedPct(s.btc.ret * 100)}</span>
            <InfoTip label="BTC filter">No new short while BTC&apos;s return over this window, read on the same bar, is up. An open short is left alone.</InfoTip>
          </span>
        )}
        {s.signalBarAt !== null && <span className="text-faint">read on the close of the {utc(s.signalBarAt)} bar</span>}
      </div>
      <LossLimit equity={s.equityUsd} start={s.startEquityUsd} maxLossPct={maxLossPct} />
    </>
  );
}

// The meter's fill carries severity; its track is a lighter step of the same colour.
const FILL = { dim: "bg-dim", warn: "bg-warn", bad: "bg-bad" } as const;
const TRACK = { dim: "bg-dim/20", warn: "bg-warn/20", bad: "bg-bad/20" } as const;

function LossLimit({ equity, start, maxLossPct }: { equity: number; start: number | null; maxLossPct: number }) {
  if (start === null || !(start > 0)) {
    return <p className="mt-4 text-xs text-faint">The {maxLossPct}% loss limit counts from the wallet&apos;s value when it is first funded.</p>;
  }
  const changePct = ((equity - start) / start) * 100;
  const lossPct = Math.max(0, -changePct);
  const used = Math.min(1, lossPct / maxLossPct);
  const tone = used >= 0.8 ? "bad" : used >= 0.5 ? "warn" : "dim";
  return (
    <div className="mt-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
        <span className="text-faint">Equity against first funding</span>
        <span className="font-mono">
          {usd2(equity)} <span className={changePct > 0 ? "text-good" : changePct < 0 ? "text-bad" : "text-dim"}>{signedPct(changePct)}</span>{" "}
          <span className="text-faint">of {usd2(start)}</span>
        </span>
      </div>
      <div
        role="meter"
        aria-label="Loss toward the stand-down limit"
        aria-valuemin={0}
        aria-valuemax={maxLossPct}
        aria-valuenow={Number(Math.min(lossPct, maxLossPct).toFixed(1))}
        aria-valuetext={`Down ${lossPct.toFixed(1)}% of a ${maxLossPct}% limit`}
        className={cx("mt-1.5 h-2 overflow-hidden rounded-full", TRACK[tone])}
      >
        <div className={cx("h-full rounded-full", FILL[tone])} style={{ width: `${(used * 100).toFixed(1)}%` }} />
      </div>
      <p className="mt-1 text-xs text-faint">
        {used >= 1
          ? `At the ${maxLossPct}% loss limit: the agent closes the position and stands down.`
          : `Stands down at ${usd2(start * (1 - maxLossPct / 100))}, ${maxLossPct}% under the first funded value: the agent closes the position and stops trading.`}
      </p>
    </div>
  );
}

function AgentWallet({ address: addr, venue, equityUsd }: { address: string; venue: "mock" | "jupiter"; equityUsd: number | null }) {
  const [copied, setCopied] = useState(false);
  const copy = () =>
    void navigator.clipboard?.writeText(addr).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      },
      () => {},
    );
  return (
    <div className="mt-4 space-y-3 border-t border-line pt-3 text-xs text-faint">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span>Agent wallet</span>
        <button type="button" onClick={copy} title="Copy the wallet address" className="flex min-w-0 items-center gap-1.5 text-dim hover:text-text">
          <Mono>{addr}</Mono>
          <span aria-hidden>{copied ? "✓" : "⧉"}</span>
        </button>
        {venue === "jupiter" && (
          <a href={explorer(addr)} target="_blank" rel="noopener noreferrer" className="text-accent underline">
            Explorer
          </a>
        )}
      </div>
      <p>
        The agent&apos;s key signs for this wallet: every open, stop and close. Jupiter&apos;s site shows positions only for a wallet connected in your browser, so it can&apos;t show this
        one: watch the position here{venue === "jupiter" && ", and every transaction on the explorer"}. The wallet and its position are public on chain; only the strategy is sealed.
      </p>
      <FundAgent to={addr} venue={venue} equityUsd={equityUsd} />
    </div>
  );
}

function FundAgent({ to, venue, equityUsd }: { to: string; venue: "mock" | "jupiter"; equityUsd: number | null }) {
  const usdcMint = SPL.USDC.mint;
  if (venue === "mock") return <p>Funding is off on the mock venue: its balances are simulated, so nothing sent to this address would be used.</p>;
  if (SOLANA_CLUSTER !== "mainnet-beta" || !usdcMint) {
    return <p className="text-warn">Jupiter Perps runs on mainnet and this app is on {SOLANA_CLUSTER}: funding needs NEXT_PUBLIC_SOLANA_CLUSTER=mainnet-beta.</p>;
  }
  return <FundForm to={to} usdcMint={usdcMint} equityUsd={equityUsd} />;
}

const input = "w-24 rounded-sm border border-line-bright bg-panel-2 px-2 py-1.5 font-mono text-sm text-text";

function FundForm({ to, usdcMint, equityUsd }: { to: string; usdcMint: string; equityUsd: number | null }) {
  const { accountId, requireWallet } = useApp();
  const holdings = useWalletHoldings();
  const { run, busy } = useAction();
  const [usdcText, setUsdcText] = useState("");
  const [solText, setSolText] = useState(String(FUND_SOL_DEFAULT));
  const [error, setError] = useState<string | null>(null);

  // The wallet may hold at most the cap, counted the way the agent counts equity.
  const headroom = Math.max(0, PERP_LOCAL_WALLET_CAP_USD - (equityUsd ?? 0));
  const usdc = usdcText.trim() === "" ? 0 : Number(usdcText);
  const sol = solText.trim() === "" ? 0 : Number(solText);
  const has = holdings.data?.amounts ?? null;
  const problems = [
    ...(!Number.isFinite(usdc) || usdc < 0 ? ["Enter a USDC amount, or leave it empty."] : []),
    ...(!Number.isFinite(sol) || sol < 0 ? ["Enter a SOL amount, or 0."] : []),
    ...(usdc > headroom + 1e-9
      ? [`At most ${usd2(headroom)} more USDC: the agent's wallet is capped at ${usd2(PERP_LOCAL_WALLET_CAP_USD)}${equityUsd !== null ? ` and holds ${usd2(equityUsd)}` : ""}.`]
      : []),
    ...(sol > FUND_SOL_MAX ? [`At most ${FUND_SOL_MAX} SOL at a time: the agent spends SOL only on fees and rent.`] : []),
    ...(has && usdc > has.USDC ? [`Your wallet has ${fmtUnits(has.USDC)} USDC.`] : []),
    ...(has && sol > has.SOL ? [`Your wallet has ${fmtUnits(has.SOL)} SOL.`] : []),
  ];

  const fund = () =>
    void run(
      "fund",
      async () => {
        setError(null);
        const w = await requireWallet();
        return sendInstructions(w, await perpFundIxs({ from: w.accountId, to, usdcMint, usdc, sol }));
      },
      {
        success: "Agent wallet funded",
        successBody: (sig) => `Signature ${sig.slice(0, 8)}… The card shows the new balance after the agent's next run.`,
        reload: accountId ? [pollKeys.walletHoldings(accountId)] : undefined,
        errorToast: false,
      },
    ).then((r) => {
      if (r && !r.ok && !r.cancelled) setError(r.error);
      if (r?.ok) setUsdcText("");
    });

  return (
    <div className="space-y-2">
      <div className="font-mono text-[11px] uppercase">Fund from your wallet</div>
      <div className="flex flex-wrap items-center gap-2">
        <label className="inline-flex items-center gap-1.5">
          <input aria-label="USDC to send" inputMode="decimal" placeholder="0.00" className={input} value={usdcText} onChange={(e) => setUsdcText(e.target.value)} />
          <span className="text-dim">USDC</span>
        </label>
        <button
          type="button"
          className="text-accent hover:underline"
          onClick={() => setUsdcText(String(Math.floor(Math.min(headroom, has?.USDC ?? headroom) * 100) / 100))}
        >
          Max
        </button>
        <label className="inline-flex items-center gap-1.5">
          <span className="text-dim">+</span>
          <input aria-label="SOL to send for fees and rent" inputMode="decimal" className={input} value={solText} onChange={(e) => setSolText(e.target.value)} />
          <span className="text-dim">SOL</span>
        </label>
        <Button loading={busy === "fund"} disabled={!!busy || problems.length > 0 || !(usdc > 0 || sol > 0)} onClick={fund}>
          Fund
        </Button>
      </div>
      <p className="text-warn">Funding links your wallet to the agent&apos;s on chain: anyone can see that this wallet funded it.</p>
      {problems.length > 0 && (
        <ul className="space-y-0.5 text-warn">
          {problems.map((p) => (
            <li key={p}>• {p}</li>
          ))}
        </ul>
      )}
      <ErrorNote error={error} />
      <p>
        One transaction, signed by your wallet. USDC up to {usd2(headroom)} more: the wallet is capped at {usd2(PERP_LOCAL_WALLET_CAP_USD)}, and the agent sizes from at most that whatever it
        holds. SOL pays the agent&apos;s fees and rent: it keeps {PERP_FEE_RESERVE_SOL} SOL, and an open with its stop locks about 0.007. The first funding also pays about 0.002 SOL of rent
        for the agent&apos;s USDC account.
        {has && ` You have ${fmtUnits(has.USDC)} USDC and ${fmtUnits(has.SOL)} SOL.`}
      </p>
    </div>
  );
}
