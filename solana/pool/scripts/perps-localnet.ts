// The part of perps-localnet.sh that talks to the chain: sets up a pool with perps, then keeps it alive
// (live prices, the liquidation keeper, epochs) and runs the app against it. Localnet only.
import * as anchor from "@anchor-lang/core";
import { getArciumAccountBaseSeed, getArciumProgram, getArciumProgramId, getCompDefAccOffset, getLookupTableAddress, getMXEAccAddress, getMXEPublicKey, uploadCircuit, x25519 } from "@arcium-hq/client";
import { NATIVE_MINT, createMint, createSyncNativeInstruction, getOrCreateAssociatedTokenAccount, mintTo } from "@solana/spl-token";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { type ChildProcess, spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import { makePoolLegacy, prepareHub } from "../tests/legacyPool";
import { DEVNET_PERP_PARAMS } from "../../../packages/shared/src/perps";
import { SdkPythPoster } from "../../../packages/shared/src/pythPost";
import { PERP_FEED_IDS, pythPushAccount } from "../../../packages/shared/src/shadePool";

const RPC = process.env.RPC_URL ?? "http://127.0.0.1:8899";
if (new URL(RPC).hostname !== "127.0.0.1") throw new Error("localnet only");
const STATE = "target/perps-localnet/state.json";
const APP_PORT = 3010;
/** Real Pyth prices, posted by the app before each order, instead of prices this script sets. */
const PYTH = process.env.PYTH === "1";
/** Start from a pool that isn't on the hub yet, so its LP can move it in the app. */
const LEGACY = process.env.LEGACY === "1";
/** Leave perps off, and give the pool to a throwaway wallet, so its LP can turn them on in the app. */
const SETUP = process.env.SETUP === "1" || LEGACY;
const SYMBOLS = ["SOL", "BTC", "ETH"];
const CIRCUITS = {
  send_v6: "initSendCompDef", claim_v6: "initClaimNoteCompDef", deposit_v5: "initHubDepositCompDef", withdraw_v5: "initHubWithdrawCompDef", swap_v5: "initHubSwapCompDef", provide_v5: "initHubProvideCompDef", settle_epoch_v2: "initSettleEpochCompDef",
  perp_v5: "initPerpCompDef", liquidate_v5: "initLiquidateCompDef", collect_v5: "initCollectCompDef", settle_epoch_v3: "initSettlePerpEpochCompDef",
};
const U = 1_000_000;
const CONF_BPS = 5;
/** Low, so that two $300 longs in one epoch show a refusal: the app sees only the last epoch's totals. */
const ETH_CAP_USD = 500;

interface State {
  pool: string;
  /** With SETUP=1: the pool's throwaway LP wallet, and the keeper's two public keys to type in the form. */
  lpSeed?: string;
  keeper?: string;
  keeperX25519?: string;
  quoteMint: string;
  /** Last prices sent, in USD. */
  prices: number[];
  /** Markets held at a price instead of following the live one. */
  held: Record<string, number>;
}
const readState = (): State => {
  if (!fs.existsSync(STATE)) throw new Error("Not running. Start scripts/perps-localnet.sh first.");
  return JSON.parse(fs.readFileSync(STATE, "utf8"));
};
const writeState = (s: State) => {
  fs.writeFileSync(`${STATE}.tmp`, JSON.stringify(s));
  fs.renameSync(`${STATE}.tmp`, STATE); // the other process may be reading it
};

const HERMES = process.env.PYTH_HERMES_URL || "https://hermes.pyth.network";
const feedId = (market: number) => (PYTH ? Array.from(Buffer.from(PERP_FEED_IDS[market]!, "hex")) : Array(32).fill(0));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const bn = (n: number | bigint) => new anchor.BN(n.toString());
const conn = new Connection(RPC, "confirmed");
const lp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(`${os.homedir()}/.config/solana/id.json`, "utf8"))));
const confirmed = { commitment: "confirmed" } as const;

