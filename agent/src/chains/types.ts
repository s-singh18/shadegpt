// What the tick loop needs from a chain: where balances, prices and quotes come from, how a trade is
// executed, and the account-model hooks (activation, withdrawal, approval key checks). One backend
// per deployment, picked by CHAIN; everything above this (guardrails, envelopes, inference,
// receipts) is chain-agnostic.
import type { Chain } from "@shade/shared";
import type { Executor } from "../adapters/execution";
import type { Market } from "../adapters/market";
import type { Activator } from "../adapters/tradingAccount";
import type { Withdrawer } from "../adapters/withdraw";
import type { LpDeps } from "../lp/evaluate";
import type { PerpDeps } from "../perp/evaluate";
import type { LiquidationKeeper } from "../adapters/perpKeeper";
import type { DepositSource } from "../creditsDesk";

export interface ChainBackend {
  chain: Chain;
  market: Market;
  executor: Executor;
  activator: Activator;
  withdrawer: Withdrawer;
  /** On-chain check that an approval's signing key belongs to the account. null = not needed or skipped. */
  hasAccessKey: ((accountId: string, publicKey: string) => Promise<boolean>) | null;
  /** NEAR testnet only: contracts needing a scoped agent key. */
  testnetReceivers: string[] | null;
  /** shade_pool's epoch keeper (MARKET=shadepool with POOL_KEEPER=1), run once per tick. */
  keeper?: { tick(): Promise<string> } | null;
  /** shade_pool's perps liquidation keeper (MARKET=shadepool with PERP_KEEPER=1), on its own short loop. */
  perpKeeper?: LiquidationKeeper | null;
  /** LP strategies (Solana): the venue, the pool stats and the custody mode. */
  lp?: LpDeps | null;
  /** Perp strategies (Solana): the venue, the hourly candles and the custody mode. */
  perp?: PerpDeps | null;
  /** Where pool deposits can be checked, for the AI allowance (MARKET=shadepool). */
  deposits?: DepositSource | null;
  /** One line for the boot log. */
  describe: string;
}
