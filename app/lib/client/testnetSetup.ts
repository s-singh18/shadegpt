// The one-time on-chain setup that lets the agent trade for you on testnet.
//
// The agent trades from a separate account you fund, never from your own: the NEAR-implicit
// account of the enclave's trading key for you (64 hex characters; see
// packages/shared/src/trading.ts). Setup has three phases:
//   1. unfunded    You sign a recovery authorization (a message, not a transaction), then send a
//                  small activation Transfer to the id — which creates the account, with the
//                  agent's key as its only key — and register it on both tokens with
//                  storage_deposit. Your wallet signs only a Transfer and function calls: no
//                  CreateAccount, no AddKey, which wallets refuse to sign for a website.
//   2. activating  On its next run the agent adds the key that signed your authorization to the
//                  account, signing as the account itself. Until then it is the only key holder,
//                  which is why the activation transfer is small.
//   3. active      Your key is verified on chain, on the trading account AND on your own account.
//                  Only now does the card offer to fund it with trading capital.
//
// Why full access for the agent, when the point is to limit it? Because a NEAR FunctionCall
// access key cannot attach a deposit, and every action in a swap needs one: `near_deposit`
// attaches the wrap amount and `ft_transfer_call` attaches 1 yoctoNEAR. So the authority is bounded
// by the account it sits on instead: the agent can do anything with what you put there, and
// nothing at all with what you keep in your own account.
//
// Your key on the trading account is how you withdraw without asking the agent, and the reason an
// enclave upgrade — which changes the agent's derived key, and so its trading account — cannot
// strand your funds.
//
// This module reads current chain state first and only asks for what is missing, so a second run
// after a partial failure is safe.
import { TESTNET_TOKENS, type AgentTradingKeyStatement, type TestnetAsset, fromUnits, buildSwapMsg, implicitAccountId, toUnits, TESTNET_REF_POOL_ID } from "@shade/shared";

export const STORAGE_TOKENS = [TESTNET_TOKENS.NEAR.tokenId, TESTNET_TOKENS.USDC.tokenId];
/** NEP-145 minimum for a token account record; both tokens accept this. */
export const STORAGE_DEPOSIT_YOCTO = "1250000000000000000000";

/**
 * The first Transfer: enough for the account's own storage, your recovery key's storage and the
 * gas of the agent's AddKey, and deliberately no more. Until the agent adds your key, the enclave
 * is the only key holder, so this is the most that window can ever hold (if you follow the card).
 */
export const ACTIVATION_NEAR = 0.05;
/**
 * Below this the account cannot trade: account storage plus the 0.5 NEAR gas reserve the agent
 * never spends (GAS_RESERVE_NEAR in refTestnet.ts). Anything above it is trading capital.
 */
export const MIN_FUNDING_NEAR = 0.6;
/** What the funding field starts at. Small on purpose: this is the capital at risk. */
export const DEFAULT_FUNDING_NEAR = 2;

const YOCTO_PER_NEAR = 10n ** 24n;

export function nearToYocto(near: number): string {
  // Via a fixed-point string rather than Number arithmetic: 2 * 1e24 is not exact in a double.
  const [whole = "0", frac = ""] = near.toFixed(12).split(".");
  return (BigInt(whole) * YOCTO_PER_NEAR + BigInt((frac + "000000000000").slice(0, 12)) * 10n ** 12n).toString();
}

export type SetupPhase = "unfunded" | "activating" | "active";

export interface SetupStatus {
  /** The implicit account the agent trades from: hex of the agent's trading key. */
  tradingAccountId: string;
  phase: SetupPhase;
  exists: boolean;
  /** The enclave's key, from its verified statement, and whether it is on the account. */
  agentPublicKey: string;
  agentKeyOnAccount: boolean;
  /** Full-access keys on the trading account that are ALSO full access on your own: verified yours. */
  recoveryKeys: string[];
  recoveryKeyOnAccount: boolean;
  /** Full-access keys on the trading account that are neither the agent's nor yours. */
  foreignKeys: string[];
  /** Full-access keys on your own account: the keys a recovery authorization may name. */
  ownerFullAccessKeys: string[];
  storage: { tokenId: string; registered: boolean }[];
  /** Native NEAR on the trading account: the capital at risk. */
  balanceNear: number;
  /** Native NEAR on your own account, which the agent has no key for. */
  ownerBalanceNear: number;
  /** USDC on your own account, in the token's smallest units; null if it couldn't be read. */
  ownerUsdcUnits: string | null;
  /** Whether your OWN account can receive USDC. The agent cannot send it back until this is true. */
  ownerUsdcRegistered: boolean;
  funded: boolean;
  /** Problems worth stopping for, in plain words. */
  warnings: string[];
  ready: boolean;
}

