/**
 * The perp wallet of an account (dev custody: ATTESTATION=dev only).
 *
 *   cd agent && npx tsx --env-file-if-exists=.env scripts/perp-wallet.ts <ownerAddress>                 # address, balances, position
 *   cd agent && npx tsx --env-file-if-exists=.env scripts/perp-wallet.ts <ownerAddress> --sweep         # close and send everything back
 *   cd agent && npx tsx --env-file-if-exists=.env scripts/perp-wallet.ts <ownerAddress> --day0 [long|short] [--leverage 1.2]
 *
 * --sweep closes any SOL-PERP position (back to USDC), then sends all the USDC and all the SOL to the
 * owner's address and closes the wallet's token accounts (their rent goes to the owner too). The
 * destination is always the owner the wallet belongs to: there is no way to name another.
 *
 * --day0 is the scripted first trade (docs/perp-agent-local-run.md): $10 of collateral, Jupiter's
 * minimum, on the day's signal side (long when flat) or the side named, with the default stop. It
 * trades at the default 2x unless --leverage gives the strategy's own (1.1 to 5, as the strategy
 * form allows): on a small wallet, $10 at 2x can risk more than the 5% budget at a wide stop. It
 * opens, waits for the fill, reads the position back, closes it and prints what the round trip
 * cost. It goes through the same quote, limits (validatePerpAction) and pre-signing checks as the
 * agent.
 *
 * With EXECUTION_ENABLED=0 every step is checked and simulated, not sent. Reads the same dev root key
 * as the agent (agent/data/dev-root.key), so run it on the machine that runs the agent.
 */
import {
  DEFAULT_PERP_CONFIG,
  PERP_MIN_COLLATERAL_USD,
  PerpConfig,
  type PerpAction,
  type PerpSide,
  ataAddress,
  isSolanaAddress,
  perpDailySigma,
  perpDecisionBarIndex,
  perpRoundTripCostPct,
  perpSideOf,
  perpStopPct,
  perpStopPrice,
  perpTrendReadings,
  perpTrendSignal,
  validatePerpAction,
} from "@shade/shared";
import { getCloseAccountInstruction, getCreateAssociatedTokenIdempotentInstruction, getTransferCheckedInstruction } from "@solana-program/token";
import {
  type Instruction,
  type KeyPairSigner,
  address,
  appendTransactionMessageInstructions,
  createKeyPairSignerFromPrivateKeyBytes,
  createSolanaRpc,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} from "@solana/kit";
import { BinanceCandles, PERP_CANDLES_NEEDED } from "../src/adapters/candles";
import { JupiterPerpsVenue } from "../src/adapters/jupiterPerps";
import { rpcOwnedAccountReader } from "../src/adapters/priceSource";
import { PythUsdOracle, type UsdOracle } from "../src/adapters/usdOracle";
import { readConfig } from "../src/config";
import { loadKeys } from "../src/enclave/keys";

const SYSTEM_PROGRAM = address("11111111111111111111111111111111");
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const NATIVE_MINT = "So11111111111111111111111111111111111111112";
const MARKET = "SOL-PERP";
const usd = (n: number) => `$${n.toFixed(2)}`;

