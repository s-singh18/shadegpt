import { ed25519 } from "@noble/curves/ed25519.js";
import { AccountRole, createNoopSigner, getAddressEncoder, address } from "@solana/kit";
import { describe, expect, it } from "vitest";
import {
  LOCALNET_VAULT_PROGRAM_ID,
  SYSTEM_PROGRAM,
  accountDiscriminator,
  ataAddress,
  beginSwapIx,
  decodeVault,
  endSwapIx,
  initVaultIx,
  ixDiscriminator,
  revokeDelegateIx,
  setDelegateIx,
  setDelegateIxs,
  signAgentSolanaDelegateStatement,
  solanaAddress,
  toB64,
  vaultAddress,
  verifyAgentSolanaDelegateStatement,
  withdrawIx,
} from "../src/index";
import idl from "./fixtures/shade_vault.idl.json";

// Golden addresses from the Solana CLI:
//   solana find-program-derived-address <program> string:vault pubkey:<owner>
//   spl-token address --token <USDC> --owner <owner> --verbose
const OWNER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const A = "So11111111111111111111111111111111111111112";
const B = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";

type IdlIx = { name: string; discriminator: number[]; accounts: { name: string; writable?: boolean; signer?: boolean }[]; args: unknown[] };

describe("vault addresses", () => {
  it("derives the vault PDA and ATAs the CLI derives", async () => {
    expect(await vaultAddress(LOCALNET_VAULT_PROGRAM_ID, OWNER)).toBe("51iACfQPTY354hyL4z8ythieAw1TLhEPMG16aad3ivEv");
    expect(await ataAddress(OWNER, USDC)).toBe("FGETo8T8wMcN2wCjav8VK6eh3dLk63evNDPxzLSJra8B");
  });

  it("matches the program id the IDL was built with", () => {
    expect(idl.address).toBe(LOCALNET_VAULT_PROGRAM_ID);
  });
});

describe("vault instructions match the program's IDL", () => {
  const p = LOCALNET_VAULT_PROGRAM_ID;
  const swap = { programId: p, delegate: OWNER, vault: OWNER, inMint: A, outMint: B, vaultIn: A, vaultOut: B, delegateIn: A };
  const built: Record<string, ReturnType<typeof initVaultIx>> = {
    init_vault: initVaultIx({ programId: p, owner: OWNER, vault: OWNER }),
    withdraw: withdrawIx({ programId: p, owner: OWNER, vault: OWNER, mint: A, vaultToken: A, ownerToken: B, amount: 5n }),
    set_delegate: setDelegateIx({ programId: p, owner: OWNER, vault: OWNER, delegate: A, caps: [{ mint: A, maxIn: 1n }], maxTradesPerDay: 3 }),
    revoke_delegate: revokeDelegateIx({ programId: p, owner: OWNER, vault: OWNER }),
    begin_swap: beginSwapIx({ ...swap, amountIn: 7n, minOut: 9n }),
    end_swap: endSwapIx(swap),
  };

  it("covers every instruction", () => {
    expect(Object.keys(built).sort()).toEqual((idl.instructions as IdlIx[]).map((i) => i.name).sort());
  });

  for (const ix of idl.instructions as IdlIx[]) {
    it(`${ix.name}: discriminator, account roles`, () => {
      expect([...ixDiscriminator(ix.name)]).toEqual(ix.discriminator);
      const b = built[ix.name]!;
      expect([...b.data!.slice(0, 8)]).toEqual(ix.discriminator);
      expect(b.accounts!.length).toBe(ix.accounts.length);
      ix.accounts.forEach((a, i) => {
        const role = b.accounts![i]!.role;
        const want = (a.signer ? 2 : 0) + (a.writable ? 1 : 0);
        expect(role, `${ix.name}.${a.name}`).toBe(want as AccountRole);
      });
    });
  }

  it("encodes arguments in borsh order", () => {
    const enc = getAddressEncoder();
    const w = built.withdraw!.data!;
    expect(w.length).toBe(16);
    expect(new DataView(w.buffer, w.byteOffset).getBigUint64(8, true)).toBe(5n);
    const s = built.set_delegate!.data!;
    // disc | delegate | vec len u32 | (mint, u64) | u16
    expect(s.length).toBe(8 + 32 + 4 + 40 + 2);
    expect([...s.slice(8, 40)]).toEqual([...enc.encode(address(A))]);
    expect(new DataView(s.buffer, s.byteOffset).getUint32(40, true)).toBe(1);
    expect(new DataView(s.buffer, s.byteOffset).getUint16(84, true)).toBe(3);
    const bs = built.begin_swap!.data!;
    expect(new DataView(bs.buffer, bs.byteOffset).getBigUint64(8, true)).toBe(7n);
    expect(new DataView(bs.buffer, bs.byteOffset).getBigUint64(16, true)).toBe(9n);
  });

  it("puts the vault at index 1 of end_swap, where begin_swap's check reads it", () => {
    expect(built.end_swap!.accounts![1]!.address).toBe(OWNER);
  });

  it("refuses an empty or oversized cap list", () => {
    expect(() => setDelegateIx({ programId: p, owner: OWNER, vault: OWNER, delegate: A, caps: [], maxTradesPerDay: 1 })).toThrow();
    const five = Array.from({ length: 5 }, () => ({ mint: A, maxIn: 1n }));
    expect(() => setDelegateIx({ programId: p, owner: OWNER, vault: OWNER, delegate: A, caps: five, maxTradesPerDay: 1 })).toThrow();
  });
});