async function livePrices(): Promise<number[]> {
  const pairs = SYMBOLS.map((s) => `${s}USDT`);
  const res = await fetch(`https://data-api.binance.vision/api/v3/ticker/price?symbols=${encodeURIComponent(JSON.stringify(pairs))}`, { signal: AbortSignal.timeout(5_000) });
  if (!res.ok) throw new Error(`Binance: HTTP ${res.status}`);
  const rows = (await res.json()) as { symbol: string; price: string }[];
  return pairs.map((p) => {
    const price = Number(rows.find((r) => r.symbol === p)?.price);
    if (!(price > 0)) throw new Error(`Binance: no ${p} price`);
    return price;
  });
}

async function fund(to: PublicKey) {
  const mint = new PublicKey(readState().quoteMint);
  await sendAndConfirmTransaction(conn, new Transaction().add(SystemProgram.transfer({ fromPubkey: lp.publicKey, toPubkey: to, lamports: 10 * 1e9 })), [lp], confirmed);
  const ata = await getOrCreateAssociatedTokenAccount(conn, lp, mint, to, false, "confirmed");
  await mintTo(conn, lp, mint, ata.address, lp, 5_000 * U, [], confirmed);
  console.log(`Funded ${to.toBase58()}: 10 SOL, 5,000 USDC`);
}

function setPrice(what: string, move?: string) {
  const s = readState();
  if (what === "live") s.held = {};
  else {
    const i = SYMBOLS.indexOf(what);
    const pct = /^([+-]?\d+(\.\d+)?)%$/.exec(move ?? "");
    if (i < 0 || !pct || Number(pct[1]) <= -100) throw new Error("usage: price <SOL|BTC|ETH> <-30%> | price live");
    s.held[what] = s.prices[i]! * (1 + Number(pct[1]) / 100);
  }
  writeState(s);
  console.log(what === "live" ? "Following live prices." : `${what} held at $${s.held[what]!.toFixed(2)}.`);
}

function connect() {
  const provider = new anchor.AnchorProvider(conn, new anchor.Wallet(lp), { ...confirmed, preflightCommitment: "confirmed" });
  const program = new anchor.Program(JSON.parse(fs.readFileSync("target/idl/shade_pool.json", "utf8")), provider);
  const send = (b: any, by = lp): Promise<string> => b.signers([by]).rpc(confirmed);
  const pda = (...seeds: (string | PublicKey)[]) => PublicKey.findProgramAddressSync(seeds.map((s) => (typeof s === "string" ? Buffer.from(s) : s.toBuffer())), program.programId)[0];
  return { provider, program, methods: program.methods as any, pid: program.programId, send, pda };
}

/** As the pool's LP authority: pause or resume opens, or announce a new cap. */
async function manage(cmd: string, market?: string, usd?: string) {
  if (readState().lpSeed) throw new Error("With SETUP=1 the pool belongs to the wallet in the app: use its Pool admin panel.");
  const { program, methods, send, pda } = connect();
  const pool = new PublicKey(readState().pool);
  const accounts = { lpAuthority: lp.publicKey, pool, perpBook: pda("perp_book", pool) };
  if (cmd !== "cap") {
    await send(methods.setPerpsPaused(cmd === "pause").accountsPartial(accounts));
    return console.log(cmd === "pause" ? "New positions are paused." : "New positions are open again.");
  }
  const i = SYMBOLS.indexOf(market ?? "");
  if (i < 0 || !(Number(usd) >= 0)) throw new Error("usage: cap <SOL|BTC|ETH> <USD>");
  const { params } = await (program.account as any).perpBook.fetch(accounts.perpBook, "confirmed");
  params.markets[i].maxSideValue = bn(Math.round(Number(usd) * U));
  await send(methods.setPerpParams(params).accountsPartial(accounts));
  console.log(`Announced: ${market} capped at $${usd} a side. It applies in a few seconds (a day outside localnet).`);
}

