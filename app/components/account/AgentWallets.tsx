"use client";
// The agents' own trading wallets. The Leverage Trader and the LP agent don't trade from your
// vault: each signs for a wallet derived for it, public on chain. The agent seals the address in
// its snapshot; this reads what that wallet actually holds from the chain, so the balances are
// live on mainnet and match the explorer, and not the agent's last report. On a mock venue there
// is no real wallet to read, so the numbers are the agent's sample ones, marked as such (rule 4).
import { PERP_FEE_RESERVE_SOL, type PerpPositionSummary } from "@shade/shared";
import { useAddressHoldings } from "@/lib/client/hooks";
import { SOLANA_CLUSTER, explorerUrl, shownAssets } from "@/lib/client/solana";
import { PreviewNote } from "../game";
import { Mono, Pill, fmtUnits, usd } from "../ui";
import { MASK, type Snapshot } from "./Holdings";

export interface AgentWallet {
  /** Strategy id, for a stable key. */
  id: string;
  kind: "perp" | "lp";
  address: string;
  /** mock and paper are sample or virtual: nothing real sits on the wallet. */
  sample: boolean;
  /** Perp only: the agent's own equity figure (USDC, position value, SOL above the fee reserve). */
  perp: PerpPositionSummary | null;
}

/** Every wallet the agents reported in this snapshot, one per perp or LP strategy. */
export function agentWalletsOf(s: Snapshot | null | undefined): AgentWallet[] {
  if (!s || s.error) return [];
  const out: AgentWallet[] = [];
  for (const st of s.strategies) {
    if (st.perp) out.push({ id: st.id, kind: "perp", address: st.perp.wallet, sample: st.perp.venue === "mock", perp: st.perp.summary });
    else if (st.lp) out.push({ id: st.id, kind: "lp", address: st.lp.wallet, sample: st.lp.venue === "mock" || st.lp.venue === "paper", perp: null });
  }
  return out;
}

export function AgentWalletsBody({ wallets, hidden }: { wallets: AgentWallet[]; hidden: boolean }) {
  return (
    <div className="space-y-4" data-testid="agent-wallets">
      {SOLANA_CLUSTER !== "mainnet-beta" && wallets.some((w) => !w.sample) && (
        <PreviewNote>This app reads {SOLANA_CLUSTER}, but these agents trade on mainnet: the balances below are not theirs. Open the mainnet app to see them.</PreviewNote>
      )}
      <ul className="space-y-4">
        {wallets.map((w) => (
          <li key={w.id}>
            <WalletRow w={w} hidden={hidden} />
          </li>
        ))}
      </ul>
      <p className="text-xs text-faint">
        Each agent signs for its own wallet, separate from your vault and your wallet. The balances are read from the chain, so anyone can see them; only the strategy is sealed.
      </p>
    </div>
  );
}

function WalletRow({ w, hidden }: { w: AgentWallet; hidden: boolean }) {
  // A sample wallet's chain balance means nothing, so it is never read.
  const { data, error } = useAddressHoldings(w.sample ? null : w.address);
  const title = w.kind === "perp" ? "Leverage Trader" : "LP agent";
  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium">{title}</span>
        <Pill tone={w.sample ? "warn" : "good"}>{w.sample ? "sample data" : `${SOLANA_CLUSTER} · on chain`}</Pill>
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-3 text-xs text-faint">
        <Mono className="truncate text-dim">{w.address}</Mono>
        {!w.sample && (
          <a href={explorerUrl("address", w.address)} target="_blank" rel="noopener noreferrer" className="text-accent underline">
            Explorer
          </a>
        )}
      </div>
      {w.sample ? (
        <div className="mt-2 space-y-2">
          <PreviewNote>Sample data: this agent trades a mock market, so its wallet holds nothing real.</PreviewNote>
          {w.perp && <Equity usdValue={w.perp.equityUsd} hidden={hidden} />}
        </div>
      ) : !data ? (
        <p className="mt-2 text-sm text-dim">{error ? `Couldn't read this wallet: ${error}` : "Reading the wallet…"}</p>
      ) : (
        <>
          <ul className="mt-2 divide-y divide-line font-mono text-sm tabular-nums">
            {shownAssets(data.amounts).map((a) => (
              <li key={a} className="flex items-center justify-between py-1.5">
                <span className="text-dim">{a}</span>
                <span>{hidden ? MASK : fmtUnits(data.amounts[a])}</span>
              </li>
            ))}
          </ul>
          {w.perp && <Equity usdValue={w.perp.equityUsd} hidden={hidden} open={w.perp.side} />}
        </>
      )}
    </div>
  );
}

/** The perp agent's equity: USDC, the open position's value and the SOL above the fee reserve, as of its last run. */
function Equity({ usdValue, hidden, open }: { usdValue: number; hidden: boolean; open?: string | null }) {
  return (
    <p className="mt-2 text-xs text-faint">
      Equity {hidden ? MASK : usd(usdValue)} as of the agent&apos;s last run: USDC, {open ? `the open ${open} position` : "no open position"} and the SOL above the {PERP_FEE_RESERVE_SOL} SOL it keeps for fees and
      rent.
    </p>
  );
}