describe("setDelegateIxs fee top-up", () => {
  const owner = createNoopSigner(address(OWNER));
  const caps = [{ mint: USDC, maxIn: 1n }];

  it("defaults to the full top-up (set_delegate + a transfer)", async () => {
    const ixs = await setDelegateIxs({ programId: LOCALNET_VAULT_PROGRAM_ID, owner, delegate: A, caps, maxTradesPerDay: 1 });
    expect(ixs).toHaveLength(2);
  });

  it("omits the transfer when the top-up is zero (re-delegating a funded key)", async () => {
    const ixs = await setDelegateIxs({ programId: LOCALNET_VAULT_PROGRAM_ID, owner, delegate: A, caps, maxTradesPerDay: 1, feeTopUpLamports: 0n });
    expect(ixs).toHaveLength(1);
  });

  it("includes a partial top-up when the key is short", async () => {
    const ixs = await setDelegateIxs({ programId: LOCALNET_VAULT_PROGRAM_ID, owner, delegate: A, caps, maxTradesPerDay: 1, feeTopUpLamports: 1_000n });
    expect(ixs).toHaveLength(2);
  });
});

describe("decodeVault", () => {
  const enc = getAddressEncoder();
  const key = (a: string) => [...enc.encode(address(a))];
  const u64 = (n: bigint) => {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, n, true);
    return [...b];
  };
  const u16 = (n: number) => [n & 0xff, n >> 8];
  const i64 = (n: bigint) => {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigInt64(0, n, true);
    return [...b];
  };
  const emptyCap = [...key(SYSTEM_PROGRAM), ...u64(0n)];

  it("matches the IDL's account discriminator", () => {
    expect([...accountDiscriminator("Vault")]).toEqual(idl.accounts[0]!.discriminator);
  });

  it("reads a vault with a delegate and no open swap", () => {
    const bytes = new Uint8Array([
      ...accountDiscriminator("Vault"),
      ...key(OWNER),
      1,
      ...key(A),
      ...key(USDC),
      ...u64(200_000_000n),
      ...key(A),
      ...u64(2_000_000_000n),
      ...emptyCap,
      ...emptyCap,
      ...u16(10),
      ...i64(20_445n),
      ...u16(3),
      0,
      0,
      254,
      // trailing space the account reserves for a Some swap
      ...new Array(96).fill(0),
    ]);
    const v = decodeVault(bytes);
    expect(v.owner).toBe(OWNER);
    expect(v.delegate).toBe(A);
    expect(v.caps).toEqual([
      { mint: USDC, maxIn: 200_000_000n },
      { mint: A, maxIn: 2_000_000_000n },
    ]);
    expect(v.maxTradesPerDay).toBe(10);
    expect(v.day).toBe(20_445n);
    expect(v.tradesToday).toBe(3);
    expect(v.swap).toBeNull();
    expect(v.mode).toBe(0);
    expect(v.bump).toBe(254);
  });

  it("reads a vault with no delegate (the Option shifts every later field)", () => {
    const caps = [...emptyCap, ...emptyCap, ...emptyCap, ...emptyCap];
    const bytes = new Uint8Array([...accountDiscriminator("Vault"), ...key(OWNER), 0, ...caps, ...u16(0), ...i64(0n), ...u16(0), 1, ...key(A), ...key(B), ...u64(1n), ...u64(2n), ...u64(3n), ...u64(4n), 0, 7]);
    const v = decodeVault(bytes);
    expect(v.delegate).toBeNull();
    expect(v.caps).toEqual([]);
    expect(v.swap).toEqual({ inMint: A, outMint: B, amountIn: 1n, minOut: 2n, outBefore: 3n, delegateInBefore: 4n });
    expect(v.bump).toBe(7);
  });

  it("refuses another account type", () => {
    expect(() => decodeVault(new Uint8Array(200))).toThrow(/not a shade_vault/);
  });
});

describe("AgentSolanaDelegateStatement", () => {
  const identity = ed25519.utils.randomSecretKey();
  const identityPub = toB64(ed25519.getPublicKey(identity));
  const delegate = solanaAddress(ed25519.getPublicKey(ed25519.utils.randomSecretKey()));

  it("verifies for the account it names, under the identity that signed it", () => {
    const s = signAgentSolanaDelegateStatement(identity, OWNER, delegate);
    expect(verifyAgentSolanaDelegateStatement(s, identityPub, OWNER)).toBe(true);
    expect(verifyAgentSolanaDelegateStatement(s, identityPub, USDC)).toBe(false);
    expect(verifyAgentSolanaDelegateStatement(s, toB64(ed25519.getPublicKey(ed25519.utils.randomSecretKey())), OWNER)).toBe(false);
  });

  it("refuses a swapped delegate or a malformed one", () => {
    const s = signAgentSolanaDelegateStatement(identity, OWNER, delegate);
    expect(verifyAgentSolanaDelegateStatement({ ...s, delegate: A }, identityPub, OWNER)).toBe(false);
    expect(verifyAgentSolanaDelegateStatement(signAgentSolanaDelegateStatement(identity, OWNER, "short"), identityPub, OWNER)).toBe(false);
  });

  it("binds the shade_pool ledger key into the signature (v2)", () => {
    const ledger = "ab".repeat(32);
    const s = signAgentSolanaDelegateStatement(identity, OWNER, delegate, ledger);
    expect(s.ledgerX25519).toBe(ledger);
    expect(verifyAgentSolanaDelegateStatement(s, identityPub, OWNER)).toBe(true);
    // A server swapping in a ledger key of its own, or dropping it, breaks the signature.
    expect(verifyAgentSolanaDelegateStatement({ ...s, ledgerX25519: "cd".repeat(32) }, identityPub, OWNER)).toBe(false);
    const { ledgerX25519: _dropped, ...v1 } = s;
    expect(verifyAgentSolanaDelegateStatement(v1, identityPub, OWNER)).toBe(false);
  });
});
