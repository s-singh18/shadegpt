// Solana: the agent trades each user's vault (solana/programs/shade_vault) as its delegate.
//
//   SolanaVaultMarket: balances from the vault's own token accounts (public on chain, so
//     balanceSource "vault-public"); quotes from Jupiter on mainnet and a price-derived dry quote
//     elsewhere (Jupiter runs on mainnet only). Prices set every USD limit the guardrails use, so
//     on mainnet they come from Pyth only, through a UsdOracle (the sponsored push accounts over
//     RPC, then Hermes): an asset the deployment trades with no fresh Pyth price throws and the
//     tick holds, never a DEX-derived fallback. Off mainnet, for dev: Hermes when there is a key
//     (or a self-hosted Hermes), Jupiter's price API otherwise.
//   VaultSwapExecutor: begin_swap → Jupiter's swap instructions → end_swap in one transaction,
//     signed by the per-account delegate key (EnclaveKeys.solanaDelegateFor). The program checks
//     the caps the owner set and that the output lands back in the vault. Behind EXECUTION_ENABLED,
//     and mainnet only: anywhere else the result is "simulated".
//
// Units: quotes keep the loop's own base units (ASSET_INFO decimals) so receipts, fills and the
// guardrails read them unchanged. Only the executor converts to SPL base units, when it builds the
// transaction. They agree for USDC and SOL; ETH is 18 there and 8 as an SPL mint.
import {
  ASSETS,
  type Amounts,
  type Asset,
  type TradeProposal,
  beginSwapIx,
  endSwapIx,
  fromBaseUnits,
  priceImpactBps,
  priceIsFresh,
  sha256Hex,
  solanaAssets,
  toBaseUnits,
  toUnits,
  ataAddress,
  vaultAddress,
  zeroAmounts,
  fromUnits,
} from "@shade/shared";
import {
  AccountRole,
  type Address,
  type Instruction,
  address,
  appendTransactionMessageInstructions,
  compressTransactionMessageUsingAddressLookupTables,
  createKeyPairSignerFromPrivateKeyBytes,
  createSolanaRpc,
  createTransactionMessage,
  fetchAddressesForLookupTables,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} from "@solana/kit";
import { getCreateAssociatedTokenIdempotentInstruction } from "@solana-program/token";
import { type AgentConfig, hermesNeedsKey } from "../config";
import type { ExecutionResult, Executor } from "./execution";
import type { UsdOracle } from "./usdOracle";
import { fetchJson } from "./http";
import { chunks, MAX_ACCOUNTS_PER_RPC, type Market, type Quote, QUOTE_TTL_MS, type QuoteRequest } from "./market";

/** Pyth price feed ids (Hermes), checked 2026-12-21 (docs/arcium-spike.md). */
export const PYTH_FEEDS: Record<Asset, string> = {
  USDC: "eaa020c61cc479712813461ce153894a96a6c00b21ed0cfc2798d1f9a9e9c94a",
  SOL: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
  ETH: "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace",
  NEAR: "c415de8d2eba7db216527dff4b60e8f3a5311c740dadb233e13e12547e226750",
};

/**
 * Mainnet mints Jupiter prices by, whatever the cluster: devnet tokens have no market, so a devnet
 * deployment values its balances at mainnet prices. wNEAR (Wormhole) stands in for NEAR.
 */
export const JUPITER_PRICE_MINTS: Record<Asset, string> = {
  USDC: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  SOL: "So11111111111111111111111111111111111111112",
  ETH: "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs",
  NEAR: "3ZLekZYq2qkZiSpnSvabjit34tUkjSwD1JFuW9as9wBG",
};

/** How long a price read is reused within a tick (the loop reads prices, then quotes several trades). */
const PRICE_TTL_MS = 10_000;
/** A Hermes price older than this is refused (off mainnet; on mainnet the oracle applies its own 60 s). */
const PRICE_MAX_AGE_SECS = 60;

type Http = <T>(url: string, init?: Parameters<typeof fetchJson>[1]) => Promise<T>;
/** Raw account data for each address, null where the account doesn't exist. Errors throw. */
export type ReadAccounts = (addresses: string[]) => Promise<(Uint8Array | null)[]>;

export function rpcAccountReader(rpcUrl: string): ReadAccounts {
  const rpc = createSolanaRpc(rpcUrl);
  return async (addresses) => {
    const { value } = await rpc.getMultipleAccounts(addresses.map((a) => address(a)), { encoding: "base64", commitment: "confirmed" }).send();
    return value.map((v) => (v ? Buffer.from(v.data[0], "base64") : null));
  };
}