interface AccessKeyListed {
  public_key: string;
  access_key: { permission: "FullAccess" | { FunctionCall: { receiver_id: string; method_names: string[] } } };
}

class RpcError extends Error {
  constructor(
    readonly code: string | null,
    detail?: string,
  ) {
    super(`NEAR RPC call failed${code ? `: ${code}` : detail ? `: ${detail}` : ""}`);
  }
}

// Not FastNEAR first: its free limit is per IP, which the wallet popup (and a local agent) share.
// A new host here must also be added to connect-src in next.config.ts.
export const RPC_URL = "https://near-testnet.drpc.org";

/**
 * Used when the configured endpoint answers with something that isn't about the chain — a rate
 * limit, a 5xx, a network error. Those are the endpoint's problem, not the query's, so retrying
 * elsewhere gets a real answer instead of a dead end.
 */
export const RPC_FALLBACK_URL = "https://test.rpc.fastnear.com";

async function rpcOnce<T>(rpcUrl: string, params: unknown): Promise<T> {
  let r: Response;
  try {
    r = await fetch(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "shade", method: "query", params }),
    });
  } catch {
    // A rate-limited public RPC answers 429 without CORS headers, so the browser blocks the
    // response and fetch rejects with a bare "Failed to fetch". Name the endpoint instead.
    throw new RpcError(null, `couldn't reach ${new URL(rpcUrl).host} (it may be rate-limiting this browser)`);
  }
  const j = (await r.json().catch(() => ({}))) as { result?: T; error?: { cause?: { name?: string }; name?: string; message?: string } };
  if (!j.result) {
    const code = j.error?.cause?.name ?? null;
    throw new RpcError(code, j.error?.message ?? j.error?.name ?? (r.ok ? undefined : `HTTP ${r.status}`));
  }
  return j.result;
}

/** A failure the endpoint caused, so the same query may well succeed on another one. */
const endpointFault = (e: unknown) => !(e instanceof RpcError) || e.code === null;

async function rpc<T>(rpcUrl: string, params: unknown): Promise<T> {
  try {
    return await rpcOnce<T>(rpcUrl, params);
  } catch (e) {
    if (rpcUrl === RPC_FALLBACK_URL || !endpointFault(e)) throw e;
    return await rpcOnce<T>(RPC_FALLBACK_URL, params);
  }
}

/** UNKNOWN_ACCOUNT means "not funded yet"; anything else is a real failure and must surface. */
const unknownAccount = (e: unknown) => e instanceof RpcError && e.code === "UNKNOWN_ACCOUNT";

const keyList = (rpcUrl: string, accountId: string) =>
  rpc<{ keys: AccessKeyListed[] }>(rpcUrl, { request_type: "view_access_key_list", finality: "final", account_id: accountId });

const fullAccess = (keys: AccessKeyListed[]) => keys.filter((k) => k.access_key.permission === "FullAccess").map((k) => k.public_key);

/** Native NEAR and wNEAR share the same 24 decimals. */
const NEAR_DECIMALS = 24;

const toNear = (yocto: string) => fromUnits(yocto, NEAR_DECIMALS);

/** Your own balance of the token the app trades, in smallest units. One RPC call. */
export const readOwnUsdc = (rpcUrl: string, accountId: string) => readTokenBalance(rpcUrl, TESTNET_TOKENS.USDC.tokenId, accountId);

