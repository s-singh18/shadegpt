/**
 * Spike (read-only): can the agent trade SOL-PERP on Jupiter Perps through perps-api.jup.ag/v1 with
 * our @solana/kit v8? Quotes opens and closes, decodes each serialized transaction (signers,
 * programs, the perps instructions and their arguments) and SIMULATES it (sigVerify off, blockhash
 * replaced). Nothing is signed or sent, and no private key is involved: the owner is a public,
 * funded exchange wallet, and the closes are quoted against a public open position.
 *
 * Findings: docs/jupiter-perps-spike.md.
 *
 *   cd agent && npx tsx scripts/jup-perps-spike.ts [ownerAddress]
 *
 * RPC: MAINNET_RPC_URL if set, else the public mainnet endpoint (the agent's SOLANA_RPC_URL is not
 * read: it may point at devnet). If Jupiter refuses on location (HTTP 451, or 403 naming a
 * region), the spike stops there: no workaround.
 */
import { createHash } from "node:crypto";
import {
  address,
  createSolanaRpc,
  decompileTransactionMessageFetchingLookupTables,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  type Base64EncodedWireTransaction,
} from "@solana/kit";

const API = "https://perps-api.jup.ag/v1";
const RPC_URL = process.env.MAINNET_RPC_URL ?? "https://api.mainnet-beta.solana.com";
const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const PERPS = "PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu";
const PROGRAMS: Record<string, string> = {
  [PERPS]: "JupPerps",
  ComputeBudget111111111111111111111111111111: "ComputeBudget",
  "11111111111111111111111111111111": "System",
  TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA: "Token",
  ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL: "ATA",
  Ed25519SigVerify111111111111111111111111111: "Ed25519",
  DoVEsk76QybCEHQGzkvYPWLQu9gzNoZZZt3TPiL597e: "DovesOracle",
};
/** Sohil's Jupiter panel, 2026-12-26: 10 USDC at 10x, long. */
const SCREENSHOT = { collateralUsd: 10, leverage: 10, entry: 59.56, liq: 53.77, sizeUsd: 99.18, feesUsd: 0.07 };
/** The design's 2x trade on a $100 account: about $24 of collateral, a 10.3% stop. */
const TRADE = { collateralUsd: 24, leverage: 2, stopPct: 0.103, maxSlippageBps: 100 };
// Public exchange hot wallets; the first with enough SOL and USDC is the (never signing) owner.
const CANDIDATES = [
  "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM",
  "5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9",
  "H8sMJSCQxfKiFTCfDR3DUMLPwcRbM61LGFJ8N4dK3WjS",
];