async function main() {
  const { provider, program, methods, pid, send, pda } = connect();
  anchor.setProvider(provider);

  if ((await conn.getBalance(lp.publicKey)) < 1_000 * 1e9) await conn.confirmTransaction(await conn.requestAirdrop(lp.publicKey, 1_000 * 1e9), "confirmed");

  console.log("Registering the circuits (a few minutes)");
  const lut = getLookupTableAddress(pid, (await getArciumProgram(provider).account.mxeAccount.fetch(getMXEAccAddress(pid))).lutOffsetSlot);
  for (const [c, method] of Object.entries(CIRCUITS)) {
    const def = PublicKey.findProgramAddressSync([getArciumAccountBaseSeed("ComputationDefinitionAccount"), pid.toBuffer(), getCompDefAccOffset(c)], getArciumProgramId())[0];
    if (!(await conn.getAccountInfo(def, "confirmed"))) await send(methods[method]().accounts({ compDefAccount: def, payer: lp.publicKey, mxeAccount: getMXEAccAddress(pid), addressLookupTable: lut }));
    await uploadCircuit(provider, c, pid, fs.readFileSync(`build/${c}.arcis`), false, undefined, confirmed);
    console.log(`  ${c}`);
  }
  for (let i = 0; !(await getMXEPublicKey(provider, pid).catch(() => null)); i++) {
    if (i > 120) throw new Error("the cluster never published its key");
    await sleep(500);
  }

  console.log("Creating and seeding the pool");
  const poolLp = SETUP ? Keypair.generate() : lp;
  if (SETUP) await conn.confirmTransaction(await conn.requestAirdrop(poolLp.publicKey, 1_000 * 1e9), "confirmed");
  const quoteMint = await createMint(conn, lp, lp.publicKey, null, 6, Keypair.generate(), confirmed);
  const [lpBase, lpQuote] = await Promise.all([NATIVE_MINT, quoteMint].map(async (m) => (await getOrCreateAssociatedTokenAccount(conn, lp, m, poolLp.publicKey, false, "confirmed")).address));
  let prices = await livePrices();
  const units = (usd: number) => Math.round(usd * U);
  const seedSol = 200;
  const seedUsdc = Math.round(seedSol * prices[0]!);
  await sendAndConfirmTransaction(conn, new Transaction().add(SystemProgram.transfer({ fromPubkey: lp.publicKey, toPubkey: lpBase!, lamports: seedSol * 1e9 }), createSyncNativeInstruction(lpBase!)), [lp], confirmed);
  await mintTo(conn, lp, quoteMint, lpQuote!, lp, seedUsdc * U, [], confirmed);
  const pool = pda("pool_v2", NATIVE_MINT, quoteMint);
  const book = pda("perp_book", pool);
  const reserves = { reserveBase: pda("reserve", pool, NATIVE_MINT), reserveQuote: pda("reserve", pool, quoteMint) };
  await prepareHub(program, lp, [NATIVE_MINT, quoteMint]);
  // About a minute an epoch: long enough to place a second order before the first one's totals are public.
  await send(
    methods.initPool({
      feeBps: 20, epochSlots: bn(150), minOrders: 0, stallSlots: bn(300), lpExitDelaySlots: bn(300), maxPriceAgeSecs: bn(PYTH ? 15 : 60), priceSource: PYTH ? 1 : 0,
      expectedFeedId: feedId(0), maxConfBps: 100, kConfBps: 0, kSkewBps: 20, targetBaseBps: 5_000, maxSpreadBps: 1_000,
    }).accounts({ payer: poolLp.publicKey, baseMint: NATIVE_MINT, quoteMint }),
    poolLp,
  );
  if (LEGACY) await makePoolLegacy(program, poolLp, pool, NATIVE_MINT, quoteMint);
  const poster = Keypair.generate();
  if (PYTH) {
    await sendAndConfirmTransaction(conn, new Transaction().add(SystemProgram.transfer({ fromPubkey: lp.publicKey, toPubkey: poster.publicKey, lamports: 10 * 1e9 })), [lp], confirmed);
    console.log("Posting real Pyth prices");
    const { signatures } = await new SdkPythPoster({ rpcUrl: RPC, hermesUrl: HERMES, apiKey: process.env.PYTH_API_KEY ?? null, feedId: [...PERP_FEED_IDS] }).post(poster.secretKey);
    console.log(`  three feeds in ${signatures.length} transactions`);
    await send(methods.refreshPrice().accountsPartial({ pool, priceUpdate: await pythPushAccount(PERP_FEED_IDS[0]!), ...reserves }));
  }
  const setSol = (usd: number) => send(methods.setPrice(bn(units(usd)), CONF_BPS).accountsPartial({ priceAuthority: poolLp.publicKey, pool }), poolLp);
  if (!PYTH) await setSol(prices[0]!);
  for (const [isBase, amount] of [[true, BigInt(seedSol) * BigInt(1e9)], [false, BigInt(seedUsdc) * BigInt(U)]] as const) {
    await send(methods.seedLiquidity(isBase, bn(amount)).accountsPartial({ lpAuthority: poolLp.publicKey, pool, ...reserves, lpToken: isBase ? lpBase : lpQuote }), poolLp);
  }

  // The agent's own keeper settles the first epoch, then liquidates and settles from there on.
  const keeper = { kp: Keypair.generate(), sk: x25519.utils.randomSecretKey() };
  await sendAndConfirmTransaction(conn, new Transaction().add(SystemProgram.transfer({ fromPubkey: lp.publicKey, toPubkey: keeper.kp.publicKey, lamports: 100 * 1e9 })), [lp], confirmed);
  const children: ChildProcess[] = [];
  const stop = (code: number) => {
    for (const c of children) c.kill();
    process.exit(code);
  };
  process.on("SIGINT", () => stop(0));
  process.on("SIGTERM", () => stop(0));
  const start = (name: string, cmd: string, args: string[], o: { cwd?: string; env: Record<string, string> }) => {
    const c = spawn(cmd, args, { cwd: o.cwd, env: { ...process.env, ...o.env }, stdio: ["ignore", "inherit", "inherit"] });
    c.on("error", (e) => (console.error(`${name}: ${e.message}`), stop(1)));
    c.on("exit", (code) => (console.error(`${name} stopped (${code})`), stop(1)));
    children.push(c);
  };
  const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
  start("keeper", "../../agent/node_modules/.bin/tsx", ["../../agent/scripts/perp-keeper-localnet.ts"], {
    env: { RPC_URL: RPC, PROGRAM_ID: pid.toBase58(), CLUSTER_OFFSET: "0", BASE_MINT: NATIVE_MINT.toBase58(), QUOTE_MINT: quoteMint.toBase58(), KEEPER_SEED: hex(keeper.kp.secretKey.slice(0, 32)), KEEPER_X25519: hex(keeper.sk), SETTLE_EPOCHS: "1" },
  });
  while (!((await (program.account as any).pool.fetch(pool, "confirmed")).flowSeeded)) await sleep(500);

  const p = DEVNET_PERP_PARAMS;
  if (!SETUP) await send(
    methods.initPerps(
      {
        openCloseFeeBps: Number(p.openCloseFeeBps), liqFeeBps: Number(p.liqFeeBps), maxUtilizationBps: Number(p.maxUtilizationBps), addBufferBps: Number(p.addBufferBps),
        borrowBaseBpsPerHour: Number(p.borrowBaseBpsPerHour), borrowSlopeBpsPerHour: Number(p.borrowSlopeBpsPerHour), maxProfitX100: Number(p.maxProfitX100), kConfBps: Number(p.kConfBps),
        maxPriceAgeSecs: bn(PYTH ? 15 : 60), liqCooldownSlots: bn(25), minValue: bn(p.minValueQuote),
        markets: p.markets.map((m, i) => ({
          feedId: feedId(i), maxConfBps: Number(m.maxConfBps), spreadBps: Number(m.spreadBps), maxLeverageX100: Number(m.maxLeverageX100), maintMarginBps: Number(m.maintMarginBps),
          maxSideValue: bn(SYMBOLS[i] === "ETH" ? BigInt(ETH_CAP_USD * U) : m.maxSideValueQuote),
        })),
      },
      keeper.kp.publicKey,
      Array.from(x25519.getPublicKey(keeper.sk)),
    ).accountsPartial({ lpAuthority: lp.publicKey, pool, perpBook: book, ...reserves }),
  );
  let hasBook = !SETUP;
  const pushPrices = async () => {
    hasBook ||= !!(await conn.getAccountInfo(book, "confirmed"));
    await Promise.all([setSol(prices[0]!), ...(hasBook ? [1, 2] : []).map((m) => send(methods.setPerpPrice(m, bn(units(prices[m]!)), CONF_BPS).accountsPartial({ priceAuthority: poolLp.publicKey, pool, perpBook: book }), poolLp))]);
  };
  if (!PYTH) await pushPrices();
  writeState({ pool: pool.toBase58(), quoteMint: quoteMint.toBase58(), prices, held: {}, ...(SETUP ? { lpSeed: hex(poolLp.secretKey.slice(0, 32)), keeper: keeper.kp.publicKey.toBase58(), keeperX25519: hex(x25519.getPublicKey(keeper.sk)) } : {}) });

  // Everything the app needs comes in here, so no env file is written or read over.
  start("app", "npx", ["next", "dev", "-p", String(APP_PORT)], {
    cwd: "../../app",
    env: {
      DB_PATH: `${process.cwd()}/target/perps-localnet/app.sqlite`, SESSION_SECRET: "localnet-only-secret-localnet-only-secret", INTERNAL_TOKEN: "localnet-only-token-localnet-only-token", ACCOUNT_KEY_CHECK: "off", ...(PYTH ? { PYTH_POSTER: "live", PYTH_POSTER_SECRET: JSON.stringify(Array.from(poster.secretKey)), PYTH_HERMES_URL: HERMES } : { PYTH_POSTER: "off" }),
      NEXT_PUBLIC_DEV_WALLET: "1", NEXT_PUBLIC_ALLOW_DEV_ENCLAVE: "1", NEXT_PUBLIC_SOLANA_CLUSTER: "localnet", NEXT_PUBLIC_SOLANA_RPC_URL: RPC, NEXT_PUBLIC_ARCIUM_CLUSTER_OFFSET: "0",
      NEXT_PUBLIC_SHADE_POOL_PROGRAM_ID: pid.toBase58(), NEXT_PUBLIC_SHADE_POOL_BASE_MINT: NATIVE_MINT.toBase58(), NEXT_PUBLIC_SHADE_POOL_QUOTE_MINT: quoteMint.toBase58(), NEXT_PUBLIC_SOLANA_USDC_MINT: quoteMint.toBase58(),
    },
  });
  console.log(`\nReady: http://localhost:${APP_PORT}/perps\nConnect the dev wallet there, then: scripts/perps-localnet.sh fund <its address>\nETH is capped at $${ETH_CAP_USD} a side, so a second ETH order in the same epoch shows a refusal.\n`);

  if (SETUP) console.log(`Perps are off. To turn them on, use the pool's LP as the dev wallet: in the browser console,\n  localStorage["shade-dev-wallet-solana"] = "${hex(poolLp.secretKey.slice(0, 32))}"\nthen reload, open /pool/sol-usdc > Pool admin${LEGACY ? " > Move to the hub, then" : " >"} Set up perps. Keeper: ${keeper.kp.publicKey.toBase58()}  x25519: ${hex(x25519.getPublicKey(keeper.sk))}\n`);
  if (PYTH) await new Promise(() => {}); // the app posts prices, with each order
  let failed = "";
  for (;;) {
    await sleep(3_000);
    try {
      const live = await livePrices();
      // Read after the fetch: a `price` command may have run meanwhile.
      const s = readState();
      prices = live.map((x, i) => s.held[SYMBOLS[i]!] ?? x);
      await pushPrices();
      writeState({ ...readState(), prices });
      if (failed) console.log("prices: ok again");
      failed = "";
    } catch (e) {
      const m = (e as Error).message.slice(0, 200);
      if (m !== failed) console.error(`prices: ${m}`);
      failed = m;
    }
  }
}

const [cmd, a, b] = process.argv.slice(2);
const run = cmd === undefined ? main() : cmd === "fund" && a ? fund(new PublicKey(a)) : cmd === "price" && a ? Promise.resolve().then(() => setPrice(a, b)) : ["pause", "resume", "cap"].includes(cmd) ? manage(cmd, a, b) : Promise.reject(new Error("usage: [pause | resume | cap <market> <usd> | fund <address> | price <SOL|BTC|ETH> <-30%> | price live]"));
run.then(
  () => process.exit(0),
  (e) => (console.error((e as Error).message ?? e), process.exit(1)),
);