/** An SPL token account's balance: the u64 at offset 64. */
export function tokenAmount(data: Uint8Array): bigint {
  if (data.length < 72) throw new Error("not a token account");
  return Buffer.from(data).readBigUInt64LE(64);
}

export class SolanaVaultMarket implements Market {
  readonly balanceSource = "vault-public" as const;
  readonly spl;
  readonly tradable: Asset[];
  private priceCache: { at: number; px: Amounts } | null = null;

  constructor(
    private readonly cfg: AgentConfig,
    private readonly io: { readAccounts?: ReadAccounts; http?: Http; now?: () => number; oracle?: UsdOracle } = {},
  ) {
    this.spl = solanaAssets(cfg.solana.cluster, cfg.solana.usdcMint);
    this.tradable = ASSETS.filter((a) => this.spl[a].mint !== null);
    if (cfg.solana.cluster === "mainnet-beta" && !io.oracle) throw new Error("SolanaVaultMarket on mainnet-beta needs a Pyth UsdOracle: it never prices from Jupiter there");
  }

  private get http(): Http {
    return this.io.http ?? fetchJson;
  }
  private now(): number {
    return (this.io.now ?? Date.now)();
  }

  /**
   * What the owner's vault holds, in human units. A vault that doesn't exist yet holds nothing; an
   * RPC failure throws rather than reading as zero, because a zeroed portfolio reads as a 100%
   * drawdown and would pause the owner's strategies.
   */
  async balances(owner: string): Promise<Amounts> {
    const [vaultData, ...tokens] = await this.read(await this.addressesOf(owner));
    return this.decode(vaultData ?? null, tokens);
  }

  /**
   * Every owner's vault in as few getMultipleAccounts calls as fit: each owner's addresses stay in
   * one call, so a failed call fails only the owners in it, and they are read again alone.
   */
  async balancesMany(owners: string[]): Promise<Map<string, Amounts | Error>> {
    const per = this.tradable.length + 1;
    const groups = chunks([...new Set(owners)], Math.max(1, Math.floor(MAX_ACCOUNTS_PER_RPC / per)));
    const out = new Map<string, Amounts | Error>();
    await Promise.all(
      groups.map(async (group) => {
        try {
          const addrs = await Promise.all(group.map((o) => this.addressesOf(o)));
          const data = await this.read(addrs.flat());
          group.forEach((o, i) => {
            const [vaultData, ...tokens] = data.slice(i * per, (i + 1) * per);
            out.set(o, this.decode(vaultData ?? null, tokens));
          });
        } catch (e) {
          for (const o of group) out.set(o, e instanceof Error ? e : new Error(String(e)));
        }
      }),
    );
    return out;
  }

  /** The owner's vault, then its token account for each tradable asset. */
  private async addressesOf(owner: string): Promise<string[]> {
    const vault = await vaultAddress(this.cfg.solana.vaultProgramId!, owner);
    return [vault, ...(await Promise.all(this.tradable.map((a) => ataAddress(vault, this.spl[a].mint!))))];
  }

  private read(addresses: string[]): Promise<(Uint8Array | null)[]> {
    return (this.io.readAccounts ?? rpcAccountReader(this.cfg.solana.rpcUrl))(addresses);
  }

  private decode(vaultData: Uint8Array | null, tokens: (Uint8Array | null | undefined)[]): Amounts {
    const out = zeroAmounts();
    if (!vaultData) return out;
    this.tradable.forEach((a, i) => {
      const d = tokens[i];
      out[a] = d ? fromUnits(tokenAmount(d).toString(), this.spl[a].decimals) : 0;
    });
    return out;
  }

  /** Off mainnet only. Pyth's hosted Hermes needs a key since 2026-08-26; without one, dev prices come from Jupiter. */
  private usesPyth(): boolean {
    return !!this.cfg.solana.pythApiKey || !hermesNeedsKey(this.cfg.solana.hermesUrl);
  }

  private async pythPrices(): Promise<Amounts> {
    const { hermesUrl, pythApiKey } = this.cfg.solana;
    const q = ASSETS.map((a) => `ids[]=${PYTH_FEEDS[a]}`).join("&");
    const r = await this.http<{ parsed?: { id: string; price: { price: string; expo: number; publish_time: number } }[] }>(
      `${hermesUrl}/v2/updates/price/latest?${q}&parsed=true`,
      pythApiKey ? { headers: { authorization: `Bearer ${pythApiKey}` } } : {},
    );
    const px = zeroAmounts();
    for (const a of ASSETS) {
      const p = r.parsed?.find((x) => x.id.replace(/^0x/, "") === PYTH_FEEDS[a]);
      if (p && priceIsFresh(Math.floor(this.now() / 1000), p.price.publish_time, PRICE_MAX_AGE_SECS)) px[a] = Number(p.price.price) * 10 ** p.price.expo;
    }
    return px;
  }