async function main() {
  const owner = process.argv[2];
  const sweep = process.argv.includes("--sweep");
  const day0 = process.argv.includes("--day0");
  const usage = "usage: perp-wallet.ts <ownerAddress> [--sweep | --day0 [long|short] [--leverage <1.1 to 5>]]";
  if (!owner || !isSolanaAddress(owner) || (sweep && day0)) throw new Error(usage);
  const levAt = process.argv.indexOf("--leverage");
  if (levAt > 0 && !day0) throw new Error(`--leverage goes with --day0. ${usage}`);
  // The strategy's leverage, checked against the same bounds the strategy form and the agent use.
  const lev = levAt > 0 ? PerpConfig.shape.leverage.safeParse(Number(process.argv[levAt + 1])) : null;
  if (lev && !lev.success) throw new Error(`--leverage takes a number from 1.1 to 5 (got "${process.argv[levAt + 1] ?? ""}"). ${usage}`);
  const day0Config: PerpConfig = lev?.success ? { ...DEFAULT_PERP_CONFIG, leverage: lev.data } : DEFAULT_PERP_CONFIG;
  const cfg = readConfig({ ...process.env, PERP_SIMULATE_AS: "" });
  if (cfg.attestation !== "dev") throw new Error("the perp wallet is a dev-custody wallet: ATTESTATION=dev only");
  if (cfg.solana.cluster !== "mainnet-beta") throw new Error("set SOLANA_CLUSTER=mainnet-beta and a mainnet SOLANA_RPC_URL");
  const keys = await loadKeys(cfg);
  const k = keys.solanaPerpWalletFor(owner);
  const venue = new JupiterPerpsVenue({ rpcUrl: cfg.solana.rpcUrl, executionEnabled: cfg.executionEnabled, simulateAs: null });
  console.log(`owner       ${owner}`);
  console.log(`perp wallet ${k.publicKey}   (fund this address; only this agent's dev root key can sign for it)`);
  console.log(`execution   ${cfg.executionEnabled ? "LIVE" : "off: every step is checked and simulated"}`);

  const show = async () => {
    const [m, bal, positions] = await Promise.all([venue.market(MARKET), venue.balances(k.publicKey), venue.positions(k.publicKey, MARKET)]);
    console.log(`\nSOL ${m.price.toFixed(3)}; borrow ${m.borrowPctPerHour.long}%/h long, ${m.borrowPctPerHour.short}%/h short`);
    console.log(`wallet: ${bal.usdc.toFixed(6)} USDC, ${bal.sol.toFixed(6)} SOL`);
    for (const p of positions) {
      console.log(`position ${p.address}: ${p.side} ${usd(p.sizeUsd)} on ${usd(p.collateralUsd)}, entry ${p.entryPrice}, liquidation ${p.liquidationPrice}, stop ${p.stop ? p.stop.price : "NONE"}, P&L ${usd(p.unrealizedPnlUsd)}`);
    }
    return { m, bal, positions };
  };
  const before = await show();
  if (day0) return dayZero(venue, k, before, day0Config, new PythUsdOracle({ read: rpcOwnedAccountReader(cfg.solana.rpcUrl), hermesUrl: cfg.solana.hermesUrl, apiKey: cfg.solana.pythApiKey }));
  if (!sweep) return;

  for (const p of before.positions) {
    const r = await venue.close(k, p, DEFAULT_PERP_CONFIG.maxSlippageBps);
    console.log(`close ${p.address}: ${r.status} ${r.signatures.join(" ")} ${r.note ?? ""}`);
    if (r.status === "failed") throw new Error("close failed: nothing else was moved");
    if (r.status === "submitted" && !r.settled) throw new Error("close sent but not confirmed yet: run the sweep again once it settles");
  }
  if (before.positions.length && cfg.executionEnabled) await new Promise((r) => setTimeout(r, 5_000));

  const rpc = createSolanaRpc(cfg.solana.rpcUrl);
  const signer = await createKeyPairSignerFromPrivateKeyBytes(k.secretKey);
  const dest = address(owner);
  const ixs: Instruction[] = [];
  for (const [mint, decimals] of [[USDC, 6], [NATIVE_MINT, 9]] as const) {
    const accounts = await rpc.getTokenAccountsByOwner(signer.address, { mint: address(mint) }, { encoding: "jsonParsed" }).send();
    for (const acc of accounts.value) {
      const amount = BigInt((acc.account.data as { parsed: { info: { tokenAmount: { amount: string } } } }).parsed.info.tokenAmount.amount);
      if (mint !== NATIVE_MINT && amount > 0n) {
        const destAta = await ataAddress(owner, mint);
        ixs.push(getCreateAssociatedTokenIdempotentInstruction({ payer: signer, ata: destAta, owner: dest, mint: address(mint) }));
        ixs.push(getTransferCheckedInstruction({ source: acc.pubkey, mint: address(mint), destination: destAta, authority: signer, amount, decimals }));
      }
      // Closing returns the account's rent (and, for wrapped SOL, the SOL itself) to the owner.
      ixs.push(getCloseAccountInstruction({ account: acc.pubkey, destination: dest, owner: signer }));
    }
  }
  if (ixs.length) await send(rpc, signer, ixs, cfg.executionEnabled, "tokens to owner");
  // Last, the native SOL, less this transaction's fee.
  const lamports = (await rpc.getBalance(signer.address, { commitment: "confirmed" }).send()).value;
  const fee = 5_000n;
  if (lamports > fee) await send(rpc, signer, [transferSol(signer, dest, lamports - fee)], cfg.executionEnabled, `${Number(lamports - fee) / 1e9} SOL to owner`);
  console.log("\nswept to", owner);
}

