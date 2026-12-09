import { ed25519 } from "@noble/curves/ed25519.js";
import { TESTNET_TOKENS, type AttestationReport, type AttestationVerdict, implicitAccountId, nearPublicKey, signAgentTradingKeyStatement, toB64 } from "@shade/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acceptTradingKey } from "@/lib/client/enclave";
import {
  ACTIVATION_NEAR,
  STORAGE_DEPOSIT_YOCTO,
  type SetupStatus,
  nearToYocto,
  planActivation,
  planAssetFunding,
  planSwapNearForUsdc,
  quoteNearForUsdc,
  RPC_FALLBACK_URL,
  planFunding,
  readSetupStatus,
  readAccountHoldings,
  waitForAccount,
} from "@/lib/client/testnetSetup";

const AGENT_KEY = nearPublicKey(ed25519.getPublicKey(ed25519.utils.randomSecretKey()));
const USER_KEY = nearPublicKey(ed25519.getPublicKey(ed25519.utils.randomSecretKey()));
const STALE_KEY = nearPublicKey(ed25519.getPublicKey(ed25519.utils.randomSecretKey()));
const TRADING = implicitAccountId(AGENT_KEY);
const OWNER = "alice.testnet";

function status(over: Partial<SetupStatus> = {}): SetupStatus {
  return {
    tradingAccountId: TRADING,
    phase: "unfunded",
    exists: false,
    agentPublicKey: AGENT_KEY,
    agentKeyOnAccount: false,
    recoveryKeys: [],
    recoveryKeyOnAccount: false,
    ownerUsdcRegistered: true,
    foreignKeys: [],
    ownerFullAccessKeys: [USER_KEY],
    storage: [
      { tokenId: TESTNET_TOKENS.NEAR.tokenId, registered: false },
      { tokenId: TESTNET_TOKENS.USDC.tokenId, registered: false },
    ],
    balanceNear: 0,
    ownerBalanceNear: 10,
    ownerUsdcUnits: null,
    funded: false,
    warnings: [],
    ready: false,
    ...over,
  };
}

describe("nearToYocto", () => {
  it("converts without floating-point drift", () => {
    expect(nearToYocto(1)).toBe("1000000000000000000000000");
    expect(nearToYocto(2)).toBe("2000000000000000000000000");
    expect(nearToYocto(0.6)).toBe("600000000000000000000000");
    expect(nearToYocto(0.05)).toBe("50000000000000000000000");
    expect(nearToYocto(0.00125)).toBe("1250000000000000000000");
  });
});

describe("planActivation", () => {
  it("is a small Transfer to the implicit id, then one storage_deposit transaction per token", () => {
    const plan = planActivation(OWNER, status());
    expect(plan).toHaveLength(3);
    const [transfer, ...storage] = plan;
    expect(transfer).toEqual({ receiverId: TRADING, actions: [{ type: "Transfer", deposit: nearToYocto(ACTIVATION_NEAR) }] });
    expect(storage.map((t) => t.receiverId)).toEqual([TESTNET_TOKENS.NEAR.tokenId, TESTNET_TOKENS.USDC.tokenId]);
    expect(storage[0]!.actions).toEqual([
      { type: "FunctionCall", methodName: "storage_deposit", args: { account_id: TRADING, registration_only: true }, deposit: STORAGE_DEPOSIT_YOCTO },
    ]);
  });

  it("never asks the wallet for CreateAccount or AddKey", () => {
    const types = planActivation(OWNER, status()).flatMap((t) => t.actions.map((a) => a.type));
    expect(new Set(types)).toEqual(new Set(["Transfer", "FunctionCall"]));
  });

  it("only registers storage once the account exists", () => {
    const plan = planActivation(OWNER, status({ exists: true, phase: "active", storage: [{ tokenId: TESTNET_TOKENS.USDC.tokenId, registered: false }] }));
    expect(plan).toEqual([expect.objectContaining({ receiverId: TESTNET_TOKENS.USDC.tokenId })]);
  });

  it("refuses when the owner has no full-access key the agent could add", () => {
    expect(() => planActivation(OWNER, status({ ownerFullAccessKeys: [] }))).toThrow(/full-access key/);
  });
});

