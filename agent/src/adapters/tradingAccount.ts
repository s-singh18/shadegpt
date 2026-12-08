// The agent's side of the trading account: which account it is, and adding the user's recovery key.
//
// The trading account is the NEAR-implicit account of the enclave's per-user trading key (see
// packages/shared/src/trading.ts). The user creates it by funding it: a plain Transfer, the one
// thing every wallet signs. At that moment the enclave's key is the ONLY key on it, which is the
// activation window this module closes: once the account exists, the agent adds the user's
// recovery key by signing an AddKey as the account itself (AddKey only requires
// predecessor == receiver; the key being added signs nothing).
//
// Which key is never the agent's choice. It adds exactly the key named in the user's signed
// recovery authorization (packages/shared/src/recovery.ts), and only once independent RPCs agree
// that key is full access on the owner's account. Until some key other than the agent's is on the
// account, the market reports zero balance and the executor refuses to broadcast, so nothing is
// traded from an account the user could not recover.
//
// AddKey is not a trade, so guardrails.ts does not see it. It is kept out of the trade path on
// purpose, and gated by EXECUTION_ENABLED like every other chain write.
import { type RecoveryAuth, implicitAccountId, verifyRecoveryAuth } from "@shade/shared";
import type { AgentConfig } from "../config";
import { fullAccessKeysQuorum } from "./near";
import { type TxSigner, broadcast, signTransaction } from "./nearTx";

export interface TradingAccount {
  /** The implicit account id: hex of publicKey. */
  accountId: string;
  publicKey: string;
  secretKey: Uint8Array;
}

/** Owner account id → the agent's trading account for it. */
export type TradingAccountResolver = (ownerAccountId: string) => TradingAccount;

export function tradingAccountResolver(tradingKeyFor: (accountId: string) => { secretKey: Uint8Array; publicKey: string }): TradingAccountResolver {
  return (owner) => {
    const k = tradingKeyFor(owner);
    return { accountId: implicitAccountId(k.publicKey), publicKey: k.publicKey, secretKey: k.secretKey };
  };
}

/** Whether any full-access key other than the agent's is on the account: the user's way out. */
export function hasRecoveryKey(fullAccessKeys: readonly string[], agentPublicKey: string): boolean {
  return fullAccessKeys.some((k) => k !== agentPublicKey);
}

export const ACTIVATION_OUTCOMES = [
  "unfunded",
  "active",
  "added",
  "simulated",
  "no_authorization",
  "key_not_full_access",
  "pending",
  "failed",
] as const;
export type ActivationOutcome = (typeof ACTIVATION_OUTCOMES)[number];

export interface Activator {
  /** Bring the owner's trading account to "has a recovery key", if it needs it and may. */
  activate(ownerAccountId: string, auth: RecoveryAuth | null): Promise<ActivationOutcome>;
}

/** After broadcasting an AddKey, wait this long for it to show at finality before trying again. */
export const ACTIVATION_PENDING_MS = 3 * 60_000;

export class TradingAccountActivator implements Activator {
  /** Trading account id → when its AddKey was last broadcast. RAM only: a restart may resend, which AddKeyAlreadyExists makes harmless. */
  private readonly sentAt = new Map<string, number>();

  constructor(
    private readonly cfg: AgentConfig,
    private readonly resolve: TradingAccountResolver,
    private readonly signer: TxSigner,
    private readonly now: () => number = Date.now,
  ) {}

  async activate(owner: string, auth: RecoveryAuth | null): Promise<ActivationOutcome> {
    const acct = this.resolve(owner);
    let onAccount: string[] | null;
    try {
      onAccount = await fullAccessKeysQuorum(this.cfg.nearRpcCheckUrls, acct.accountId);
    } catch {
      return "failed";
    }
    if (onAccount === null) return "unfunded";
    if (hasRecoveryKey(onAccount, acct.publicKey)) return "active";

    const sent = this.sentAt.get(acct.accountId);
    if (sent !== undefined && this.now() - sent < ACTIVATION_PENDING_MS) return "pending";

    if (!auth || !verifyRecoveryAuth(auth, owner, acct.accountId)) return "no_authorization";
    let ownerKeys: string[] | null;
    try {
      ownerKeys = await fullAccessKeysQuorum(this.cfg.nearRpcCheckUrls, owner);
    } catch {
      return "failed";
    }
    // Also what proves the owner id is the user's: only a full-access key of that account could
    // have produced this authorization.
    if (!ownerKeys?.includes(auth.recoveryPublicKey)) return "key_not_full_access";

    try {
      return await this.signer.withNonce(acct.accountId, acct.publicKey, async (nonce, blockHash) => {
        const signed = signTransaction(
          {
            signerId: acct.accountId,
            receiverId: acct.accountId,
            publicKey: acct.publicKey,
            nonce,
            blockHash,
            actions: [{ kind: "addFullAccessKey", publicKey: auth.recoveryPublicKey }],
          },
          acct.secretKey,
        );
        if (!this.cfg.executionEnabled) return { value: "simulated" as const, broadcast: false };
        this.sentAt.set(acct.accountId, this.now());
        const r = await broadcast(this.cfg.nearRpcUrl, signed, acct.accountId);
        if (r.pending) return { value: "pending" as const, broadcast: true };
        if (r.failure) {
          // Already there: an earlier attempt landed after we stopped waiting for it.
          if (r.failure.includes("AddKeyAlreadyExists")) return { value: "active" as const, broadcast: true };
          this.sentAt.delete(acct.accountId);
          return { value: "failed" as const, broadcast: true };
        }
        return { value: "added" as const, broadcast: true };
      });
    } catch {
      return "failed";
    }
  }
}

/** Mock and live (intents) modes have no trading account: nothing to activate. */
export class MockActivator implements Activator {
  async activate(): Promise<ActivationOutcome> {
    return "active";
  }
}