  private async jupiterPrices(): Promise<Amounts> {
    const ids = ASSETS.map((a) => JUPITER_PRICE_MINTS[a]).join(",");
    const r = await this.http<Record<string, { usdPrice?: number } | null>>(`${this.cfg.solana.jupiterUrl}/price/v3?ids=${ids}`);
    const px = zeroAmounts();
    for (const a of ASSETS) {
      const p = r[JUPITER_PRICE_MINTS[a]]?.usdPrice;
      if (typeof p === "number" && Number.isFinite(p) && p > 0) px[a] = p;
    }
    return px;
  }

  /** Mainnet: Pyth only, fresh, for the assets this deployment trades. */
  private async oraclePrices(): Promise<Amounts> {
    const q = await this.io.oracle!.usd(this.tradable);
    const px = zeroAmounts();
    for (const a of this.tradable) if (q[a]) px[a] = q[a].price;
    return px;
  }

  async prices(): Promise<Amounts> {
    const now = this.now();
    if (this.priceCache && now - this.priceCache.at < PRICE_TTL_MS) return this.priceCache.px;
    const mainnet = this.cfg.solana.cluster === "mainnet-beta";
    const px = mainnet ? await this.oraclePrices() : this.usesPyth() ? await this.pythPrices() : await this.jupiterPrices();
    for (const a of this.tradable) {
      // A price the deployment can trade must be there; the others stay 0 (never held, never quoted).
      // Throwing holds the tick: the limits are never computed from a guess (rule 2).
      if (!(px[a] > 0)) throw new Error(mainnet ? `no fresh Pyth price for ${a}` : `no ${a} price from ${this.usesPyth() ? "Pyth" : "Jupiter"}`);
    }
    this.priceCache = { at: now, px };
    return px;
  }

  async quote(req: QuoteRequest): Promise<Quote> {
    if (!this.tradable.includes(req.fromAsset) || !this.tradable.includes(req.toAsset)) {
      throw new Error(`${req.fromAsset}→${req.toAsset} has no mint on ${this.cfg.solana.cluster}`);
    }
    const px = await this.prices();
    const inUsd = req.amountIn * px[req.fromAsset];
    if (this.cfg.solana.cluster !== "mainnet-beta") return this.oracleQuote(req, px, inUsd);
    const j = await this.jupiterQuote(req);
    const outHuman = fromUnits(j.outAmount, this.spl[req.toAsset].decimals);
    const minHuman = fromUnits(j.otherAmountThreshold, this.spl[req.toAsset].decimals);
    // Both sides at Pyth's prices, so priceImpactBps is also the cross-check of Jupiter against
    // Pyth (the LP path's lp_oracle_divergence): a route paying less than Pyth implies reads as
    // impact, and the guardrails refuse it past the strategy's limit.
    const outUsd = outHuman * px[req.toAsset];
    return {
      provider: "jupiter",
      fromAsset: req.fromAsset,
      toAsset: req.toAsset,
      amountIn: toBaseUnits(req.fromAsset, req.amountIn),
      amountOut: toBaseUnits(req.toAsset, outHuman),
      minAmountOut: toBaseUnits(req.toAsset, minHuman),
      amountInUsd: inUsd,
      amountOutUsd: outUsd,
      slippageToleranceBps: req.slippageBps,
      priceImpactBps: priceImpactBps(inUsd, outUsd),
      expiresAt: this.now() + QUOTE_TTL_MS,
      quoteHash: sha256Hex(JSON.stringify(j)),
      depositAddress: null,
    };
  }

  /** The route Jupiter would take, in SPL base units. Exported through the executor, which re-quotes before sending. */
  async jupiterQuote(req: Pick<QuoteRequest, "fromAsset" | "toAsset" | "amountIn" | "slippageBps">): Promise<JupiterQuote> {
    const inMint = this.spl[req.fromAsset].mint!;
    const outMint = this.spl[req.toAsset].mint!;
    const amount = toUnits(req.amountIn, this.spl[req.fromAsset].decimals);
    return this.http<JupiterQuote>(
      `${this.cfg.solana.jupiterUrl}/swap/v1/quote?inputMint=${inMint}&outputMint=${outMint}&amount=${amount}&slippageBps=${req.slippageBps}&restrictIntermediateTokens=true`,
    );
  }