/** NEP-141 balance, or null when the read fails: unknown must not look like zero. */
async function readTokenBalance(rpcUrl: string, tokenId: string, accountId: string): Promise<string | null> {
  try {
    const r = await rpc<{ result: number[] }>(rpcUrl, {
      request_type: "call_function",
      finality: "final",
      account_id: tokenId,
      method_name: "ft_balance_of",
      args_base64: btoa(JSON.stringify({ account_id: accountId })),
    });
    const parsed: unknown = JSON.parse(new TextDecoder().decode(new Uint8Array(r.result)));
    return typeof parsed === "string" && /^\d+$/.test(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export interface AccountHoldings {
  /**
   * Native NEAR from `view_account`'s `amount`, in NEAR. The storage stake is NOT deducted, so
   * this is the chain's own figure; wallets that show less are subtracting their own buffer.
   * 0 when the account does not exist yet, null when the read failed.
   */
  nativeNear: number | null;
  /** wNEAR on the account, in NEAR; null if it couldn't be read. */
  wrappedNear: number | null;
  usdc: number | null;
  /** USD per NEAR from the pool's reserves, as the agent prices it; null if unreadable. */
  nearPriceUsd: number | null;
}

/**
 * The token side of the trading account (native NEAR is already in SetupStatus). Separate from
 * readSetupStatus, which several places poll: only the holdings list needs these calls.
 */
/**
 * Everything one account holds that the agent can trade, read from the chain in one round of
 * calls. Used for both the user's own account and the agent's trading account: reading all four
 * figures together is what keeps them consistent — split across two polls, a `near_deposit`
 * landing between them would double-count or lose the wrapped NEAR for a whole interval.
 */
export async function readAccountHoldings(rpcUrl: string, accountId: string): Promise<AccountHoldings> {
  const balance = async (asset: TestnetAsset) => {
    const { tokenId, decimals } = TESTNET_TOKENS[asset];
    const units = await readTokenBalance(rpcUrl, tokenId, accountId);
    return units === null ? null : fromUnits(units, decimals);
  };
  const native = rpc<{ amount: string }>(rpcUrl, { request_type: "view_account", finality: "final", account_id: accountId }).then(
    (a) => fromUnits(a.amount, NEAR_DECIMALS),
    (e) => {
      if (unknownAccount(e)) return 0; // not funded yet: genuinely nothing
      return null; // a failed read must not render as zero
    },
  );
  const [nativeNear, wrappedNear, usdc, nearPriceUsd] = await Promise.all([native, balance("NEAR"), balance("USDC"), readNearPriceUsd(rpcUrl)]);
  return { nativeNear, wrappedNear, usdc, nearPriceUsd };
}

async function readNearPriceUsd(rpcUrl: string): Promise<number | null> {
  try {
    const r = await rpc<{ result: number[] }>(rpcUrl, {
      request_type: "call_function",
      finality: "final",
      account_id: REF_CONTRACT,
      method_name: "get_pool",
      args_base64: btoa(JSON.stringify({ pool_id: TESTNET_REF_POOL_ID })),
    });
    const pool = JSON.parse(new TextDecoder().decode(new Uint8Array(r.result))) as { token_account_ids: string[]; amounts: string[] };
    const reserve = ({ tokenId, decimals }: { tokenId: string; decimals: number }) => fromUnits(pool.amounts[pool.token_account_ids.indexOf(tokenId)]!, decimals);
    const price = reserve(TESTNET_TOKENS.USDC) / reserve(TESTNET_TOKENS.NEAR);
    return Number.isFinite(price) && price > 0 ? price : null;
  } catch {
    return null;
  }
}

/**
 * Whether `accountId` is storage-registered on a NEP-141 token. A transfer to an unregistered
 * receiver fails, so this is what the withdraw flow checks on your OWN account before asking the
 * agent to send USDC back. Fails closed: an unreadable answer counts as unregistered.
 */
export async function readStorageRegistered(rpcUrl: string, tokenId: string, accountId: string): Promise<boolean> {
  try {
    const r = await rpc<{ result: number[] }>(rpcUrl, {
      request_type: "call_function",
      finality: "final",
      account_id: tokenId,
      method_name: "storage_balance_of",
      args_base64: btoa(JSON.stringify({ account_id: accountId })),
    });
    return (JSON.parse(new TextDecoder().decode(new Uint8Array(r.result))) as { total: string } | null) !== null;
  } catch {
    return false;
  }
}

/** What still needs doing. Reads the chain, so it reflects reality rather than local state. */
export async function readSetupStatus(rpcUrl: string, accountId: string, agentKey: AgentTradingKeyStatement): Promise<SetupStatus> {
  // Never trust the statement's account field on its own: the id must be the key's implicit account.
  const tradingAccountId = implicitAccountId(agentKey.publicKey);
  if (agentKey.tradingAccountId !== tradingAccountId) throw new Error("The agent's trading-key statement names the wrong account. Don't fund it.");

  const [trading, owner, storage, ownerUsdcUnits, ownerUsdcRegistered] = await Promise.all([
    Promise.all([
      rpc<{ amount: string }>(rpcUrl, { request_type: "view_account", finality: "final", account_id: tradingAccountId }).then(
        (a) => a.amount,
        (e) => {
          if (unknownAccount(e)) return null; // the normal first-run case
          throw e;
        },
      ),
      keyList(rpcUrl, tradingAccountId).then(
        (l) => fullAccess(l.keys),
        (e) => {
          if (unknownAccount(e)) return [] as string[];
          throw e;
        },
      ),
    ]),
    Promise.all([
      keyList(rpcUrl, accountId).then((l) => fullAccess(l.keys)),
      rpc<{ amount: string }>(rpcUrl, { request_type: "view_account", finality: "final", account_id: accountId }).then((a) => a.amount),
    ]),
    Promise.all(STORAGE_TOKENS.map(async (tokenId) => ({ tokenId, registered: await readStorageRegistered(rpcUrl, tokenId, tradingAccountId) }))),
    readTokenBalance(rpcUrl, TESTNET_TOKENS.USDC.tokenId, accountId),
    readStorageRegistered(rpcUrl, TESTNET_TOKENS.USDC.tokenId, accountId),
  ]);

  const [amount, onAccount] = trading;
  const [ownerFull, ownerAmount] = owner;
  const exists = amount !== null;
  const balanceNear = amount === null ? 0 : toNear(amount);
  const agentKeyOnAccount = onAccount.includes(agentKey.publicKey);
  const others = onAccount.filter((k) => k !== agentKey.publicKey);
  const recoveryKeys = others.filter((k) => ownerFull.includes(k));
  const foreignKeys = others.filter((k) => !ownerFull.includes(k));
  const recoveryKeyOnAccount = recoveryKeys.length > 0;
  const phase: SetupPhase = !exists ? "unfunded" : recoveryKeyOnAccount ? "active" : "activating";

  const warnings: string[] = [];
  // The agent's key belongs on the trading account only; on the main account it would be a
  // serious over-grant, so say so rather than quietly proceeding.
  if (ownerFull.includes(agentKey.publicKey)) warnings.push(`The agent's key is on ${accountId} itself. Remove it: it should only ever be on the trading account.`);
  if (foreignKeys.length) {
    warnings.push(
      `The trading account has ${foreignKeys.length === 1 ? "a full-access key" : `${foreignKeys.length} full-access keys`} that is neither the agent's nor one of ${accountId}'s. Whoever holds it controls the funds. Don't add more until you know why.`,
    );
  }
  if (!ownerFull.length) warnings.push(`No full-access key found on ${accountId}, so there is no key of yours the agent could add for recovery.`);
  if (exists && !agentKeyOnAccount && !recoveryKeyOnAccount) warnings.push("The trading account has neither the agent's key nor yours.");

  const funded = balanceNear >= MIN_FUNDING_NEAR;
  return {
    tradingAccountId,
    phase,
    exists,
    agentPublicKey: agentKey.publicKey,
    agentKeyOnAccount,
    recoveryKeys,
    recoveryKeyOnAccount,
    foreignKeys,
    ownerFullAccessKeys: ownerFull,
    storage,
    balanceNear,
    ownerBalanceNear: toNear(ownerAmount),
    ownerUsdcUnits,
    ownerUsdcRegistered,
    funded,
    warnings,
    ready: phase === "active" && agentKeyOnAccount && funded && storage.every((s) => s.registered) && !foreignKeys.length,
  };
}

/**
 * Re-read until the account shows up at finality. Reads at `finality: final` trail the wallet's
 * transaction by a few blocks, and a status that still says "unfunded" right after sending would
 * invite a second activation transfer.
 */
export async function waitForAccount(
  read: () => Promise<SetupStatus>,
  tries = 6,
  delayMs = 2000,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<SetupStatus> {
  let s = await read();
  for (let i = 1; i < tries && !s.exists; i++) {
    await sleep(delayMs);
    s = await read();
  }
  return s;
}

export type SetupAction = { type: "Transfer"; deposit: string } | { type: "FunctionCall"; methodName: string; args: object; deposit: string; gas?: string };

export interface SetupTransaction {
  receiverId: string;
  actions: SetupAction[];
}

/**
 * The transactions still needed to activate, in order: the activation Transfer while the account
 * does not exist, then one storage_deposit per unregistered token. Each is its own transaction
 * because a NEAR transaction has exactly one receiver. The wallet shows them as one prompt but
 * they are not atomic and their order is not guaranteed; a retry is safe because the status is
 * recomputed from the chain.
 *
 * Refuses when your account has no full-access key: the agent would have no key of yours to add,
 * and the account would stay agent-only.
 */
export function planActivation(accountId: string, status: SetupStatus): SetupTransaction[] {
  if (!status.ownerFullAccessKeys.length) throw new Error(`No full-access key on ${accountId}: there is no key of yours the agent could add for recovery.`);
  const out: SetupTransaction[] = [];
  const { tradingAccountId } = status;
  if (!status.exists) out.push({ receiverId: tradingAccountId, actions: [{ type: "Transfer", deposit: nearToYocto(ACTIVATION_NEAR) }] });
  // Registering the trading account on each token is paid for by you, from your own account.
  for (const s of status.storage) {
    if (s.registered) continue;
    out.push({
      receiverId: s.tokenId,
      actions: [{ type: "FunctionCall", methodName: "storage_deposit", args: { account_id: tradingAccountId, registration_only: true }, deposit: STORAGE_DEPOSIT_YOCTO }],
    });
  }
  return out;
}

/**
 * Registering your OWN account on the USDC token, so the agent can send USDC back to you. A
 * NEP-141 transfer to an unregistered receiver fails, so this has to happen before a withdrawal,
 * and you pay for it: it is storage on your account, and having the agent pay would mean spending
 * the funds you are withdrawing. Refunded if you are already registered.
 */
export function planOwnerUsdcRegistration(accountId: string): SetupTransaction[] {
  return [
    {
      receiverId: TESTNET_TOKENS.USDC.tokenId,
      actions: [{ type: "FunctionCall", methodName: "storage_deposit", args: { account_id: accountId, registration_only: true }, deposit: STORAGE_DEPOSIT_YOCTO }],
    },
  ];
}

/**
 * A plain Transfer of trading capital. Refuses until your recovery key is verified on the
 * account: before that, whatever you send is held by the enclave's key alone.
 */
export function planFunding(status: SetupStatus, near: number): SetupTransaction[] {
  if (status.phase !== "active") throw new Error("Wait until your recovery key is on the trading account before adding funds.");
  if (!(near > 0)) return [];
  return [{ receiverId: status.tradingAccountId, actions: [{ type: "Transfer", deposit: nearToYocto(near) }] }];
}

/**
 * Fund the trading account with a token you hold: NEAR is a plain Transfer, USDC is an
 * `ft_transfer` signed by your wallet (it attaches the 1 yoctoNEAR the token requires, which the
 * agent's own function-call keys could not). The receiver must be storage-registered on the
 * token first, which activation does.
 */
export function planAssetFunding(status: SetupStatus, asset: TestnetAsset, amount: number): SetupTransaction[] {
  if (asset === "NEAR") return planFunding(status, amount);
  if (status.phase !== "active") throw new Error("Wait until your recovery key is on the trading account before adding funds.");
  if (!(amount > 0)) return [];
  const token = TESTNET_TOKENS[asset];
  if (!status.storage.find((s) => s.tokenId === token.tokenId)?.registered) {
    throw new Error(`The trading account isn't registered on ${asset} yet. Finish activation first.`);
  }
  const units = toUnits(amount, token.decimals);
  // A transfer you can't cover fails on chain, and the wallet reports only that it failed.
  if (status.ownerUsdcUnits !== null && BigInt(units) > BigInt(status.ownerUsdcUnits)) {
    throw new Error(`Your account holds ${fromUnits(status.ownerUsdcUnits, token.decimals)} ${asset} (${token.tokenId}), so it can't send ${amount}.`);
  }
  return [
    {
      receiverId: token.tokenId,
      actions: [{ type: "FunctionCall", methodName: "ft_transfer", args: { receiver_id: status.tradingAccountId, amount: units }, deposit: "1" }],
    },
  ];
}

export const REF_CONTRACT = "ref-finance-101.testnet";
const SWAP_SLIPPAGE_BPS = 100n;
/** Native NEAR to leave on your account for gas and storage after wrapping. */
const SWAP_NEAR_BUFFER = 0.1;

/** What the pool would pay for this much NEAR now, and the least you'd accept (1% below). */
export async function quoteNearForUsdc(rpcUrl: string, near: number): Promise<{ amountOut: string; minAmountOut: string }> {
  const r = await rpc<{ result: number[] }>(rpcUrl, {
    request_type: "call_function",
    finality: "final",
    account_id: REF_CONTRACT,
    method_name: "get_return",
    args_base64: btoa(
      JSON.stringify({ pool_id: TESTNET_REF_POOL_ID, token_in: TESTNET_TOKENS.NEAR.tokenId, amount_in: nearToYocto(near), token_out: TESTNET_TOKENS.USDC.tokenId }),
    ),
  });
  const amountOut: unknown = JSON.parse(new TextDecoder().decode(new Uint8Array(r.result)));
  if (typeof amountOut !== "string" || !/^[1-9]\d*$/.test(amountOut)) throw new Error("Rhea's pool gave no quote for that amount.");
  return { amountOut, minAmountOut: ((BigInt(amountOut) * (10_000n - SWAP_SLIPPAGE_BPS)) / 10_000n).toString() };
}

/**
 * Buy the app's testnet USDC with NEAR on your own account, signed by your wallet. Rhea's website
 * finds no route to this token, so this calls pool 1103 directly. The storage_deposit calls are
 * refunded if you are already registered.
 */
export function planSwapNearForUsdc(status: SetupStatus, near: number, minAmountOut: string): SetupTransaction[] {
  if (!(near > 0)) return [];
  if (near + SWAP_NEAR_BUFFER > status.ownerBalanceNear) throw new Error(`Keep at least ${SWAP_NEAR_BUFFER} NEAR on your account for gas.`);
  const wnear = TESTNET_TOKENS.NEAR.tokenId;
  const usdc = TESTNET_TOKENS.USDC.tokenId;
  const amountIn = nearToYocto(near);
  const register: SetupAction = { type: "FunctionCall", methodName: "storage_deposit", args: { registration_only: true }, deposit: STORAGE_DEPOSIT_YOCTO };
  return [
    { receiverId: usdc, actions: [register] },
    {
      receiverId: wnear,
      actions: [
        register,
        { type: "FunctionCall", methodName: "near_deposit", args: {}, deposit: amountIn },
        {
          type: "FunctionCall",
          methodName: "ft_transfer_call",
          args: { receiver_id: REF_CONTRACT, amount: amountIn, msg: buildSwapMsg({ poolId: TESTNET_REF_POOL_ID, tokenIn: wnear, tokenOut: usdc, amountIn, minAmountOut }) },
          deposit: "1",
          gas: "180000000000000",
        },
      ],
    },
  ];
}

/** Public block explorer page for an account: balances, tokens and every transaction. */
export const explorerAccountUrl = (accountId: string) => `https://testnet.nearblocks.io/address/${accountId}`;

/**
 * Public block explorer page for one transaction. Only meaningful on testnet, where a receipt's
 * intentHash is a real NEAR transaction hash; on mainnet it is a NEAR Intents hash instead.
 */
export const explorerTxUrl = (hash: string) => `https://testnet.nearblocks.io/txns/${hash}`;