type FieldType = "u64" | "i64" | "bool" | "optU64" | "optBool" | "side";
interface Layout {
  fields: [string, FieldType][];
  accounts?: string[];
  inferred?: boolean;
}
// Argument and account layouts from the public IDL (julianfssen/jupiter-perps-anchor-idl-parsing).
// The two marked inferred are newer than that IDL: their names match the Anchor discriminator and
// their layouts were read off live transactions (2026-12-27).
const LAYOUTS: Record<string, Layout> = {
  setTokenLedger: { fields: [], accounts: ["tokenLedger", "tokenAccount", "tokenProgram"] },
  instantIncreasePositionPreSwap: { fields: [["amountIn", "u64"], ["minOut", "u64"]], inferred: true },
  instantIncreasePosition: {
    fields: [["sizeUsdDelta", "u64"], ["collateralTokenDelta", "optU64"], ["side", "side"], ["priceSlippage", "u64"], ["requestTime", "i64"]],
    accounts: ["keeper", "apiKeeper", "owner", "fundingAccount", "perpetuals", "pool", "position", "custody", "custodyDovesPriceAccount", "custodyPythnetPriceAccount", "collateralCustody", "collateralCustodyDovesPriceAccount", "collateralCustodyPythnetPriceAccount", "collateralCustodyTokenAccount", "tokenLedger", "referral", "tokenProgram", "systemProgram", "eventAuthority", "program"],
  },
  instantCreateTpsl: {
    fields: [["collateralUsdDelta", "u64"], ["sizeUsdDelta", "u64"], ["triggerPrice", "u64"], ["triggerAboveThreshold", "bool"], ["entirePosition", "bool"], ["counter", "u64"], ["requestTime", "i64"]],
    accounts: ["keeper", "apiKeeper", "owner", "receivingAccount", "perpetuals", "pool", "position", "positionRequest", "positionRequestAta", "custody", "custodyDovesPriceAccount", "custodyPythnetPriceAccount", "collateralCustody", "desiredMint", "referral", "tokenProgram", "associatedTokenProgram", "systemProgram", "eventAuthority", "program"],
  },
  // Its account order differs from instantDecreasePosition's (index 11 holds a Doves price
  // account, not the collateral custody), so accounts are checked by membership, not by index.
  instantDecreasePosition2: {
    fields: [["collateralUsdDelta", "u64"], ["sizeUsdDelta", "u64"], ["priceSlippage", "u64"], ["entirePosition", "optBool"], ["requestTime", "i64"], ["counter", "u64"]],
    inferred: true,
  },
  createDecreasePositionMarketRequest: {
    fields: [["collateralUsdDelta", "u64"], ["sizeUsdDelta", "u64"], ["priceSlippage", "u64"], ["jupiterMinimumOut", "optU64"], ["entirePosition", "optBool"], ["counter", "u64"]],
    accounts: ["owner", "receivingAccount", "perpetuals", "pool", "position", "positionRequest", "positionRequestAta", "custody", "collateralCustody", "desiredMint", "referral", "tokenProgram", "associatedTokenProgram", "systemProgram", "eventAuthority", "program"],
  },
};
const WATCH = ["owner", "keeper", "fundingAccount", "receivingAccount", "position", "positionRequest", "custody", "collateralCustody", "desiredMint"];

const snake = (s: string) => s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
const discriminator = (name: string) =>
  createHash("sha256").update(`global:${snake(name)}`).digest().subarray(0, 8).toString("hex");
const BY_DISCRIMINATOR = new Map(Object.keys(LAYOUTS).map((n) => [discriminator(n), n]));
/** Seen live, name unknown (no Anchor name tried matches), one u64 argument. */
const UNNAMED: Record<string, string> = {
  "8b8deec529d3ac13": "unnamed: follows instantDecreasePosition2 in a long's close to USDC (the swap back); u64 arg",
};
const rpc = createSolanaRpc(RPC_URL);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const big = (_k: string, x: unknown) => (typeof x === "bigint" ? x.toString() : x);

class LocationRefused extends Error {}

