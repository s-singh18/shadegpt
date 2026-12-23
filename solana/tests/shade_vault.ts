// shade_vault on localnet: the owner's powers, the delegate's caps, and the begin/end swap
// sandwich, with mock_swap standing in for Jupiter. Build with `npm run build` (it enables the
// `localnet` feature that allowlists mock_swap), then `npm test`.
import * as anchor from "@anchor-lang/core";
import { BN, Program } from "@anchor-lang/core";
import {
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotent,
  createMint,
  createTransferInstruction,
  getAccount,
  getAssociatedTokenAddressSync,
  mintTo,
  transfer,
} from "@solana/spl-token";
import { expect } from "chai";
import type { ShadeVault } from "../target/types/shade_vault";
import type { MockSwap } from "../target/types/mock_swap";

const USDC = 1_000_000n; // 6 decimals
const SOL = 1_000_000_000n; // 9 decimals

describe("shade_vault", () => {
  // One commitment for everything: .rpc() otherwise confirms at "processed" while
  // sendAndConfirmTransaction simulates at "confirmed", and reads state from before the last write.
  const env = anchor.AnchorProvider.env();
  const provider = new anchor.AnchorProvider(env.connection, env.wallet, { commitment: "confirmed", preflightCommitment: "confirmed" });
  anchor.setProvider(provider);
  const conn = provider.connection;
  const vaultProgram = anchor.workspace.ShadeVault as Program<ShadeVault>;
  const swapProgram = anchor.workspace.MockSwap as Program<MockSwap>;
  const payer = (provider.wallet as anchor.Wallet).payer;

  const owner = Keypair.generate();
  const delegate = Keypair.generate();
  const stranger = Keypair.generate();
  let usdc: PublicKey;
  let sol: PublicKey;
  let other: PublicKey;
  let vault: PublicKey;
  const [pool] = PublicKey.findProgramAddressSync([Buffer.from("pool")], swapProgram.programId);

  const ata = (mint: PublicKey, who: PublicKey) => getAssociatedTokenAddressSync(mint, who, true);
  const bal = async (a: PublicKey) => (await getAccount(conn, a)).amount;

  async function fund(kp: Keypair, sol = 2) {
    const sig = await conn.requestAirdrop(kp.publicKey, sol * LAMPORTS_PER_SOL);
    await conn.confirmTransaction(sig, "confirmed");
  }

  async function expectFail(p: Promise<unknown>, code: string) {
    try {
      await p;
    } catch (e) {
      const err = e as { logs?: string[]; transactionLogs?: string[]; message?: string };
      const text = `${String(err.message)} ${(err.logs ?? err.transactionLogs ?? []).join("\n")}`;
      expect(text, text).to.contain(code);
      return;
    }
    expect.fail(`expected ${code}`);
  }

  const send = (ixs: TransactionInstruction[], signers: Keypair[]) => sendAndConfirmTransaction(conn, new Transaction().add(...ixs), signers, { commitment: "confirmed" });

  function beginIx(p: { amountIn: bigint; minOut: bigint; inMint?: PublicKey; outMint?: PublicKey; signer?: Keypair }) {
    const inMint = p.inMint ?? usdc;
    const outMint = p.outMint ?? sol;
    const signer = p.signer ?? delegate;
    return vaultProgram.methods
      .beginSwap(new BN(p.amountIn.toString()), new BN(p.minOut.toString()))
      .accountsStrict({
        delegate: signer.publicKey,
        vault,
        inMint,
        outMint,
        vaultIn: ata(inMint, vault),
        vaultOut: ata(outMint, vault),
        delegateIn: ata(inMint, signer.publicKey),
        instructions: SYSVAR_INSTRUCTIONS_PUBKEY,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .instruction();
  }

  function endIx(p: { inMint?: PublicKey; outMint?: PublicKey; signer?: Keypair } = {}) {
    const inMint = p.inMint ?? usdc;
    const outMint = p.outMint ?? sol;
    const signer = p.signer ?? delegate;
    return vaultProgram.methods
      .endSwap()
      .accountsStrict({
        delegate: signer.publicKey,
        vault,
        vaultIn: ata(inMint, vault),
        vaultOut: ata(outMint, vault),
        delegateIn: ata(inMint, signer.publicKey),
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .instruction();
  }

  function mockSwapIx(p: { amountIn: bigint; amountOut: bigint; inMint?: PublicKey; outMint?: PublicKey; destination?: PublicKey }) {
    const inMint = p.inMint ?? usdc;
    const outMint = p.outMint ?? sol;
    return swapProgram.methods
      .swap(new BN(p.amountIn.toString()), new BN(p.amountOut.toString()))
      .accountsStrict({
        user: delegate.publicKey,
        pool,
        inMint,
        outMint,
        userIn: ata(inMint, delegate.publicKey),
        reserveIn: ata(inMint, pool),
        reserveOut: ata(outMint, pool),
        destination: p.destination ?? ata(outMint, vault),
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .instruction();
  }

  /** begin → mock swap → end, as the agent would send it with Jupiter in the middle. */
  async function swap(p: { amountIn: bigint; minOut: bigint; swapIn?: bigint; payOut: bigint; destination?: PublicKey }) {
    return send(
      [await beginIx(p), await mockSwapIx({ amountIn: p.swapIn ?? p.amountIn, amountOut: p.payOut, destination: p.destination }), await endIx()],
      [delegate],
    );
  }

  const setDelegate = (caps: { mint: PublicKey; maxIn: bigint }[], maxTradesPerDay: number, d: PublicKey = delegate.publicKey, signer: Keypair = owner) =>
    vaultProgram.methods
      .setDelegate(
        d,
        caps.map((c) => ({ mint: c.mint, maxIn: new BN(c.maxIn.toString()) })),
        maxTradesPerDay,
      )
      .accountsStrict({ owner: signer.publicKey, vault })
      .signers([signer])
      .rpc();

  before(async () => {
    await Promise.all([fund(owner), fund(delegate), fund(stranger)]);
    usdc = await createMint(conn, payer, payer.publicKey, null, 6);
    sol = await createMint(conn, payer, payer.publicKey, null, 9);
    other = await createMint(conn, payer, payer.publicKey, null, 6);
    [vault] = PublicKey.findProgramAddressSync([Buffer.from("vault"), owner.publicKey.toBuffer()], vaultProgram.programId);
    // The swap venue's reserves, and every account the tests touch.
    for (const m of [usdc, sol, other]) {
      await createAssociatedTokenAccountIdempotent(conn, payer, m, pool, {}, TOKEN_PROGRAM_ID, undefined, true);
      await mintTo(conn, payer, m, ata(m, pool), payer, 1_000_000n * SOL);
      await createAssociatedTokenAccountIdempotent(conn, payer, m, owner.publicKey);
      await createAssociatedTokenAccountIdempotent(conn, payer, m, delegate.publicKey);
      await createAssociatedTokenAccountIdempotent(conn, payer, m, stranger.publicKey);
    }
    await mintTo(conn, payer, usdc, ata(usdc, owner.publicKey), payer, 10_000n * USDC);
  });

  it("creates a vault the owner holds", async () => {
    await vaultProgram.methods.initVault().accountsStrict({ owner: owner.publicKey, vault, systemProgram: SystemProgram.programId }).signers([owner]).rpc();
    for (const m of [usdc, sol, other]) await createAssociatedTokenAccountIdempotent(conn, owner, m, vault, {}, TOKEN_PROGRAM_ID, undefined, true);
    const v = await vaultProgram.account.vault.fetch(vault);
    expect(v.owner.toBase58()).to.equal(owner.publicKey.toBase58());
    expect(v.delegate).to.equal(null);
    expect(v.mode).to.equal(0);
    expect(v.swap).to.equal(null);
  });

  it("takes a deposit as a plain token transfer", async () => {
    await transfer(conn, owner, ata(usdc, owner.publicKey), ata(usdc, vault), owner, 1_000n * USDC);
    expect(await bal(ata(usdc, vault))).to.equal(1_000n * USDC);
  });

  const withdraw = (amount: bigint, signer: Keypair, mint = usdc, to?: PublicKey) =>
    vaultProgram.methods
      .withdraw(new BN(amount.toString()))
      .accountsStrict({ owner: signer.publicKey, vault, mint, vaultToken: ata(mint, vault), ownerToken: to ?? ata(mint, signer.publicKey), tokenProgram: TOKEN_PROGRAM_ID })
      .signers([signer])
      .rpc();

  it("lets the owner withdraw, and no one else", async () => {
    await withdraw(100n * USDC, owner);
    expect(await bal(ata(usdc, vault))).to.equal(900n * USDC);
    await expectFail(withdraw(1n, stranger), "ConstraintSeeds");
    await expectFail(withdraw(1n, delegate), "ConstraintSeeds");
    // The owner cannot send it anywhere but to themselves.
    await expectFail(withdraw(1n, owner, usdc, ata(usdc, stranger.publicKey)), "ConstraintTokenOwner");
  });

  it("refuses bad caps and a delegate set by anyone but the owner", async () => {
    await expectFail(setDelegate([], 5), "BadCaps");
    await expectFail(setDelegate([{ mint: usdc, maxIn: 0n }], 5), "BadCaps");
    await expectFail(setDelegate([{ mint: usdc, maxIn: 1n }, { mint: usdc, maxIn: 2n }], 5), "BadCaps");
    await expectFail(setDelegate([{ mint: usdc, maxIn: 1n }], 0), "BadCaps");
    await expectFail(setDelegate([{ mint: usdc, maxIn: 1n }], 5, owner.publicKey), "BadDelegate");
    await expectFail(setDelegate([{ mint: usdc, maxIn: 1n }], 5, stranger.publicKey, stranger), "ConstraintSeeds");
  });

  it("swaps within the caps, and the output lands in the vault", async () => {
    await setDelegate(
      [
        { mint: usdc, maxIn: 200n * USDC },
        { mint: sol, maxIn: 2n * SOL },
      ],
      3,
    );
    await swap({ amountIn: 100n * USDC, minOut: SOL / 2n, payOut: (SOL * 6n) / 10n });
    expect(await bal(ata(usdc, vault))).to.equal(800n * USDC);
    expect(await bal(ata(sol, vault))).to.equal((SOL * 6n) / 10n);
    expect(await bal(ata(usdc, delegate.publicKey))).to.equal(0n);
    const v = await vaultProgram.account.vault.fetch(vault);
    expect(v.tradesToday).to.equal(1);
    expect(v.swap).to.equal(null);
  });

  it("returns input the route did not use", async () => {
    await swap({ amountIn: 100n * USDC, swapIn: 60n * USDC, minOut: 1n, payOut: SOL / 10n });
    expect(await bal(ata(usdc, vault))).to.equal(740n * USDC);
    expect(await bal(ata(usdc, delegate.publicKey))).to.equal(0n);
  });

  it("refuses a trade over the per-trade cap or in a mint the caps don't name", async () => {
    await expectFail(swap({ amountIn: 201n * USDC, minOut: 1n, payOut: SOL }), "OverTradeCap");
    await expectFail(send([await beginIx({ amountIn: 1n, minOut: 1n, outMint: other }), await endIx({ outMint: other })], [delegate]), "MintNotAllowed");
  });

  it("refuses output below min_out, or paid anywhere but the vault", async () => {
    await expectFail(swap({ amountIn: 10n * USDC, minOut: SOL, payOut: SOL / 2n }), "OutputShort");
    await expectFail(swap({ amountIn: 10n * USDC, minOut: 1n, payOut: SOL, destination: ata(sol, delegate.publicKey) }), "OutputShort");
  });

  it("refuses a begin_swap with no end_swap, or anything off the allowlist in between", async () => {
    await expectFail(send([await beginIx({ amountIn: 10n * USDC, minOut: 1n }), await mockSwapIx({ amountIn: 10n * USDC, amountOut: 1n })], [delegate]), "NoEndSwap");
    const steal = createTransferInstruction(ata(usdc, delegate.publicKey), ata(usdc, stranger.publicKey), delegate.publicKey, 10n * USDC);
    await expectFail(send([await beginIx({ amountIn: 10n * USDC, minOut: 1n }), steal, await endIx()], [delegate]), "ProgramNotAllowed");
    const sysTransfer = SystemProgram.transfer({ fromPubkey: delegate.publicKey, toPubkey: stranger.publicKey, lamports: 1 });
    await expectFail(send([await beginIx({ amountIn: 10n * USDC, minOut: 1n }), sysTransfer, await endIx()], [delegate]), "ProgramNotAllowed");
    // Our own program may only appear as the end_swap.
    const ownerWithdraw = await vaultProgram.methods
      .withdraw(new BN(1))
      .accountsStrict({ owner: owner.publicKey, vault, mint: usdc, vaultToken: ata(usdc, vault), ownerToken: ata(usdc, owner.publicKey), tokenProgram: TOKEN_PROGRAM_ID })
      .instruction();
    await expectFail(send([await beginIx({ amountIn: 10n * USDC, minOut: 1n }), ownerWithdraw, await endIx()], [delegate, owner]), "BadSandwich");
    expect(await bal(ata(usdc, vault))).to.equal(740n * USDC);
  });

  it("refuses an end_swap with nothing open", async () => {
    await expectFail(send([await endIx()], [delegate]), "NoSwapOpen");
  });

  it("stops at the daily trade cap", async () => {
    await swap({ amountIn: 10n * USDC, minOut: 1n, payOut: SOL / 100n });
    await expectFail(swap({ amountIn: 10n * USDC, minOut: 1n, payOut: SOL / 100n }), "DailyTradeCap");
  });

  it("refuses any signer but the delegate", async () => {
    await expectFail(send([await beginIx({ amountIn: 1n, minOut: 1n, signer: stranger }), await endIx({ signer: stranger })], [stranger]), "NotDelegate");
  });

  it("revoke cuts the delegate off, and the owner can still take everything", async () => {
    await vaultProgram.methods.revokeDelegate().accountsStrict({ owner: owner.publicKey, vault }).signers([owner]).rpc();
    await expectFail(swap({ amountIn: 1n, minOut: 1n, payOut: 1n }), "NotDelegate");
    const usdcLeft = await bal(ata(usdc, vault));
    const solLeft = await bal(ata(sol, vault));
    await withdraw(usdcLeft, owner);
    await withdraw(solLeft, owner, sol);
    expect(await bal(ata(usdc, vault))).to.equal(0n);
    expect(await bal(ata(sol, vault))).to.equal(0n);
    expect(await bal(ata(sol, owner.publicKey))).to.equal(solLeft);
  });
});