describe("planFunding", () => {
  it("is a plain transfer, once the recovery key is on the account", () => {
    expect(planFunding(status({ phase: "active", exists: true }), 1.5)).toEqual([
      { receiverId: TRADING, actions: [{ type: "Transfer", deposit: nearToYocto(1.5) }] },
    ]);
    expect(planFunding(status({ phase: "active", exists: true }), 0)).toEqual([]);
  });

  it("refuses before the recovery key is verified: the enclave would be the only key holder", () => {
    expect(() => planFunding(status({ phase: "activating", exists: true }), 1)).toThrow(/recovery key/);
    expect(() => planFunding(status(), 1)).toThrow(/recovery key/);
  });
});

describe("planAssetFunding", () => {
  const active = (over: Partial<SetupStatus> = {}) => status({ phase: "active", exists: true, storage: [{ tokenId: "usdc.itachicara.testnet", registered: true }], ...over });
  it("sends NEAR as a plain transfer", () => {
    expect(planAssetFunding(active(), "NEAR", 1)).toEqual(planFunding(active(), 1));
  });
  it("sends USDC as ft_transfer with 1 yocto, in the token's decimals", () => {
    expect(planAssetFunding(active(), "USDC", 2)).toEqual([
      { receiverId: "usdc.itachicara.testnet", actions: [{ type: "FunctionCall", methodName: "ft_transfer", args: { receiver_id: TRADING, amount: "2" + "0".repeat(24) }, deposit: "1" }] },
    ]);
  });
  it("refuses USDC before the account is registered on the token or recovery is verified", () => {
    expect(() => planAssetFunding(active({ storage: [{ tokenId: "usdc.itachicara.testnet", registered: false }] }), "USDC", 1)).toThrow(/registered/);
    expect(() => planAssetFunding(status(), "USDC", 1)).toThrow(/recovery key/);
  });
  it("refuses more USDC than your account holds", () => {
    expect(() => planAssetFunding(active({ ownerUsdcUnits: "0" }), "USDC", 10)).toThrow(/holds 0 USDC/);
    expect(planAssetFunding(active({ ownerUsdcUnits: "1" + "0".repeat(25) }), "USDC", 10)).toHaveLength(1);
  });
});

describe("planSwapNearForUsdc", () => {
  it("wraps and swaps in one transaction, with swap gas and a minimum out", () => {
    const [reg, swap] = planSwapNearForUsdc(status({ ownerBalanceNear: 5 }), 1, "123");
    expect(reg?.receiverId).toBe("usdc.itachicara.testnet");
    expect(swap?.receiverId).toBe("wrap.testnet");
    expect(swap?.actions.map((a) => a.type === "FunctionCall" && a.methodName)).toEqual(["storage_deposit", "near_deposit", "ft_transfer_call"]);
    expect(swap?.actions[2]).toMatchObject({ deposit: "1", gas: "180000000000000" });
    expect(JSON.stringify(swap?.actions[2])).toContain("min_amount_out");
  });
  it("leaves NEAR for gas", () => {
    expect(() => planSwapNearForUsdc(status({ ownerBalanceNear: 1 }), 1, "1")).toThrow(/gas/);
  });
});

describe("quoteNearForUsdc", () => {
  const quoted = (out: string) => new Response(JSON.stringify({ jsonrpc: "2.0", id: "shade", result: { result: [...new TextEncoder().encode(JSON.stringify(out))] } }));

  it("retries on another endpoint when the configured one rate-limits, and takes 1% off", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      seen.push(url);
      return seen.length === 1
        ? new Response(JSON.stringify({ jsonrpc: "2.0", id: "shade", error: { message: "Rate limits exceeded" } }), { status: 429 })
        : quoted("1000000");
    });
    await expect(quoteNearForUsdc("https://rate-limited.example", 1)).resolves.toEqual({ amountOut: "1000000", minAmountOut: "990000" });
    expect(seen).toEqual(["https://rate-limited.example", RPC_FALLBACK_URL]);
  });

  it("names the endpoint when the browser blocks the response outright", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("Failed to fetch");
    });
    await expect(quoteNearForUsdc("https://near-testnet.drpc.org", 1)).rejects.toThrow(/couldn't reach test.rpc.fastnear.com/);
  });

  it("reports the endpoint's own message when both fail", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: "shade", error: { message: "Rate limits exceeded" } }), { status: 429 }));
    await expect(quoteNearForUsdc("https://rate-limited.example", 1)).rejects.toThrow(/Rate limits exceeded/);
  });

  it("refuses a pool that returns nothing", async () => {
    vi.stubGlobal("fetch", async () => quoted("0"));
    await expect(quoteNearForUsdc("https://rpc.example", 1)).rejects.toThrow(/no quote/);
  });
});

