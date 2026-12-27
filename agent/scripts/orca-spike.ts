/**
 * Spike: does Orca's Whirlpools SDK (@orca-so/whirlpools) build working transactions with our
 * @solana/kit v8? Builds an open-position tx (~$50, ±5% range) and a ~$10 USDC->SOL swap on the
 * mainnet SOL/USDC 0.04% Whirlpool, then SIMULATES both (sigVerify off, blockhash replaced).
 * Nothing is sent. No private keys: the owner is a noop signer over a well-known funded address.
 *
 *   cd agent && npx tsx scripts/orca-spike.ts [ownerAddress]
 */
import {
  fetchConcentratedLiquidityPool,
  fetchPositionsForOwner,
  openPositionInstructions,
  swapInstructions,
} from "@orca-so/whirlpools";
import {
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createSolanaRpc,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getTransactionEncoder,
  partiallySignTransactionMessageWithSigners,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Instruction,
  type TransactionSigner,
} from "@solana/kit";

const RPC_URL = process.env.SOLANA_RPC_URL ?? "https://api.mainnet-beta.solana.com";
const POOL = address("Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE");
const SOL = address("So11111111111111111111111111111111111111112");
const USDC = address("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const WHIRLPOOL_PROGRAM = address("whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc");
const MAX_TX_BYTES = 1232;

// Public exchange hot wallets; the first with enough SOL and USDC is used as the (noop) owner.
const CANDIDATES = [
  "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM",
  "5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9",
  "H8sMJSCQxfKiFTCfDR3DUMLPwcRbM61LGFJ8N4dK3WjS",
  "GJRs4FwHtemZ5ZE9x3FNvJ8TMwitKTh21yxdRPqn7npE",
  "2ojv9BAiHUrvsm9gxDe7fJSzbNZSJcxZvf8dqmWGHG8S",
];

const rpc = createSolanaRpc(RPC_URL);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function balances(owner: Address) {
  const sol = (await rpc.getBalance(owner).send()).value;
  const usdc = await rpc
    .getTokenAccountsByOwner(owner, { mint: USDC }, { encoding: "jsonParsed" })
    .send();
  let usdcRaw = 0n;
  for (const a of usdc.value) {
    const info = (a.account.data as { parsed: { info: { tokenAmount: { amount: string } } } }).parsed.info;
    usdcRaw += BigInt(info.tokenAmount.amount);
  }
  return { sol, usdcRaw };
}

async function pickOwner(): Promise<Address> {
  const list = process.argv[2] ? [process.argv[2]] : CANDIDATES;
  for (const c of list) {
    const a = address(c);
    const { sol, usdcRaw } = await balances(a);
    console.log(`candidate ${c}: ${Number(sol) / 1e9} SOL, ${Number(usdcRaw) / 1e6} USDC`);
    if (sol > 10n * 10n ** 9n && usdcRaw > 1_000n * 10n ** 6n) return a;
    await sleep(300);
  }
  throw new Error("no candidate holds enough SOL and USDC");
}

async function simulate(
  label: string,
  signer: TransactionSigner,
  instructions: Instruction[],
  watch: Address[] = [],
) {
  const { value: latest } = await rpc.getLatestBlockhash().send();
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(signer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(latest, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  // Noop signer contributes no signature; SDK-generated keypair signers (position mint,
  // temporary wSOL account) do sign.
  const signed = await partiallySignTransactionMessageWithSigners(msg);
  const unsignedCompiled = compileTransaction(msg);
  const bytes = getTransactionEncoder().encode(signed);
  const keys = new Set<string>();
  for (const ix of instructions) {
    keys.add(ix.programAddress);
    for (const acc of ix.accounts ?? []) keys.add(acc.address);
  }
  keys.add(signer.address);
  console.log(`\n=== ${label} ===`);
  console.log(`instructions: ${instructions.length}`);
  console.log(`unique accounts (incl. programs): ${keys.size}`);
  console.log(`signers required: ${Object.keys(unsignedCompiled.signatures).length}`);
  console.log(`serialized size: ${bytes.length} bytes (limit ${MAX_TX_BYTES}) ${bytes.length <= MAX_TX_BYTES ? "OK" : "TOO BIG"}`);

  const wire = getBase64EncodedWireTransaction(signed);
  const sim = await rpc
    .simulateTransaction(wire, {
      encoding: "base64",
      sigVerify: false,
      replaceRecentBlockhash: true,
      commitment: "processed",
      ...(watch.length ? { accounts: { addresses: watch, encoding: "base64" as const } } : {}),
    })
    .send();
  const v = sim.value;
  console.log(`err: ${JSON.stringify(v.err, (_k, x) => (typeof x === "bigint" ? x.toString() : x))}`);
  console.log(`units consumed: ${v.unitsConsumed}`);
  const logs = v.logs ?? [];
  console.log(`logs (last 12 of ${logs.length}):`);
  for (const l of logs.slice(-12)) console.log(`  ${l}`);
  // The conditional `accounts` option narrows the result type to never; read it loosely.
  const postAccounts = (v as { accounts?: readonly ({ lamports: bigint } | null)[] | null }).accounts;
  if (watch.length && postAccounts) {
    let total = 0n;
    watch.forEach((a, i) => {
      const lam = postAccounts[i]?.lamports ?? 0n;
      total += BigInt(lam);
      console.log(`  post-sim lamports ${a}: ${lam}`);
    });
    console.log(`  rent locked in new position accounts (refundable on close): ${total} lamports = ${Number(total) / 1e9} SOL`);
  }
  return v.err == null;
}

async function main() {
  console.log(`rpc ${RPC_URL}`);
  const ownerAddr = await pickOwner();
  const owner = createNoopSigner(ownerAddr);
  console.log(`owner (noop signer): ${ownerAddr}`);

  // Fetch the pool (by mints + tick spacing 4) and check it is the one we expect.
  const pool = await fetchConcentratedLiquidityPool(rpc, SOL, USDC, 4);
  if (!pool.initialized) throw new Error("pool not initialized");
  console.log(`pool ${pool.address} (expected ${POOL}) price ${pool.price} USDC/SOL tickSpacing ${pool.tickSpacing} tick ${pool.tickCurrentIndex}`);
  if (pool.address !== POOL) throw new Error("pool address mismatch");
  const price = pool.price;

  // (a) Open ~$50: ~$25 of SOL and ~$25 of USDC as maxima, range ±5%.
  const solMax = BigInt(Math.round((25 / price) * 1e9));
  const usdcMax = 25_000_000n;
  const open = await openPositionInstructions(
    rpc,
    POOL,
    { tokenMaxA: solMax, tokenMaxB: usdcMax },
    price * 0.95,
    price * 1.05,
    { slippageToleranceBps: 100, funder: owner },
  );
  console.log(`\nopen: positionMint ${open.positionMint}`);
  console.log(`open: initializationCost (non-refundable, tick arrays) ${open.initializationCost} lamports = ${Number(open.initializationCost) / 1e9} SOL`);
  const tickArrayInits = open.instructions.filter(
    (ix) => ix.programAddress === WHIRLPOOL_PROGRAM,
  ).length;
  console.log(`open: whirlpool-program instructions ${tickArrayInits} (2 = open+increase, more = tick array inits)`);
  console.log(`open: programs ${open.instructions.map((ix) => ix.programAddress.slice(0, 6)).join(",")}`);
  // openPositionWithTokenExtensions accounts: funder, owner, position, positionMint, positionTokenAccount, ...
  const openIx = open.instructions.find((ix) => ix.programAddress === WHIRLPOOL_PROGRAM);
  const newAccounts = (openIx?.accounts ?? []).slice(2, 5).map((a) => a.address);
  const openOk = await simulate("open position", owner, open.instructions, newAccounts);
  await sleep(500);

  // (b) Swap ~$10 USDC -> SOL (exact in).
  const sw = await swapInstructions(
    rpc,
    { inputAmount: 10_000_000n, mint: USDC },
    POOL,
    { slippageToleranceBps: 100, signer: owner },
  );
  console.log(`\nswap quote: in ${sw.quote.tokenIn} USDC-raw, est out ${sw.quote.tokenEstOut} lamports, min out ${sw.quote.tokenMinOut}, fee ${sw.quote.tradeFee}`);
  console.log(`swap: programs ${sw.instructions.map((ix) => ix.programAddress.slice(0, 6)).join(",")}`);
  const swapOk = await simulate("swap 10 USDC -> SOL", owner, sw.instructions);
  await sleep(500);

  // Positions by owner (read-only); the exchange wallet likely holds none.
  const positions = await fetchPositionsForOwner(rpc, ownerAddr);
  console.log(`\nfetchPositionsForOwner: ${positions.length} positions`);

  console.log(`\nRESULT open=${openOk ? "OK" : "FAIL"} swap=${swapOk ? "OK" : "FAIL"}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
