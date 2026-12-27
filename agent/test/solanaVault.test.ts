// The Solana vault market and executor against fake RPC, Hermes and Jupiter responses.
import { ataAddress, vaultAddress } from "@shade/shared";
import { createKeyPairSignerFromPrivateKeyBytes } from "@solana/kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PYTH_FEEDS, SolanaVaultMarket, VaultSwapExecutor, buildVaultSwapInstructions, tokenAmount } from "../src/adapters/solanaVault";
import { readConfig } from "../src/config";
import { keysFromRoot } from "../src/enclave/keys";

const PROGRAM = "CwM26Q7SXMuDoDzzoU8nW5qUuxZakr4VQTnbhHtBuo72";
const OWNER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const USDC_DEV = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
const WSOL = "So11111111111111111111111111111111111111112";
const USDC_MAIN = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const cfg = (env: Record<string, string> = {}) =>
  readConfig({ NODE_ENV: "test", MARKET: "solana", SOLANA_VAULT_PROGRAM_ID: PROGRAM, PYTH_API_KEY: "test-key", ...env });

function tokenAccount(amount: bigint): Uint8Array {
  const b = Buffer.alloc(165);
  b.writeBigUInt64LE(amount, 64);
  return b;
}

const hermes = (prices: Partial<Record<keyof typeof PYTH_FEEDS, number>>) => ({
  parsed: Object.entries(prices).map(([a, p]) => ({ id: `0x${PYTH_FEEDS[a as keyof typeof PYTH_FEEDS]}`, price: { price: String(Math.round(p! * 1e8)), expo: -8, publish_time: 0 } })),
});

describe("SolanaVaultMarket.balances", () => {
  it("reads the vault and its token accounts in one call, in registry order", async () => {
    const vault = await vaultAddress(PROGRAM, OWNER);
    let asked: string[] = [];
    const m = new SolanaVaultMarket(cfg(), {
      readAccounts: async (a) => {
        asked = a;
        return [new Uint8Array(8), tokenAccount(125_500_000n), null];
      },
    });
    const b = await m.balances(OWNER);
    expect(asked).toEqual([vault, await ataAddress(vault, USDC_DEV), await ataAddress(vault, WSOL)]);
    expect(b).toEqual({ USDC: 125.5, SOL: 0, ETH: 0, NEAR: 0 });
  });

  it("reads a vault that doesn't exist yet as empty, and an RPC failure as an error, never zero", async () => {
    const none = new SolanaVaultMarket(cfg(), { readAccounts: async () => [null, null, null] });
    expect(await none.balances(OWNER)).toEqual({ USDC: 0, SOL: 0, ETH: 0, NEAR: 0 });
    const down = new SolanaVaultMarket(cfg(), {
      readAccounts: async () => {
        throw new Error("429");
      },
    });
    await expect(down.balances(OWNER)).rejects.toThrow(/429/);
  });

  it("batches many owners into getMultipleAccounts calls of at most 100 addresses, each owner whole in one call", async () => {
    const owners = await Promise.all(
      Array.from({ length: 70 }, async (_, i) => (await createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(32).fill(i + 1))).address as string),
    );
    // Each owner's USDC is i+1, keyed by its vault's USDC token account.
    const usdcAta = new Map<string, number>();
    for (const [i, o] of owners.entries()) usdcAta.set(await ataAddress(await vaultAddress(PROGRAM, o), USDC_DEV), i + 1);
    const calls: string[][] = [];
    const m = new SolanaVaultMarket(cfg(), {
      readAccounts: async (a) => {
        calls.push(a);
        if (calls.length === 2) throw new Error("429");
        return a.map((addr) => tokenAccount(BigInt((usdcAta.get(addr) ?? 0) * 1e6)));
      },
    });
    const got = await m.balancesMany(owners);
    // Devnet trades USDC and SOL: 3 addresses an owner, 33 owners a call.
    expect(calls.map((c) => c.length)).toEqual([99, 99, 12]);
    expect(got.size).toBe(70);
    const failed = owners.filter((o) => got.get(o) instanceof Error);
    expect(failed).toHaveLength(33); // the failed call fails only its own owners...
    for (const [i, o] of owners.entries()) {
      const b = got.get(o)!;
      if (!(b instanceof Error)) expect(b.USDC).toBe(i + 1); // ...and the others decode as one read would
    }
  });

  it("parses an SPL token account's amount", () => {
    expect(tokenAmount(tokenAccount(42n))).toBe(42n);
    expect(() => tokenAmount(new Uint8Array(10))).toThrow();
  });
});

