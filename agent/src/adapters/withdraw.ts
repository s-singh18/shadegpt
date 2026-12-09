// Sweeping the trading account back to its owner, on the user's signed request.
//
// This is the agent's side of packages/shared/src/withdraw.ts. Read that file's header first: it
// explains why a withdrawal sits outside guardrails.ts (it is the user removing their own funds,
// and guardrails bound the AGENT), and what bounds it instead — an owner-only destination bound
// into the signature, a signed expiry, an on-chain full-access check, and EXECUTION_ENABLED.
//
// Why one step per tick. The sweep is three transactions with three different receivers
// (wrap.testnet to unwrap, the USDC token to transfer, the owner to send native NEAR), and a NEAR
// transaction has exactly one receiver_id, so they cannot be merged the way RefTestnetExecutor
// merges near_deposit with ft_transfer_call. They are also dependent: how much native NEAR there
// is to send is only known after the unwrap has landed. Rather than chain dependent transactions
// inside one pass — see the nonce hazard documented in refTestnet.ts — this reads the chain fresh
// each tick and does at most ONE step, then reports what is left. That makes the whole thing
// idempotent and resumable: a partial failure just carries on next tick, and a sweep of an
// already-empty account is a no-op, the same property planActivation has in the browser.
//
// Nothing here pauses the user's strategies. They keep running and will simply find a near-zero
// balance and hold, which is the honest behaviour: the user asked for their money back, not for
// their agents to be switched off.
import {
  TESTNET_TOKENS,
  WITHDRAW_NEAR_FLOOR,
  type WithdrawRequest,
  toUnits,
  verifyWithdrawRequest,
} from "@shade/shared";
import type { AgentConfig } from "../config";
import { ftBalanceRaw, fullAccessKeysQuorum, nativeBalanceYocto, unregisteredTokens } from "./near";
import { ONE_YOCTO, TGAS, type Action, type TxSigner, broadcast, signTransaction } from "./nearTx";
import type { TradingAccountResolver } from "./tradingAccount";

/** near_withdraw is a cheap unwrap, and ft_transfer is a plain NEP-141 move. 30 TGas covers both. */
const WITHDRAW_GAS = 30n * TGAS;

/** Native NEAR left behind, in yoctoNEAR. See WITHDRAW_NEAR_FLOOR for why the account stays alive. */
export const WITHDRAW_FLOOR_YOCTO = BigInt(toUnits(WITHDRAW_NEAR_FLOOR, 24));

export const WITHDRAW_OUTCOMES = [
  /** No request for this account; nothing attempted. */
  "no_request",
  /** Past the expiry inside its own signature, or it does not verify at all. */
  "invalid",
  /** Sealed to a previous enclave key, so this enclave cannot read it. */
  "unreadable",
  /** The signing key is not full access on the owner, so the owner id is unproven. */
  "key_not_full_access",
  /** The owner is not storage-registered on a token that still holds a balance. */
  "unregistered_receiver",
  "unwrapped",
  "sent_usdc",
  "sent_near",
  /** Nothing left above the floor: the sweep is finished. */
  "done",
  /** EXECUTION_ENABLED=0: signed, not broadcast. */
  "simulated",
  /** A step was broadcast and we are waiting for it to show at finality. */
  "pending",
  "failed",
] as const;
export type WithdrawOutcome = (typeof WITHDRAW_OUTCOMES)[number];

export interface Withdrawer {
  /** Advance the owner's withdrawal by at most one step, and say where it stands. */
  sweep(ownerAccountId: string, req: WithdrawRequest | null): Promise<WithdrawOutcome>;
}

/** After broadcasting a step, wait this long for it to show at finality before trying again. */
export const WITHDRAW_PENDING_MS = 60_000;

export class TradingAccountWithdrawer implements Withdrawer {
  /** requestId:step → when it was last broadcast. RAM only, like the activator's: a restart may resend, and a resend is safe because every amount is re-read from the chain. */
  private readonly sentAt = new Map<string, number>();

  constructor(
    private readonly cfg: AgentConfig,
    private readonly resolve: TradingAccountResolver,
    private readonly signer: TxSigner,
    private readonly now: () => number = Date.now,
  ) {}

