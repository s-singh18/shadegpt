# Jupiter Perps spike: findings

_Run 2026-12-27 ~02:45 UTC, read-only. Script: `agent/scripts/jup-perps-spike.ts`._

This spike checks whether the leverage agent can trade SOL-PERP on Jupiter Perps through `perps-api.jup.ag/v1` with our `@solana/kit` v8. It quotes opens and closes, decodes each serialized transaction (its signers, programs, the perps instructions and their arguments) and simulates it with `sigVerify: false`. Nothing is signed or sent.

The owner is a public, funded exchange wallet. The closes are quoted against public open positions of the week's top traders.

```sh
cd agent && npx tsx scripts/jup-perps-spike.ts [ownerAddress]   # MAINNET_RPC_URL optional
```

## Answers

| Question | Answer |
|---|---|
| Does Jupiter refuse this machine? | No. Every endpoint answered: pool-info, market-stats, positions, top-traders, increase, both decreases. If one ever answers HTTP 451, or a 403 naming a region, the agent stops. It never routes around it. |
| Who builds the transactions? | Jupiter's API, for every action. The agent signs them. It does not build them from the IDL. |
| How are they sent? | Opens and instant closes need **Jupiter's keeper signature** (`requireKeeperSignature: true`, `transactionType: "instant"`). The agent signs, then posts `{action, serializedTxBase64}` to `POST /transaction/execute`; the keeper co-signs and sends, and the reply is `{action, txid}`. The market-request close is signed by the owner alone and sent by us. |
| Does the stop ride with the open? | **Yes, atomically.** `tpsl: [{requestType: "sl", ...}]` on the increase request puts `instantCreateTpsl` in the same transaction as `instantIncreasePosition`. |
| Do the transactions simulate under kit v8? | Yes, all six: open long and short at 2x with a stop, and the close of a public long and a public short by each route. |
| Does the screenshot of Sohil's panel reproduce? | Yes. See below. |
| Is the cost model right? | Yes, within rounding. See below. |

## The live request bodies (2026-12-27)

**The published spec does not match the live validator.** `GET /v1/docs` describes `asset`, `inputToken`, `inputTokenAmount` and `receiveToken`. The live `/v1` rejects those (`Required at "marketMint"` and so on) and accepts the older names below. Treat any validation error as a stop, never retry with another body shape, and rerun this spike if Jupiter changes the API.

Open (`POST /positions/increase`). Amounts are integers with 6 decimals. Collateral is SOL for a long (the USDC is swapped inside the transaction) and USDC for a short.

```json
{ "walletAddress": "<agent wallet>", "marketMint": "So111…112", "inputMint": "EPjF…Dt1v",
  "collateralMint": "<So111…112 for long | EPjF…Dt1v for short>", "side": "long|short",
  "leverage": "2", "maxSlippageBps": "100", "collateralTokenDelta": "24000000",
  "includeSerializedTx": true,
  "tpsl": [{ "desiredMint": "EPjF…Dt1v", "triggerPrice": "53375902", "requestType": "sl", "entirePosition": true }] }
```

- `triggerPrice` must be the raw integer (`"53375902"` for $53.375902). A decimal string returns a 500.
- `requestType` is `"tp"` or `"sl"`, at most 2 per position.
- The API ignores `entirePosition: true` in `tpsl[]`. It writes `entirePosition: false` and `sizeUsdDelta` = the full size. That is the same thing while the size never changes, and the agent never resizes a position.

Close, instant (`POST /positions-gasless/decrease`), or as a request the keeper fills later (`POST /positions/decrease`). Both take the same body:

```json
{ "positionPubkey": "<position>", "desiredMint": "EPjF…Dt1v", "entirePosition": true,
  "maxSlippageBps": "100", "sizeUsdDelta": "0", "collateralUsdDelta": "0" }
```

Execute (`POST /transaction/execute`): `{ "action": "increase-position" | "decrease-position" | …, "serializedTxBase64": "<signed>" }`. This was not exercised, because it needs a real signed transaction. Day 0 tests it.

Read: `GET /positions?walletAddress=`, `GET /pool-info?mint=`, `GET /market-stats?mint=`.

## What the transactions contain

