// After the owner names the agent, its copy of the balance stays sealed to the owner's key until the
// ledger's next MPC step. The browser can tell: that copy still opens with the owner's key.
import { x25519 } from "@noble/curves/ed25519.js";
import { type PrivateAccount, ledgerAccount } from "@shade/shared/privateAccount";
import { type LedgerState, ledgerCipher, ledgerCommitment } from "@shade/shared/shadePool";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/client/solana", () => ({ SOLANA_CLUSTER: "devnet", SPL: { USDC: { mint: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU" } }, rpc: {} }));
const { agentCopyPending } = await import("@/lib/client/shadePool");

const mxeSecret = x25519.utils.randomSecretKey();
const mxe = x25519.getPublicKey(mxeSecret);
const owner = x25519.utils.randomSecretKey();
const agent = x25519.utils.randomSecretKey();
const bal = { quote: 300_000n, base: 45_000_000n, shares: 7n, salt: 12345n };

/** What a circuit stores: the opening sealed by the MXE to `to`. */
function seal(to: Uint8Array) {
  const nonce = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const cts = ledgerCipher(mxeSecret, to).encrypt([bal.quote, bal.base, bal.shares, bal.salt, 1n], nonce);
  return { nonce: BigInt(`0x${Buffer.from(nonce).reverse().toString("hex")}`), ciphertexts: cts.map((c) => Uint8Array.from(c)) };
}

function ledger(agentSealedTo: Uint8Array, delegate: string | null, over: Partial<LedgerState> = {}): PrivateAccount {
  const l: LedgerState = {
    opening: seal(x25519.getPublicKey(owner)),
    agentOpening: seal(agentSealedTo),
    commitment: ledgerCommitment(bal.quote, bal.base, bal.shares, bal.salt),
    pool: "ABTgGhcjq6z7jH6HzWHMjt7jBA9WkvS5H1CsHoh6SYB4",
    owner: "2H89jijHWbib5JkzX5xznfwqJDKcPXj2ssyip3uyWaB4",
    x25519: x25519.getPublicKey(owner),
    delegate,
    delegateX25519: delegate ? x25519.getPublicKey(agent) : new Uint8Array(32),
    maxInQuote: 1n,
    maxInBase: 1n,
    maxTradesPerDay: 1,
    delegateCanProvide: false,
    day: 0n,
    tradesToday: 0,
    swapEpoch: 0n,
    funded: true,
    pendingSince: 0n,
    exited: false,
    exitShares: 0n,
    ...over,
  };
  return ledgerAccount(l, { address: l.pool, state: { epoch: 1n } } as Parameters<typeof ledgerAccount>[1]);
}

const DELEGATE = "7UkzM2tYg2h4B8UhNpdWsDjhshoptSzVcxZdwE8vdgbL";

describe("agentCopyPending", () => {
  it("named, but the copy still opens with the owner's key: pending", () => {
    expect(agentCopyPending(ledger(x25519.getPublicKey(owner), DELEGATE), owner, mxe)).toBe(true);
  });
  it("re-sealed to the agent at the next MPC step: not pending", () => {
    expect(agentCopyPending(ledger(x25519.getPublicKey(agent), DELEGATE), owner, mxe)).toBe(false);
  });
  it("no delegate, or nothing deposited: not pending", () => {
    expect(agentCopyPending(ledger(x25519.getPublicKey(owner), null), owner, mxe)).toBe(false);
    expect(agentCopyPending(ledger(x25519.getPublicKey(owner), DELEGATE, { funded: false }), owner, mxe)).toBe(false);
  });
});