  async sweep(owner: string, req: WithdrawRequest | null): Promise<WithdrawOutcome> {
    const acct = this.resolve(owner);
    if (!req) return "no_request";
    // The expiry is inside the signature, so this check is the one that stops a stale request
    // firing later. The RAM map below cannot do that job: it does not survive a restart.
    if (!verifyWithdrawRequest(req, owner, acct.accountId, this.now())) return "invalid";

    // Proves the server-supplied owner id is really the user's: only a full-access key of that
    // account could have signed the request. Without it our own server could name an account of
    // its own and have the enclave sweep the funds there.
    let ownerKeys: string[] | null;
    try {
      ownerKeys = await fullAccessKeysQuorum(this.cfg.nearRpcCheckUrls, owner);
    } catch {
      return "failed";
    }
    if (!ownerKeys?.includes(req.publicKey)) return "key_not_full_access";

    const wnear = TESTNET_TOKENS.NEAR;
    const usdc = TESTNET_TOKENS.USDC;
    let native: bigint | null;
    let wnearRaw: bigint;
    let usdcRaw: bigint;
    try {
      [native, wnearRaw, usdcRaw] = await Promise.all([
        nativeBalanceYocto(this.cfg.nearRpcUrl, acct.accountId),
        ftBalanceRaw(this.cfg.nearRpcUrl, wnear.tokenId, acct.accountId),
        ftBalanceRaw(this.cfg.nearRpcUrl, usdc.tokenId, acct.accountId),
      ]);
    } catch {
      return "failed";
    }
    if (native === null) return "done"; // never funded, or already emptied and deleted

    // Step 1: unwrap. Unwrapping and sending native NEAR is deliberately preferred over
    // ft_transfer-ing wNEAR, because it needs no owner registration on wrap.testnet — so the only
    // token the user ever has to register for is USDC.
    if (wnearRaw > 0n) {
      return await this.step(acct, req, "unwrap", wnear.tokenId, "unwrapped", [
        { kind: "functionCall", methodName: "near_withdraw", args: { amount: wnearRaw.toString() }, gas: WITHDRAW_GAS, deposit: ONE_YOCTO },
      ]);
    }

    // Step 2: USDC. Check the receiver first so an unregistered owner costs no gas and gets a
    // message it can act on, rather than an opaque on-chain failure.
    if (usdcRaw > 0n) {
      let missing: string[];
      try {
        missing = await unregisteredTokens(this.cfg.nearRpcUrl, owner, [usdc.tokenId]);
      } catch {
        return "failed";
      }
      if (missing.length) return "unregistered_receiver";
      return await this.step(acct, req, "usdc", usdc.tokenId, "sent_usdc", [
        { kind: "functionCall", methodName: "ft_transfer", args: { receiver_id: owner, amount: usdcRaw.toString() }, gas: WITHDRAW_GAS, deposit: ONE_YOCTO },
      ]);
    }

    // Step 3: native NEAR, less the floor that keeps the account alive and paid for.
    if (native > WITHDRAW_FLOOR_YOCTO) {
      return await this.step(acct, req, "near", owner, "sent_near", [{ kind: "transfer", deposit: native - WITHDRAW_FLOOR_YOCTO }]);
    }

    return "done";
  }

  /** Sign one step, and broadcast it unless EXECUTION_ENABLED is off. */
  private async step(
    acct: { accountId: string; publicKey: string; secretKey: Uint8Array },
    req: WithdrawRequest,
    step: string,
    receiverId: string,
    ok: WithdrawOutcome,
    actions: Action[],
  ): Promise<WithdrawOutcome> {
    const key = `${req.requestId}:${step}`;
    const sent = this.sentAt.get(key);
    if (sent !== undefined && this.now() - sent < WITHDRAW_PENDING_MS) return "pending";
    try {
      return await this.signer.withNonce(acct.accountId, acct.publicKey, async (nonce, blockHash) => {
        const signed = signTransaction({ signerId: acct.accountId, receiverId, publicKey: acct.publicKey, nonce, blockHash, actions }, acct.secretKey);
        // Still build and sign with execution off, so a dry run exercises serialization and nonces.
        if (!this.cfg.executionEnabled) return { value: "simulated" as const, broadcast: false };
        this.sentAt.set(key, this.now());
        const r = await broadcast(this.cfg.nearRpcUrl, signed, acct.accountId);
        if (r.pending) return { value: "pending" as const, broadcast: true };
        if (r.failure) {
          this.sentAt.delete(key);
          return { value: "failed" as const, broadcast: true };
        }
        return { value: ok, broadcast: true };
      });
    } catch {
      return "failed";
    }
  }
}

/** Mock and live (intents) modes have no trading account to sweep. */
export class MockWithdrawer implements Withdrawer {
  async sweep(): Promise<WithdrawOutcome> {
    return "done";
  }
}

/** What the user is told, per outcome. Carries no account id and no amount. */
export function withdrawNote(outcome: WithdrawOutcome): string {
  switch (outcome) {
    case "unwrapped":
      return "Unwrapped your wrapped NEAR. The rest follows on the next run.";
    case "sent_usdc":
      return "Sent your USDC back. NEAR follows on the next run.";
    case "sent_near":
      return "Sent your NEAR back.";
    case "done":
      return `Withdrawal complete. About ${WITHDRAW_NEAR_FLOOR} NEAR stays behind to keep the trading account alive.`;
    case "pending":
      return "A withdrawal transaction is confirming on chain.";
    case "unregistered_receiver":
      return "Your account is not registered on the USDC token, so it cannot receive it yet. Register, then withdraw again.";
    case "key_not_full_access":
      return "The key that signed is not a full-access key of your account, so the request was refused.";
    case "invalid":
      return "The request expired or did not verify. Sign a new withdrawal.";
    case "simulated":
      return "EXECUTION_ENABLED=0: the withdrawal was signed but not broadcast.";
    case "no_request":
      return "No withdrawal request.";
    case "unreadable":
      return "This request was sealed to an earlier enclave key and can't be read. Sign a new withdrawal.";
    case "failed":
      return "A withdrawal step failed. It will be retried on the next run.";
  }
}

/** Which outcomes mean the request is finished with, one way or the other. */
export function withdrawStatusOf(outcome: WithdrawOutcome): "pending" | "done" | "failed" {
  if (outcome === "done") return "done";
  if (outcome === "unreadable" || outcome === "invalid" || outcome === "key_not_full_access" || outcome === "failed" || outcome === "unregistered_receiver") return "failed";
  return "pending";
}