| Action | Instructions (in order) | Signers |
|---|---|---|
| Open long + stop | ComputeBudget ×2; ATA create; `setTokenLedger`; `instantIncreasePositionPreSwap` (USDC→SOL); `instantIncreasePosition` (`collateralTokenDelta: null`, so it takes the swap's output); Token CloseAccount; `instantCreateTpsl` | owner (fee payer), keeper `Ag28…HRjv`, `perpSnt3…mEYx` |
| Open short + stop | ComputeBudget ×2; Ed25519 verify + Doves oracle ×2 (a signed price update); `instantIncreasePosition` (`collateralTokenDelta` = 24 USDC); `instantCreateTpsl` | same three |
| Close, instant | ComputeBudget ×2; Ed25519 + Doves ×2; for a long, ATA creates, SyncNative and `setTokenLedger`; `instantDecreasePosition2`; for a long, an unnamed instruction that swaps back to USDC; Token CloseAccount | same three |
| Close, request | ComputeBudget ×2; `createDecreasePositionMarketRequest` | owner only |

Programs seen: ComputeBudget, System, Token, Associated Token, Ed25519SigVerify, the Doves oracle (`DoVEsk76…597e`) and Jupiter Perps (`PERPHjGB…QJu`). Nothing else. The owner pays every fee, including on the "gasless" route.

Two of these instructions are newer than the public IDL (julianfssen/jupiter-perps-anchor-idl-parsing):
- `instantIncreasePositionPreSwap(amountIn u64, minOut u64)` and `instantDecreasePosition2`. Their names match the Anchor discriminators, and their argument layouts decode with no bytes left over.
- `instantDecreasePosition2` **reorders its accounts**: index 11 holds a Doves price account, not the collateral custody. So the agent checks its accounts by membership, not by index.

One perps instruction is unnamed: `8b8deec529d3ac13`, with 17 accounts and one u64. It follows the decrease when a long closes to USDC.

### Price and slippage bounds as sent

- **Position price:** `priceSlippage` is the quote's price ±1.0%: 60.097 on a 59.50 long, 58.909 on a short. That is the 100 bps asked for, not the old client's `u64::MAX`.
- **A long's collateral swap on open:** `minOut` = quote × 0.95 exactly. `quoteSlippageBps` is 500, whatever `maxSlippageBps` says, so the swap accepts up to 5% slippage.
- **A long's swap back on close:** the unnamed instruction's u64 was **0**, and the request route's `jupiterMinimumOut` is `null`. If that argument is a minimum-out, the swap back has no floor.
- **Mitigation:** both swaps are priced off the oracle update inside the same transaction, which limits the exposure. But the arguments alone don't protect the agent, so the adapter checks the simulated balance changes before signing (next section).

## Verify-before-sign (for `agent/src/adapters/jupiterPerps.ts`)

The API builds the transaction and the agent's key signs it, so the agent checks it first and refuses on any mismatch.

1. **Shape.** The fee payer is the agent wallet. The agent wallet is the only signer from our side; the other signers may only be Jupiter's keeper keys. Every program is in the allowlist above. Every perps instruction is in the action's allowlist, by discriminator: open = `setTokenLedger`, `instantIncreasePositionPreSwap` (long only), `instantIncreasePosition`, `instantCreateTpsl`; close = the instant close's set, or `createDecreasePositionMarketRequest`.
2. **Arguments.**
   - `side` matches the intent, and `sizeUsdDelta` is within 1% of the intended size.
   - `priceSlippage` is within `maxSlippageBps` (+0.05%) of the quoted entry.
   - The stop's `triggerPrice` equals the intended stop to the micro-dollar, and `triggerAboveThreshold` is true exactly for a short.
   - A long's `amountIn` equals the collateral.
   - `requestTime` is within 60 s of now.
3. **Accounts.**
   - The agent wallet is the `owner` of every perps instruction.
   - The position equals the API's `positionPubkey`.
   - The stop's `receivingAccount` is the agent's USDC ATA.
4. **Effects, by simulation.** Simulate with `accounts: [agent USDC ATA, agent wSOL ATA, agent wallet]` and compare before and after:
   - **Open:** USDC falls by exactly the collateral, and SOL falls by fees and rent only.
   - **Close:** USDC rises by at least 99% of the quote's `transferAmountToken`.
   - This covers both swap floors that the arguments leave loose.

## The screenshot, reproduced

The quote used the same inputs as Sohil's Jupiter panel (10 USDC, 10x, long). Prices moved between the two, so the check compares ratios:

| | Panel (2026-12-26) | API quote | Match |
|---|---|---|---|
| Entry / liquidation | $59.56 / $53.77 | $59.50 / $53.71 | — |
| Liquidation distance | 9.721% | 9.731% | yes, within the panel's cent rounding (±0.017%) |
| Size per $1 of collateral | 9.918 ($99.18) | 9.918 ($99.18) | exact |
| Fees / size | ≈0.071% ($0.07 rounded) | 0.070% ($0.0595 open + $0.0099 impact) | yes |

The quote also gives `positionCollateralSizeUsd` 9.92. So **the long's collateral swap costs 0.106%** of the collateral ($10 − $0.0694 fees − $9.92). That corrects the earlier estimate of about 3 bps, which was taken from the panel's rounded figures. The 2x quotes agree: $24 → $23.94 after $0.0335 of fees, a swap of 0.11%. A short (USDC collateral) has no swap: $24 → $23.96.

## Costs measured against the research model

| Item | Live (2026-12-27) | Model (`harness.py`) |
|---|---|---|
| Open/close fee | 0.06% (`openFeePercent`) | 0.06% |
| Price impact at $48–$99 | 1 bp (`priceImpactFeeBps`) | 1 bp |
| Long collateral swap | 0.106% each way, measured on open | 0.10% each way |
| Borrow | 0.0014%/h long, 0.0005%/h short | LIVE 0.004 / 0.002; NOW 0.0014 / 0.0005 |
| Keeper delay | Instant opens and closes fill in the same transaction at the oracle price inside it; a market-request close waits up to 45 s (`maxRequestExecutionSec`) | 0.03% per side (now conservative) |
| Liquidation at 2x | Long $29.91 and short $89.09 from $59.50 (49.73% / 49.73%) | 49.74% |
| Network | Fee 15.7k–18.3k lamports with priority; rent 0.0070 SOL (long + stop), 0.0055 SOL (short + stop), 0.0052–0.0067 SOL (instant close) | — |

The rent is expected back when the accounts close, but that is not yet verified. The design keeps 0.02 SOL in reserve, which covers one open and one close with room to spare.

## Open questions, settled on day 0 or before

1. `POST /transaction/execute` end to end: the reply, and how fast the signature confirms. Day 0 sends one real transaction, after Sohil's go-ahead.
2. When a position closes, is its stop request account closed and its rent refunded? If not, the close path cancels it (`DELETE /tpsl`) to reclaim the rent.
3. A stop that fires leaves no position. The agent must read that from `GET /positions` and record a stop-out, not an error.
4. Is the rent refunded on close? Check the agent wallet's SOL before and after.
5. If Jupiter moves the live validator to the documented body, the adapter stops on the first validation error, and this spike is rerun.