// ---- readSetupStatus against a stubbed RPC ---------------------------------------------------

const idSecret = ed25519.utils.randomSecretKey();
const stmt = signAgentTradingKeyStatement(idSecret, OWNER, AGENT_KEY);

function stubChain(chain: { tradingKeys: string[] | null; tradingAmount?: string; ownerKeys?: string[]; registered?: boolean }) {
  vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
    const { params } = JSON.parse(init.body) as { params: Record<string, string> };
    const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: "shade", result }));
    const unknown = () => new Response(JSON.stringify({ jsonrpc: "2.0", id: "shade", error: { name: "HANDLER_ERROR", cause: { name: "UNKNOWN_ACCOUNT" } } }));
    const fa = (keys: string[]) => ({ keys: keys.map((k) => ({ public_key: k, access_key: { permission: "FullAccess" } })) });
    const isTrading = params.account_id === TRADING;
    switch (params.request_type) {
      case "view_account":
        if (isTrading) return chain.tradingKeys === null ? unknown() : ok({ amount: chain.tradingAmount ?? "50000000000000000000000" });
        return ok({ amount: "10000000000000000000000000" });
      case "view_access_key_list":
        if (isTrading) return chain.tradingKeys === null ? unknown() : ok(fa(chain.tradingKeys));
        return ok({
          keys: [
            ...(chain.ownerKeys ?? [USER_KEY]).map((k) => ({ public_key: k, access_key: { permission: "FullAccess" } })),
            // A function-call key on the owner is never a recovery key.
            { public_key: STALE_KEY, access_key: { permission: { FunctionCall: { receiver_id: "x", method_names: [] } } } },
          ],
        });
      case "call_function":
        return ok({ result: Array.from(new TextEncoder().encode(JSON.stringify(chain.registered ? { total: "1" } : null))) });
    }
    throw new Error("unexpected");
  });
}

afterEach(() => vi.unstubAllGlobals());

describe("readSetupStatus", () => {
  it("is unfunded before the first transfer", async () => {
    stubChain({ tradingKeys: null });
    const s = await readSetupStatus("https://rpc.test/", OWNER, stmt);
    expect(s).toMatchObject({ tradingAccountId: TRADING, phase: "unfunded", exists: false, ready: false, ownerFullAccessKeys: [USER_KEY] });
  });

  it("is activating while only the agent's key is on the account", async () => {
    stubChain({ tradingKeys: [AGENT_KEY], registered: true });
    const s = await readSetupStatus("https://rpc.test/", OWNER, stmt);
    expect(s).toMatchObject({ phase: "activating", agentKeyOnAccount: true, recoveryKeyOnAccount: false, ready: false });
  });

  it("is active once a full-access key of the owner is on it, and ready only when also funded", async () => {
    stubChain({ tradingKeys: [AGENT_KEY, USER_KEY], registered: true });
    const small = await readSetupStatus("https://rpc.test/", OWNER, stmt);
    expect(small).toMatchObject({ phase: "active", recoveryKeys: [USER_KEY], funded: false, ready: false });

    stubChain({ tradingKeys: [AGENT_KEY, USER_KEY], registered: true, tradingAmount: "2000000000000000000000000" });
    expect(await readSetupStatus("https://rpc.test/", OWNER, stmt)).toMatchObject({ phase: "active", funded: true, ready: true });
  });

  it("does not count a key that is not full access on the owner as yours, and warns about it", async () => {
    stubChain({ tradingKeys: [AGENT_KEY, STALE_KEY], registered: true, tradingAmount: "2000000000000000000000000" });
    const s = await readSetupStatus("https://rpc.test/", OWNER, stmt);
    expect(s).toMatchObject({ phase: "activating", recoveryKeyOnAccount: false, foreignKeys: [STALE_KEY], ready: false });
    expect(s.warnings.join(" ")).toMatch(/neither the agent's nor/);
  });

  it("refuses a statement that names an account other than its key's", async () => {
    stubChain({ tradingKeys: null });
    await expect(readSetupStatus("https://rpc.test/", OWNER, { ...stmt, tradingAccountId: "d".repeat(64) })).rejects.toThrow(/wrong account/);
  });

  it("surfaces RPC failures instead of reading them as unfunded", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: "shade", error: { cause: { name: "INTERNAL_ERROR" } } })));
    await expect(readSetupStatus("https://rpc.test/", OWNER, stmt)).rejects.toThrow(/RPC/);
  });
});