async function dayZero(venue: JupiterPerpsVenue, k: { secretKey: Uint8Array; publicKey: string }, now: Awaited<ReturnType<typeof readState>>, config: PerpConfig, oracle: UsdOracle) {
  if (now.positions.length) throw new Error("a position is already open: day 0 runs on an empty wallet");
  const t = Date.now();
  const candles = await new BinanceCandles().hourly(PERP_CANDLES_NEEDED, t);
  const closes = candles.map((c) => c.c);
  const i = perpDecisionBarIndex(candles.map((c) => c.t), config.decisionHourUtc);
  const signal = i >= 0 ? perpTrendSignal(closes, config.lookbacksH, config.entryRule, i) : null;
  const sigma = i >= 0 ? perpDailySigma(closes, i) : null;
  if (sigma === null) throw new Error("not enough candles for the daily σ");
  const named = process.argv.find((a) => a === "long" || a === "short") as PerpSide | undefined;
  const side: PerpSide = named ?? perpSideOf(signal) ?? "long";
  const stopPct = perpStopPct(sigma, config.stopSigmaK, config.minStopPct, config.maxStopPct);
  const readings = (perpTrendReadings(closes, config.lookbacksH, i) ?? []).map((r) => `${(r * 100).toFixed(1)}%`);
  console.log(`\nday 0: signal ${signal} (${readings.join(" / ")}), trading ${side} at ${config.leverage}x; stop ${stopPct.toFixed(2)}% away`);

  const req0 = { market: MARKET, side, collateralUsd: PERP_MIN_COLLATERAL_USD, leverage: config.leverage, stopPrice: 0, maxSlippageBps: config.maxSlippageBps };
  const probe = await venue.quoteOpen(k.publicKey, { ...req0, stopPrice: perpStopPrice(now.m.price, side, stopPct) });
  const stopPrice = Math.round(perpStopPrice(probe.entryPrice, side, stopPct) * 1e6) / 1e6;
  const req = { ...req0, stopPrice };
  const quote = await venue.quoteOpen(k.publicKey, req);
  const equity = now.bal.usdc + Math.max(0, now.bal.sol - 0.02) * now.m.price;
  const action: PerpAction = {
    kind: "OPEN", market: MARKET, side, sizeUsd: quote.sizeUsd, collateralUsd: req.collateralUsd, leverage: config.leverage,
    entryPrice: quote.entryPrice, liquidationPrice: quote.liquidationPrice, stopPrice, equityUsd: Math.min(equity, 100),
    roundTripCostPct: perpRoundTripCostPct(side, config.leverage),
    // Rent for the position and its stop (measured: 0.0070 SOL long, 0.0055 short, refunded on close) plus fees.
    borrowPctPerHour: quote.borrowPctPerHour, impactBps: quote.impactBps, solLeftAfter: now.bal.sol - 0.0075, reason: "day 0",
  };
  const pyth = (await oracle.usd(["SOL"]).catch(() => ({}) as Awaited<ReturnType<UsdOracle["usd"]>>)).SOL?.price ?? null;
  const g = validatePerpAction(action, {
    config, paused: false, localWallet: true, now: t, opensToday: 0, pendingTx: false, equityUsd: equity, startEquityUsd: equity,
    signalAgeMs: candles.length ? t - (candles.at(-1)!.t + 3_600_000) : null,
    markPrice: now.m.price, oraclePrice: pyth,
  });
  console.log(`pyth: SOL ${pyth ?? "no fresh price"} against Jupiter's mark ${now.m.price}`);
  console.log(`quote: ${usd(quote.sizeUsd)} at ${quote.entryPrice}, collateral after fees ${usd(quote.collateralUsd)}, fees ${usd(quote.feesUsd)}, liquidation ${quote.liquidationPrice}, borrow ${quote.borrowPctPerHour}%/h`);
  if (!g.ok) throw new Error(`the limits refuse it: ${g.violations.map((v) => v.message).join(" ")}`);

  const opened = await venue.open(k, req, quote);
  console.log(`open: ${opened.status} ${opened.signatures.join(" ")} ${opened.note ?? ""}`);
  if (opened.status !== "submitted") return;
  if (!opened.settled) throw new Error("open sent but not confirmed yet: check the wallet, then close with --sweep or from the app");
  await new Promise((r) => setTimeout(r, 5_000));
  const after = await readState(venue, k.publicKey);
  const pos = after.positions[0];
  if (!pos) throw new Error("the open confirmed but no position is visible yet: re-run without flags to look, then --sweep");
  console.log(`position: ${pos.side} ${usd(pos.sizeUsd)} on ${usd(pos.collateralUsd)}, entry ${pos.entryPrice}, liquidation ${pos.liquidationPrice}, stop ${pos.stop ? pos.stop.price : "NONE (!)"}`);
  const closed = await venue.close(k, pos, config.maxSlippageBps);
  console.log(`close: ${closed.status} ${closed.signatures.join(" ")} ${closed.note ?? ""}`);
  await new Promise((r) => setTimeout(r, 5_000));
  const end = await readState(venue, k.publicKey);
  console.log(`\nround trip: USDC ${now.bal.usdc.toFixed(6)} -> ${end.bal.usdc.toFixed(6)} (${(end.bal.usdc - now.bal.usdc).toFixed(6)}), SOL ${now.bal.sol.toFixed(6)} -> ${end.bal.sol.toFixed(6)} (${(end.bal.sol - now.bal.sol).toFixed(6)})`);
  console.log("Record these in the experiment log (docs/perp-agent-local-run.md).");
}