describe("SolanaVaultMarket prices and quotes", () => {
  it("prices from Pyth with the API key, cached within a tick, and refuses a missing tradable price", async () => {
    let calls = 0;
    const now = 1_000_000;
    const m = new SolanaVaultMarket(cfg(), {
      now: () => now,
      http: async <T,>(_url: string, init?: RequestInit) => {
        expect(init?.headers).toEqual({ authorization: "Bearer test-key" });
        calls++;
        return hermes({ USDC: 1, SOL: 150, ETH: 3000, NEAR: 3 }) as T;
      },
    });
    expect(await m.prices()).toEqual({ USDC: 1, SOL: 150, ETH: 3000, NEAR: 3 });
    await m.prices();
    expect(calls).toBe(1);
    const missing = new SolanaVaultMarket(cfg(), { http: async <T,>() => hermes({ USDC: 1 }) as T });
    await expect(missing.prices()).rejects.toThrow(/no SOL price from Pyth/);
  });

  it("without a Pyth key, prices from Jupiter by mainnet mint; a self-hosted Hermes needs none", async () => {
    const urls: string[] = [];
    const jup = new SolanaVaultMarket(cfg({ PYTH_API_KEY: "" }), {
      http: async <T,>(url: string) => {
        urls.push(url);
        return { [USDC_MAIN]: { usdPrice: 1 }, [WSOL]: { usdPrice: 150 }, unrelated: null } as T;
      },
    });
    expect(await jup.prices()).toEqual({ USDC: 1, SOL: 150, ETH: 0, NEAR: 0 });
    expect(urls[0]).toMatch(/^https:\/\/api\.jup\.ag\/price\/v3\?ids=EPjF/);
    const noSol = new SolanaVaultMarket(cfg({ PYTH_API_KEY: "" }), { http: async <T,>() => ({ [USDC_MAIN]: { usdPrice: 1 } }) as T });
    await expect(noSol.prices()).rejects.toThrow(/no SOL price from Jupiter/);
    const own = new SolanaVaultMarket(cfg({ PYTH_API_KEY: "", PYTH_HERMES_URL: "http://hermes.internal:4200" }), {
      http: async <T,>(url: string) => {
        expect(url).toContain("hermes.internal");
        return hermes({ USDC: 1, SOL: 150, ETH: 3000, NEAR: 3 }) as T;
      },
    });
    expect((await own.prices()).SOL).toBe(150);
  });

  it("off mainnet, quotes at the oracle with no impact, and refuses an asset with no mint", async () => {
    const m = new SolanaVaultMarket(cfg(), { http: async <T,>() => hermes({ USDC: 1, SOL: 150, ETH: 3000, NEAR: 3 }) as T });
    const q = await m.quote({ accountId: OWNER, fromAsset: "USDC", toAsset: "SOL", amountIn: 15, slippageBps: 100, execution: "fast", dry: true });
    expect(q.provider).toBe("oracle");
    expect(q.amountIn).toBe("15000000");
    expect(q.amountOut).toBe("100000000");
    expect(q.minAmountOut).toBe("99000000");
    expect(q.priceImpactBps).toBe(0);
    await expect(m.quote({ accountId: OWNER, fromAsset: "USDC", toAsset: "ETH", amountIn: 1, slippageBps: 50, execution: "fast", dry: true })).rejects.toThrow(/no mint on devnet/);
  });

  it("on mainnet, quotes through Jupiter in SPL units and reports in the loop's units", async () => {
    const urls: string[] = [];
    const m = new SolanaVaultMarket(cfg({ SOLANA_CLUSTER: "mainnet-beta" }), {
      http: async <T,>(url: string) => {
        urls.push(url);
        if (url.includes("hermes")) return hermes({ USDC: 1, SOL: 150, ETH: 3000, NEAR: 3 }) as T;
        return { inAmount: "10000000", outAmount: "66000000", otherAmountThreshold: "65670000", slippageBps: 50, priceImpactPct: "0.001", routePlan: [] } as T;
      },
    });
    const q = await m.quote({ accountId: OWNER, fromAsset: "USDC", toAsset: "SOL", amountIn: 10, slippageBps: 50, execution: "fast", dry: true });
    expect(urls[1]).toContain(`inputMint=${USDC_MAIN}&outputMint=${WSOL}&amount=10000000&slippageBps=50`);
    expect(q.provider).toBe("jupiter");
    expect(q.amountOut).toBe("66000000");
    expect(q.minAmountOut).toBe("65670000");
    expect(q.amountOutUsd).toBeCloseTo(9.9);
  });
});