describe("readAccountHoldings", () => {
  const view = (v: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: "shade", result: { result: [...new TextEncoder().encode(JSON.stringify(v))] } }));
  const account = (yocto: string) => new Response(JSON.stringify({ jsonrpc: "2.0", id: "shade", result: { amount: yocto } }));
  const units = (n: number) => n + "0".repeat(24);

  /** Answers every call in one readAccountHoldings round; `nativeYocto` null makes view_account fail. */
  const stub = (nativeYocto: string | null, opts: { code?: string } = {}) =>
    vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
      const { params } = JSON.parse(init.body) as { params: Record<string, string> };
      if (params.request_type === "view_account") {
        if (nativeYocto !== null) return account(nativeYocto);
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: "shade", error: { cause: { name: opts.code ?? "UNKNOWN_ACCOUNT" } } }));
      }
      if (params.method_name === "get_pool") return view({ token_account_ids: ["usdc.itachicara.testnet", "wrap.testnet"], amounts: [units(200), units(100)] });
      return view(units(params.account_id === "wrap.testnet" ? 3 : 5));
    });

  it("reads native NEAR, both token balances and the pool price in one call", async () => {
    stub(units(7));
    await expect(readAccountHoldings("https://rpc.test/", TRADING)).resolves.toEqual({ nativeNear: 7, wrappedNear: 3, usdc: 5, nearPriceUsd: 2 });
  });

  it("keeps full precision on native NEAR rather than truncating", async () => {
    stub("7732894586907681299999999");
    const { nativeNear } = await readAccountHoldings("https://rpc.test/", TRADING);
    expect(nativeNear).toBeCloseTo(7.732894586907681, 12);
  });

  it("reports an account that does not exist as zero NEAR", async () => {
    stub(null);
    await expect(readAccountHoldings("https://rpc.test/", TRADING)).resolves.toMatchObject({ nativeNear: 0 });
  });

  it("reports a failed native read as null, not zero", async () => {
    stub(null, { code: "TIMEOUT_ERROR" });
    await expect(readAccountHoldings("https://rpc.test/", TRADING)).resolves.toMatchObject({ nativeNear: null });
  });

  it("reports unreadable values as null, not zero", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: "shade", error: { message: "Rate limits exceeded" } }), { status: 429 }));
    await expect(readAccountHoldings("https://rpc.test/", TRADING)).resolves.toEqual({ nativeNear: null, wrappedNear: null, usdc: null, nearPriceUsd: null });
  });
});

describe("waitForAccount", () => {
  it("re-reads until the account appears at finality", async () => {
    let n = 0;
    const read = async () => status({ exists: ++n >= 3 });
    const s = await waitForAccount(read, 6, 0, async () => {});
    expect(s.exists).toBe(true);
    expect(n).toBe(3);
  });
});

// ---- the attestation gate --------------------------------------------------------------------

describe("acceptTradingKey", () => {
  const report = { identityPubKey: toB64(ed25519.getPublicKey(idSecret)) } as AttestationReport;
  const ok = { ok: true } as AttestationVerdict;
  const failed = { ok: false } as AttestationVerdict;

  it("accepts a verified statement from an attested report", () => {
    expect(acceptTradingKey(stmt, report, ok, OWNER, OWNER)).toEqual(stmt);
  });

  it("rejects a forged report with a statement the server signed itself", () => {
    // The server controls the report it relays. A report it made up carries an identity key it
    // holds, so its own statement verifies against it — only the attestation verdict says no.
    const serverSecret = ed25519.utils.randomSecretKey();
    const serverKey = nearPublicKey(ed25519.getPublicKey(ed25519.utils.randomSecretKey()));
    const forgedReport = { identityPubKey: toB64(ed25519.getPublicKey(serverSecret)) } as AttestationReport;
    const forged = signAgentTradingKeyStatement(serverSecret, OWNER, serverKey);
    expect(acceptTradingKey(forged, forgedReport, failed, OWNER, OWNER)).toBeNull();
  });

  it("rejects when the connected wallet is a different account from the session", () => {
    expect(acceptTradingKey(stmt, report, ok, OWNER, "mallory.testnet")).toBeNull();
  });

  it("rejects a statement for another owner", () => {
    expect(acceptTradingKey(stmt, report, ok, "bob.testnet", null)).toBeNull();
  });
});