async function readState(venue: JupiterPerpsVenue, wallet: string) {
  const [m, bal, positions] = await Promise.all([venue.market(MARKET), venue.balances(wallet), venue.positions(wallet, MARKET)]);
  return { m, bal, positions };
}

function transferSol(from: KeyPairSigner, to: ReturnType<typeof address>, lamports: bigint): Instruction {
  const data = new Uint8Array(12);
  const view = new DataView(data.buffer);
  view.setUint32(0, 2, true); // SystemInstruction::Transfer
  view.setBigUint64(4, lamports, true);
  return {
    programAddress: SYSTEM_PROGRAM,
    accounts: [
      { address: from.address, role: 3, signer: from } as never, // writable signer
      { address: to, role: 1 }, // writable
    ],
    data,
  };
}

async function send(rpc: ReturnType<typeof createSolanaRpc>, signer: KeyPairSigner, ixs: Instruction[], live: boolean, label: string): Promise<void> {
  const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(signer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions(ixs, m),
  );
  const tx = await signTransactionMessageWithSigners(msg);
  const wire = getBase64EncodedWireTransaction(tx);
  if (!live) {
    const { value } = await rpc.simulateTransaction(wire, { encoding: "base64", commitment: "confirmed" }).send();
    console.log(`  ${label}: simulated, ${value.err ? `error ${JSON.stringify(value.err, (_k, v) => (typeof v === "bigint" ? String(v) : v))}` : "ok"}`);
    return;
  }
  const sig = getSignatureFromTransaction(tx);
  await rpc.sendTransaction(wire, { encoding: "base64", preflightCommitment: "confirmed" }).send();
  for (let i = 0; i < 40; i++) {
    const { value } = await rpc.getSignatureStatuses([sig]).send();
    if (value[0]?.err) throw new Error(`${label} failed on chain: ${sig}`);
    if (value[0]?.confirmationStatus === "confirmed" || value[0]?.confirmationStatus === "finalized") {
      console.log(`  ${label}: ${sig}`);
      return;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`${label}: sent ${sig} but not confirmed in 40 s; run the sweep again once it settles`);
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