describe("VaultSwapExecutor", () => {
  const keys = keysFromRoot(new Uint8Array(32).fill(9));

  it("never sends off mainnet: the trade is simulated, with no network call", async () => {
    const c = cfg();
    const m = new SolanaVaultMarket(c, { http: async () => Promise.reject(new Error("no network in this test")) });
    const ex = new VaultSwapExecutor(c, m, async () => Promise.reject(new Error("no network in this test")));
    const r = await ex.execute({
      accountId: OWNER,
      agentKey: keys.solanaDelegateFor(OWNER),
      proposal: { fromAsset: "USDC", toAsset: "SOL", amountInUsd: 10, amountIn: 10, reason: "test" } as never,
      quote: {} as never,
    });
    expect(r.status).toBe("simulated");
    expect(r.settled).toBe(false);
  });

  afterEach(() => vi.unstubAllGlobals());

  it("on mainnet with EXECUTION_ENABLED off, builds, signs and simulates the swap, and never sends it", async () => {
    const c = cfg({ SOLANA_CLUSTER: "mainnet-beta" });
    expect(c.executionEnabled).toBe(false);
    const jupQuote = { inAmount: "10000000", outAmount: "66000000", otherAmountThreshold: "65670000", slippageBps: 50, priceImpactPct: "0.001", routePlan: [] };
    const m = new SolanaVaultMarket(c, {
      http: async <T,>(url: string) => (url.includes("hermes") ? hermes({ USDC: 1, SOL: 150, ETH: 3000, NEAR: 3 }) : jupQuote) as T,
    });
    const quote = await m.quote({ accountId: OWNER, fromAsset: "USDC", toAsset: "SOL", amountIn: 10, slippageBps: 50, execution: "fast", dry: true });
    const jupIx = (programId: string) => ({ programId, accounts: [{ pubkey: OWNER, isSigner: false, isWritable: true }], data: "AQID" });
    const ex = new VaultSwapExecutor(c, m, async <T,>() => ({ swapInstruction: jupIx("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4") }) as T);
    const methods: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
      const { method, id } = JSON.parse(init.body) as { method: string; id: unknown };
      methods.push(method);
      const result =
        method === "getLatestBlockhash"
          ? { context: { slot: 1 }, value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 100 } }
          : method === "simulateTransaction"
            ? { context: { slot: 1 }, value: { err: null, logs: [], accounts: null, unitsConsumed: 1000, returnData: null } }
            : null;
      return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), { headers: { "Content-Type": "application/json" } });
    });
    const r = await ex.execute({
      accountId: OWNER,
      agentKey: keys.solanaDelegateFor(OWNER),
      proposal: { fromAsset: "USDC", toAsset: "SOL", amountInUsd: 10, amountIn: 10, reason: "test" } as never,
      quote,
    });
    expect(r.note).toMatch(/simulated, not sent/);
    expect(r.status).toBe("simulated");
    expect(methods).toContain("simulateTransaction");
    expect(methods).not.toContain("sendTransaction");
  });

  it("orders the transaction as the vault requires: begin, Jupiter, end", async () => {
    const signer = await createKeyPairSignerFromPrivateKeyBytes(keys.solanaDelegateFor(OWNER).secretKey);
    expect(signer.address).toBe(keys.solanaDelegateFor(OWNER).publicKey);
    const vault = await vaultAddress(PROGRAM, OWNER);
    const jupIx = (programId: string) => ({ programId, accounts: [{ pubkey: OWNER, isSigner: false, isWritable: true }], data: "AQID" });
    const base = {
      programId: PROGRAM,
      delegate: signer,
      vault,
      inMint: USDC_MAIN,
      outMint: WSOL,
      vaultIn: await ataAddress(vault, USDC_MAIN),
      vaultOut: await ataAddress(vault, WSOL),
      delegateIn: await ataAddress(signer.address, USDC_MAIN),
      amountIn: 10_000_000n,
      minOut: 65_670_000n,
    };
    const ixs = buildVaultSwapInstructions({
      ...base,
      jup: { computeBudgetInstructions: [jupIx("ComputeBudget111111111111111111111111111111")], setupInstructions: [jupIx("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL")], swapInstruction: jupIx("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4") },
    });
    expect(ixs.map((i) => i.programAddress)).toEqual([
      "ComputeBudget111111111111111111111111111111",
      "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
      PROGRAM,
      "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
      "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
      PROGRAM,
    ]);
    expect(Buffer.from(ixs[4]!.data!).toString("base64")).toBe("AQID");
    // end_swap names the vault at index 1, where begin_swap's sandwich check reads it.
    expect(ixs[5]!.accounts![1]!.address).toBe(vault);
    const cleanup = jupIx("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
    expect(() => buildVaultSwapInstructions({ ...base, jup: { swapInstruction: jupIx("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4"), cleanupInstruction: cleanup } })).toThrow(/cleanup/);
  });
});