  /** Off mainnet there is no venue: price the trade at the oracle, with no impact. Never executed. */
  private oracleQuote(req: QuoteRequest, px: Amounts, inUsd: number): Quote {
    const outHuman = inUsd / px[req.toAsset];
    const raw = { ...req, px, at: this.now() };
    return {
      provider: "oracle",
      fromAsset: req.fromAsset,
      toAsset: req.toAsset,
      amountIn: toBaseUnits(req.fromAsset, req.amountIn),
      amountOut: toBaseUnits(req.toAsset, outHuman),
      minAmountOut: toBaseUnits(req.toAsset, outHuman * (1 - req.slippageBps / 10_000)),
      amountInUsd: inUsd,
      amountOutUsd: inUsd,
      slippageToleranceBps: req.slippageBps,
      priceImpactBps: 0,
      expiresAt: this.now() + QUOTE_TTL_MS,
      quoteHash: sha256Hex(JSON.stringify(raw)),
      depositAddress: null,
    };
  }
}

export interface JupiterQuote {
  inputMint: string;
  outputMint: string;
  inAmount: string;
  outAmount: string;
  /** The minimum out after slippage, for an ExactIn swap. */
  otherAmountThreshold: string;
  swapMode: string;
  slippageBps: number;
  priceImpactPct: string;
  routePlan: unknown[];
}

interface JupiterIx {
  programId: string;
  accounts: { pubkey: string; isSigner: boolean; isWritable: boolean }[];
  data: string;
}

export interface JupiterSwapInstructions {
  computeBudgetInstructions?: JupiterIx[];
  setupInstructions?: JupiterIx[];
  swapInstruction: JupiterIx;
  cleanupInstruction?: JupiterIx | null;
  otherInstructions?: JupiterIx[];
  addressLookupTableAddresses?: string[];
}