async function api<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (res.status === 451 || (res.status === 403 && /region|location|countr|restrict/i.test(text))) {
    throw new LocationRefused(`${path}: HTTP ${res.status} ${text.slice(0, 200)}`);
  }
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status} ${text.slice(0, 300)}`);
  return JSON.parse(text) as T;
}

interface IncreaseResponse {
  positionPubkey: string | null;
  tpslRequests: { requestType: string; positionRequestPubkey: string; estimatedPnlUsd: string }[];
  quote: Record<string, string>;
  requireKeeperSignature: boolean;
  serializedTxBase64: string | null;
  transactionType?: string;
  txMetadata: Record<string, string> | null;
}
interface DecreaseResponse {
  positionPubkey: string;
  positionRequestPubkey: string | null;
  quote: Record<string, string>;
  requireKeeperSignature: boolean;
  serializedTxBase64: string;
  txMetadata: Record<string, string>;
}

/** The body the live /v1 validator accepts (2026-12-27): the older field names, not the docs'. */
function increaseBody(owner: string, side: "long" | "short", collateralUsd: number, leverage: number, tpsl: unknown[], withTx: boolean) {
  return {
    walletAddress: owner,
    marketMint: SOL,
    inputMint: USDC,
    collateralMint: side === "long" ? SOL : USDC,
    side,
    leverage: String(leverage),
    maxSlippageBps: String(TRADE.maxSlippageBps),
    collateralTokenDelta: String(Math.round(collateralUsd * 1e6)),
    includeSerializedTx: withTx,
    tpsl,
  };
}

function readArgs(fields: [string, FieldType][], data: Uint8Array): Record<string, string | boolean | null> {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const out: Record<string, string | boolean | null> = {};
  let o = 8;
  for (const [name, t] of fields) {
    if (t === "u64") { out[name] = view.getBigUint64(o, true).toString(); o += 8; }
    else if (t === "i64") { out[name] = view.getBigInt64(o, true).toString(); o += 8; }
    else if (t === "bool") { out[name] = view.getUint8(o) === 1; o += 1; }
    else if (t === "side") { out[name] = ["None", "Long", "Short"][view.getUint8(o)] ?? "?"; o += 1; }
    else if (t === "optU64") {
      const some = view.getUint8(o++) === 1;
      out[name] = some ? view.getBigUint64(o, true).toString() : null;
      if (some) o += 8;
    } else {
      const some = view.getUint8(o++) === 1;
      out[name] = some ? view.getUint8(o) === 1 : null;
      if (some) o += 1;
    }
  }
  if (o !== data.length) out.UNREAD_BYTES = String(data.length - o);
  return out;
}

/** Decodes a serialized transaction: signers, fee payer, programs, perps instructions with args. */
async function decode(label: string, b64: string, owner: string, expect: Record<string, string> = {}) {
  const bytes = getBase64Encoder().encode(b64);
  const tx = getTransactionDecoder().decode(bytes);
  const compiled = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  const message = await decompileTransactionMessageFetchingLookupTables(compiled, rpc);
  const signers = compiled.staticAccounts.slice(0, compiled.header.numSignerAccounts);
  const tag = (a: string) => (a === owner ? `${a} (owner)` : a);
  console.log(`\n=== ${label} ===`);
  console.log(`version ${compiled.version}, ${bytes.length} bytes (limit 1232), ${"addressTableLookups" in compiled ? (compiled.addressTableLookups?.length ?? 0) : 0} lookup table(s)`);
  console.log(`fee payer ${tag(compiled.staticAccounts[0] ?? "?")}`);
  console.log(`signers (${signers.length}): ${signers.map(tag).join(", ")}`);
  const unknown: string[] = [];
  for (const ix of message.instructions) {
    const prog = ix.programAddress as string;
    const data = new Uint8Array(ix.data ?? new Uint8Array());
    const accounts = (ix.accounts ?? []).map((a) => a.address as string);
    const lab = PROGRAMS[prog];
    if (!lab) unknown.push(prog);
    if (prog !== PERPS) {
      const view = new DataView(data.buffer);
      const extra =
        lab === "ComputeBudget"
          ? data[0] === 2 ? ` limit=${view.getUint32(1, true)}` : data[0] === 3 ? ` price=${view.getBigUint64(1, true)} microlamports` : ` op ${data[0]}`
          : "";
      const tok = lab === "Token" ? ` op ${data[0]}${data[0] === 9 ? " CloseAccount" : data[0] === 17 ? " SyncNative" : ""}` : "";
      console.log(`  ${lab ?? `UNKNOWN ${prog}`}: ${accounts.length} accounts, ${data.length} data bytes${extra}${tok}`);
      continue;
    }
    const name = BY_DISCRIMINATOR.get(Buffer.from(data.subarray(0, 8)).toString("hex"));
    const layout = name ? LAYOUTS[name] : undefined;
    if (!name || !layout) {
      const disc = Buffer.from(data.subarray(0, 8)).toString("hex");
      const arg = data.length === 16 ? `, arg ${new DataView(data.buffer).getBigUint64(8, true)}` : "";
      console.log(`  JupPerps ${UNNAMED[disc] ?? "UNKNOWN instruction"} [${disc}]: ${accounts.length} accounts, ${data.length} bytes${arg}`);
      continue;
    }
    console.log(`  JupPerps.${name}${layout.inferred ? " (layout inferred)" : ""}: ${JSON.stringify(readArgs(layout.fields, data))}`);
    layout.accounts?.forEach((n, k) => {
      if (WATCH.includes(n) && accounts[k]) console.log(`      ${n}: ${tag(accounts[k])}`);
    });
    const present = Object.entries(expect).map(([n, a]) => `${n} ${accounts.includes(a) ? "yes" : "NO"}`);
    if (present.length) console.log(`      contains: ${present.join(", ")}`);
  }
  console.log(unknown.length ? `UNKNOWN PROGRAMS: ${unknown.join(", ")}` : "programs: all known");
}

async function simulate(b64: string): Promise<boolean> {
  const sim = await rpc
    .simulateTransaction(b64 as Base64EncodedWireTransaction, {
      encoding: "base64",
      sigVerify: false,
      replaceRecentBlockhash: true,
      commitment: "processed",
    })
    .send();
  const v = sim.value;
  console.log(`simulate: err ${JSON.stringify(v.err, big)}, units ${v.unitsConsumed}`);
  const logs = v.logs ?? [];
  for (const l of logs.slice(-6)) console.log(`  ${l}`);
  return v.err == null;
}

async function pickOwner(): Promise<string> {
  const list = process.argv[2] ? [process.argv[2]] : CANDIDATES;
  for (const c of list) {
    const sol = (await rpc.getBalance(address(c)).send()).value;
    const accts = await rpc.getTokenAccountsByOwner(address(c), { mint: address(USDC) }, { encoding: "jsonParsed" }).send();
    let usdc = 0n;
    for (const a of accts.value) {
      usdc += BigInt((a.account.data as { parsed: { info: { tokenAmount: { amount: string } } } }).parsed.info.tokenAmount.amount);
    }
    console.log(`candidate ${c}: ${Number(sol) / 1e9} SOL, ${Number(usdc) / 1e6} USDC`);
    if (sol > 100_000_000n && usdc > 50_000_000n) return c;
    await sleep(300);
  }
  throw new Error("no candidate holds enough SOL and USDC");
}

/** Public open SOL-PERP positions, one per side, for quoting closes (read-only: no one signs). */
async function publicPositions(): Promise<{ owner: string; position: string; side: string }[]> {
  const now = new Date();
  const jan1 = Date.UTC(now.getUTCFullYear(), 0, 1);
  const week = Math.max(1, Math.ceil(((now.getTime() - jan1) / 86_400_000 + 1) / 7));
  const top = await api<{ topTradersByVolume: { owner: string }[]; topTradersByPnl: { owner: string }[] }>(
    `/top-traders?marketMint=${SOL}&year=${now.getUTCFullYear()}&week=${week}`,
  );
  const owners = [...new Set([...top.topTradersByVolume, ...top.topTradersByPnl].map((t) => t.owner))];
  const found = new Map<string, { owner: string; position: string; side: string }>();
  for (const o of owners.slice(0, 20)) {
    const res = await api<{ dataList?: { marketMint: string; positionPubkey: string; side: string }[] }>(`/positions?walletAddress=${o}`);
    for (const p of res.dataList ?? []) {
      if (p.marketMint === SOL && !found.has(p.side)) found.set(p.side, { owner: o, position: p.positionPubkey, side: p.side });
    }
    if (found.size === 2) break;
    await sleep(200);
  }
  return [...found.values()];
}

async function main() {
  console.log(`api ${API}\nrpc ${RPC_URL}`);
  const pool = await api<Record<string, string>>(`/pool-info?mint=${SOL}`);
  console.log(`pool-info: ${JSON.stringify(pool)}`);
  const stats = await api<{ price: string }>(`/market-stats?mint=${SOL}`);
  const price = Number(stats.price);
  console.log(`market price ${price}`);
  const owner = await pickOwner();
  console.log(`owner (never signs): ${owner}`);

  // (a) The screenshot's inputs. Prices move, so compare ratios to the panel, not dollars.
  const a = await api<IncreaseResponse>("/positions/increase", increaseBody(owner, "long", SCREENSHOT.collateralUsd, SCREENSHOT.leverage, [], false));
  const q = a.quote;
  const entry = Number(q.entryPriceUsd), liq = Number(q.liquidationPriceUsd), size = Number(q.positionSizeUsd);
  const fees = Number(q.openFeeUsd) + Number(q.priceImpactFeeUsd);
  console.log(`\n=== screenshot inputs: 10 USDC, 10x long ===\nquote: ${JSON.stringify(q)}`);
  const pct = (x: number) => `${(100 * x).toFixed(3)}%`;
  console.log(`liquidation distance: quote ${pct((entry - liq) / entry)} vs panel ${pct((SCREENSHOT.entry - SCREENSHOT.liq) / SCREENSHOT.entry)}`);
  console.log(`size per $ collateral: quote ${(size / SCREENSHOT.collateralUsd).toFixed(3)} vs panel ${(SCREENSHOT.sizeUsd / SCREENSHOT.collateralUsd).toFixed(3)}`);
  console.log(`fees / size: quote ${pct(fees / size)} vs panel ${pct(SCREENSHOT.feesUsd / SCREENSHOT.sizeUsd)} (panel rounds to the cent)`);
  console.log(`collateral after fees: ${q.positionCollateralSizeUsd} -> swap cost ${pct((SCREENSHOT.collateralUsd - fees - Number(q.positionCollateralSizeUsd)) / SCREENSHOT.collateralUsd)} of collateral`);

  // (b, c) The design's 2x trade, long and short, each with its stop in the same request.
  const results: Record<string, boolean> = {};
  for (const side of ["long", "short"] as const) {
    const trigger = side === "long" ? price * (1 - TRADE.stopPct) : price * (1 + TRADE.stopPct);
    const sl = [{ desiredMint: USDC, triggerPrice: String(Math.round(trigger * 1e6)), requestType: "sl", entirePosition: true }];
    const r = await api<IncreaseResponse>("/positions/increase", increaseBody(owner, side, TRADE.collateralUsd, TRADE.leverage, sl, true));
    console.log(`\nquote ${side} 2x: ${JSON.stringify(r.quote)}`);
    console.log(`tpsl: ${JSON.stringify(r.tpslRequests)}; keeper signature ${r.requireKeeperSignature}; type ${r.transactionType}; meta ${JSON.stringify(r.txMetadata)}`);
    if (!r.serializedTxBase64) throw new Error("no transaction returned");
    await decode(`open ${side} 2x with stop at ${trigger.toFixed(2)}`, r.serializedTxBase64, owner);
    results[`open-${side}`] = await simulate(r.serializedTxBase64);
    await sleep(500);
  }

  // (d) Closes, both routes, against public positions (a long's close swaps its SOL back to USDC).
  const pubs = await publicPositions();
  if (!pubs.length) console.log("\nno public SOL position found among the week's top traders; closes not quoted");
  for (const pub of pubs) {
    const body = { positionPubkey: pub.position, desiredMint: USDC, entirePosition: true, maxSlippageBps: String(TRADE.maxSlippageBps), sizeUsdDelta: "0", collateralUsdDelta: "0" };
    for (const route of ["/positions-gasless/decrease", "/positions/decrease"]) {
      const d = await api<DecreaseResponse>(route, body);
      console.log(`\nclose ${pub.side} via ${route} (public ${pub.position}): keeper signature ${d.requireKeeperSignature}, request ${d.positionRequestPubkey}`);
      console.log(`quote: ${JSON.stringify(d.quote)}\nmeta ${JSON.stringify(d.txMetadata)}`);
      await decode(`close ${pub.side} via ${route}`, d.serializedTxBase64, pub.owner, { owner: pub.owner, position: pub.position, usdcMint: USDC });
      results[`close-${pub.side}${route.replaceAll("/", "-")}`] = await simulate(d.serializedTxBase64);
      await sleep(500);
    }
  }
  console.log(`\nlocation: every endpoint answered (no 451/403)`);
  console.log(`RESULT ${Object.entries(results).map(([k, v]) => `${k}=${v ? "OK" : "FAIL"}`).join(" ")}`);
}

main().catch((e) => {
  if (e instanceof LocationRefused) {
    console.error(`REFUSED ON LOCATION: ${e.message}\nStopping. The agent does not route around this.`);
    process.exit(2);
  }
  console.error(e);
  process.exit(1);
});
