// NEAR: the mock ledger, Rhea on testnet, or 1Click + intents.near on mainnet.
//
// @deprecated since 2026-12-23. The app is Solana only and no longer offers NEAR wallets; this
// backend (CHAIN=near) and its adapters (near.ts, nearTx.ts, refTestnet.ts, tradingAccount.ts,
// withdraw.ts) stay, with their tests, so NEAR can come back later. Don't build on them.
import path from "node:path";
import { testnetReceivers } from "@shade/shared";
import type { AgentConfig } from "../config";
import type { EnclaveKeys } from "../enclave/keys";
import { LiveExecutor, MockExecutor } from "../adapters/execution";
import { LiveMarket, MockMarket } from "../adapters/market";
import { hasAccessKey } from "../adapters/near";
import { TxSigner } from "../adapters/nearTx";
import { RecoveryCheck, RefTestnetExecutor, RefTestnetMarket } from "../adapters/refTestnet";
import { MockActivator, TradingAccountActivator, tradingAccountResolver } from "../adapters/tradingAccount";
import { MockWithdrawer, TradingAccountWithdrawer } from "../adapters/withdraw";
import type { ChainBackend } from "./types";

export function nearBackend(cfg: AgentConfig, keys: EnclaveKeys): ChainBackend {
  const accessKeyCheck = cfg.accountKeyCheck === "rpc" ? (a: string, k: string) => hasAccessKey(cfg.nearRpcUrl, a, k) : null;
  if (cfg.market === "mock") {
    const m = new MockMarket(path.join(cfg.dataDir, "mock-ledger.json"));
    return {
      chain: "near",
      market: m,
      executor: new MockExecutor(m),
      activator: new MockActivator(),
      withdrawer: new MockWithdrawer(),
      hasAccessKey: accessKeyCheck,
      testnetReceivers: null,
      describe: "near: mock ledger",
    };
  }
  if (cfg.market === "testnet") {
    // NEAR Intents is not on testnet, so trade Rhea Finance directly, signing as each user's
    // funded trading account: the implicit account of the enclave's per-user trading key. One
    // signer for the executor and the activator, so the two never race on that key's nonce.
    const resolve = tradingAccountResolver((a) => keys.tradingKeyFor(a));
    const signer = new TxSigner(cfg.nearRpcUrl);
    const recovery = new RecoveryCheck(cfg);
    const market = new RefTestnetMarket(cfg, resolve, recovery);
    return {
      chain: "near",
      market,
      executor: new RefTestnetExecutor(cfg, market, resolve, signer, recovery),
      activator: new TradingAccountActivator(cfg, resolve, signer),
      withdrawer: new TradingAccountWithdrawer(cfg, resolve, signer),
      hasAccessKey: accessKeyCheck,
      testnetReceivers: testnetReceivers(cfg.refContract),
      describe: `near testnet: rhea=${cfg.refContract} pool=${cfg.refPoolId} rpc=${cfg.nearRpcUrl}`,
    };
  }
  const market = new LiveMarket(cfg);
  return {
    chain: "near",
    market,
    executor: new LiveExecutor(cfg, market),
    activator: new MockActivator(),
    withdrawer: new MockWithdrawer(),
    hasAccessKey: accessKeyCheck,
    testnetReceivers: null,
    describe: "near mainnet: 1click + intents.near",
  };
}