function toIx(j: JupiterIx): Instruction {
  return {
    programAddress: address(j.programId),
    accounts: j.accounts.map((a) => ({
      address: address(a.pubkey),
      role: a.isSigner ? (a.isWritable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : a.isWritable ? AccountRole.WRITABLE : AccountRole.READONLY,
    })),
    data: Buffer.from(j.data, "base64"),
  };
}

/**
 * The swap transaction's instructions, in the order the vault program requires:
 *   compute budget · create the delegate's input account · begin_swap · Jupiter setup · swap · end_swap
 * Nothing may sit between begin_swap and end_swap but Jupiter, compute budget and ATA creation, and
 * a cleanup instruction is refused here rather than sent to be refused on chain (wrapAndUnwrapSol
 * is off, so Jupiter has none to send).
 */
export function buildVaultSwapInstructions(p: {
  programId: string;
  delegate: Parameters<typeof getCreateAssociatedTokenIdempotentInstruction>[0]["payer"];
  vault: string;
  inMint: string;
  outMint: string;
  vaultIn: string;
  vaultOut: string;
  delegateIn: string;
  amountIn: bigint;
  minOut: bigint;
  jup: JupiterSwapInstructions;
}): Instruction[] {
  if (p.jup.cleanupInstruction) throw new Error("Jupiter returned a cleanup instruction; the vault only allows swaps between begin and end");
  if (p.jup.otherInstructions?.length) throw new Error("Jupiter returned extra instructions the vault would refuse");
  const accounts = {
    programId: p.programId,
    delegate: p.delegate.address,
    vault: p.vault,
    inMint: p.inMint,
    outMint: p.outMint,
    vaultIn: p.vaultIn,
    vaultOut: p.vaultOut,
    delegateIn: p.delegateIn,
  };
  return [
    ...(p.jup.computeBudgetInstructions ?? []).map(toIx),
    getCreateAssociatedTokenIdempotentInstruction({ payer: p.delegate, ata: address(p.delegateIn), owner: p.delegate.address, mint: address(p.inMint) }),
    beginSwapIx({ ...accounts, amountIn: p.amountIn, minOut: p.minOut }),
    ...(p.jup.setupInstructions ?? []).map(toIx),
    toIx(p.jup.swapInstruction),
    endSwapIx(accounts),
  ];
}

export class VaultSwapExecutor implements Executor {
  constructor(
    private readonly cfg: AgentConfig,
    private readonly market: SolanaVaultMarket,
    private readonly http: Http = fetchJson,
  ) {}

  async execute({ accountId, agentKey, proposal, quote: checked }: Parameters<Executor["execute"]>[0]): Promise<ExecutionResult> {
    if (this.cfg.solana.cluster !== "mainnet-beta") {
      return { status: "simulated", intentHash: null, settled: false, note: `No swap venue on ${this.cfg.solana.cluster}: priced at the oracle, not sent.` };
    }
    const spl = this.market.spl;
    const programId = this.cfg.solana.vaultProgramId!;
    try {
      // The checked quote may be a minute old: re-quote, and refuse if it got worse.
      const amountHuman = fromBaseUnits(proposal.fromAsset, checked.amountIn);
      const fresh = await this.market.jupiterQuote({ fromAsset: proposal.fromAsset, toAsset: proposal.toAsset, amountIn: amountHuman, slippageBps: checked.slippageToleranceBps });
      const freshMin = fromUnits(fresh.otherAmountThreshold, spl[proposal.toAsset].decimals);
      if (freshMin < fromBaseUnits(proposal.toAsset, checked.minAmountOut)) {
        return { status: "failed", intentHash: null, settled: false, note: "Execution quote was worse than the approved quote." };
      }
      const signer = await createKeyPairSignerFromPrivateKeyBytes(agentKey.secretKey);
      const vault = await vaultAddress(programId, accountId);
      const inMint = spl[proposal.fromAsset].mint!;
      const outMint = spl[proposal.toAsset].mint!;
      const vaultOut = await ataAddress(vault, outMint);
      const jup = await this.http<JupiterSwapInstructions>(`${this.cfg.solana.jupiterUrl}/swap/v1/swap-instructions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          quoteResponse: fresh,
          userPublicKey: signer.address,
          // The output goes straight back into the vault; end_swap checks it arrived.
          destinationTokenAccount: vaultOut,
          wrapAndUnwrapSol: false,
          dynamicComputeUnitLimit: true,
        }),
      });
      const ixs = buildVaultSwapInstructions({
        programId,
        delegate: signer,
        vault,
        inMint,
        outMint,
        vaultIn: await ataAddress(vault, inMint),
        vaultOut,
        delegateIn: await ataAddress(signer.address, inMint),
        amountIn: BigInt(fresh.inAmount),
        minOut: BigInt(fresh.otherAmountThreshold),
        jup,
      });
      const rpc = createSolanaRpc(this.cfg.solana.rpcUrl);
      const tables = await fetchAddressesForLookupTables((jup.addressLookupTableAddresses ?? []).map((a) => address(a) as Address), rpc);
      const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
      const message = compressTransactionMessageUsingAddressLookupTables(
        pipe(
          createTransactionMessage({ version: 0 }),
          (m) => setTransactionMessageFeePayerSigner(signer, m),
          (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
          (m) => appendTransactionMessageInstructions(ixs, m),
        ),
        tables,
      );
      const tx = await signTransactionMessageWithSigners(message);
      const signature = getSignatureFromTransaction(tx);
      const wire = getBase64EncodedWireTransaction(tx);
      // EXECUTION_ENABLED=0 on mainnet: the swap is built, signed and simulated, never sent.
      if (!this.cfg.executionEnabled) {
        const { value: sim } = await rpc.simulateTransaction(wire, { encoding: "base64", commitment: "confirmed" }).send();
        if (sim.err) return { status: "failed", intentHash: null, settled: false, note: `EXECUTION_ENABLED=0: the swap's simulation failed (${JSON.stringify(sim.err, (_k, v) => (typeof v === "bigint" ? String(v) : v)).slice(0, 160)}).` };
        return { status: "simulated", intentHash: null, settled: false, note: "EXECUTION_ENABLED=0: swap built, signed and simulated, not sent." };
      }
      await rpc.sendTransaction(wire, { encoding: "base64", preflightCommitment: "confirmed" }).send();
      // Poll for up to ~40 s. Past that the transaction may still land, so it is reported as
      // submitted without a fill, never as failed: a "failed" would let the model propose it again.
      for (let i = 0; i < 40; i++) {
        const { value } = await rpc.getSignatureStatuses([signature]).send();
        const s = value[0];
        if (s?.err) return { status: "failed", intentHash: signature, settled: false, note: "The swap failed on chain; the vault is unchanged." };
        if (s?.confirmationStatus === "confirmed" || s?.confirmationStatus === "finalized") {
          return { status: "submitted", intentHash: signature, settled: true, note: null };
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
      return { status: "submitted", intentHash: signature, settled: false, note: "Sent; not yet confirmed." };
    } catch (e) {
      return { status: "failed", intentHash: null, settled: false, note: (e as Error).message.slice(0, 200) };
    }
  }
}
