# Handoff: post fresh Pyth prices for the app and agent (shade_pool M4)

_Written 2026-12-24, branch `private-defi-solana`._

> **Status (2026-12-28): done, and run on devnet.** The app's poster key `pqWF…Vzij` posted before every `/swap` swap and provide from 2026-12-26, and every `refresh_price` read `7UVim…` with no `StalePrice`. On 2026-12-28 the agent's delegate key posted before its own swap. Still to check: posting off (503 → clean `StalePrice`) and a skipped post (`posted: false`), in [handoff-shade-pool-v2-devnet.md](handoff-shade-pool-v2-devnet.md) § Still to test.
>
> _Original status (2026-12-24): built, unit-tested, not yet run on devnet._ The decisions taken: sign first, then post; the receiver SDK; a server key for the app and the delegate key for the agent. Code: `packages/shared/src/pythPost.ts`, `app/lib/server/pythPost.ts` + `app/app/api/pyth/post/route.ts`, `runStep`'s `beforeSend` and `signThenSend` in the app client, `ConfidentialSwapExecutor`'s `poster`. Summary in `solana/pool/README.md`, "Price posting". Left to do: the devnet run under Verify.

## Goal

Make private swaps on the app pool work on devnet, from the Swap page and from the agent. Today every swap there fails `StalePrice`, because no devnet SOL/USD account is fresh enough on its own. The devnet test suite already solved this by posting a fresh Hermes update before each refresh. Do the same for:

1. **The app (`/swap`)**, with the Pyth key kept on the server.
2. **The agent** (`ConfidentialSwapExecutor`, and `PoolKeeper` if needed).

Out of scope: program or circuit changes, and mainnet. Pyth sponsors mainnet feeds, so mainnet may not need posting at all.

## Rules that apply (from `CLAUDE.md` and earlier sessions)

- **Rule 5:** every external service has a mock adapter. Real chain sends stay behind `EXECUTION_ENABLED`.
- **Rule 3:** the server never sees strategy data. A price-posting route takes no order details, only "post now". Logs carry counts only.
- **Rule 6:** run `pnpm typecheck` and `pnpm test` before calling it done. Update `ROADMAP.md` (the M4 follow-ups bullet "Pyth on devnet for the app and agent").
- **Never print `PYTH_API_KEY`** or the Helius key (`HELIUS_DEVNET_RPC`, an API key only, not a URL). Both live in `solana/pool/.env.devnet`; the user pastes keys into env files themselves. Mask output: `sed -E 's#api-key=[^ &"]*#api-key=***#g; s#Bearer [A-Za-z0-9._-]+#Bearer ***#g'`.
- **Ask before spending devnet SOL, and state the cost first.** Never print `~/.config/solana/id.json`. Always pass `-u devnet` or `--url` to the Solana CLI.
- Commit only when asked.

## How a price reaches the pool

- `refresh_price` (permissionless) copies a Pyth `PriceUpdateV2` into the pool. It accepts the account only if:
  - it's owned by the Pyth receiver `rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ`;
  - it's fully verified;
  - its feed id is the pinned SOL/USD feed `ef0d8b6f…b56d` (`PYTH_SOL_USD_FEED_ID` in `packages/shared/src/shadePool.ts`).

  Then it checks freshness, `PriceRegressed` (the update must be newer than the pool's), `WideConfidence` and `SpreadTooWide`.
- `swap` calls `require_fresh_price(now)`: the stored `price_publish_time` must be within `max_price_age_secs` of the cluster clock when the swap lands. **The app pool allows 15 s** (`DEVNET_APP_POOL_PARAMS`). The suite's main pool allows 30 s.
- `deposit`, `withdraw`, `settle_epoch`, `init_pool` and liquidity moves don't need a fresh price.

## What's on devnet

- **`7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE`** is Pyth's shard-0 SOL/USD push account: `new PythSolanaReceiver(...).getPriceFeedAccountAddress(0, feedIdBytes)`. It updates, but was about 30 s old when measured. That's too old for 15 s.
- **`HB9yUZ6mchjhWLU7EYxYNPH2Yox4uiJuSYN2KxtZ5i9T`** is a third party's account, now updated only rarely (minutes old). It's still the localnet fixture (`Anchor.toml`, `tests/fixtures/pyth_sol_usd.json`), which is correct.
- `DEVNET_PYTH_SOL_USD_ACCOUNTS` in `packages/shared/src/shadePool.ts` lists both, `7UVim…` first. The app (`PYTH_ACCOUNTS` in `app/lib/client/shadePool.ts`) and the agent (`pythAccounts` in `agent/src/config.ts`) read the freshest of the list.
- **Hermes needs a key** since the Pyth Core upgrade (2026-08-26): `Authorization: Bearer <PYTH_API_KEY>`. Without it, calls get a 401. The suite uses `https://pyth.dourolabs.app/hermes`; the agent's default is `https://hermes.pyth.network` (`PYTH_HERMES_URL`). The user's key works (checked 2026-12-24).

## The working reference: the devnet suite

`solana/pool/tests/shade_pool.ts`, function `pushPythPrice()`, passed 12/12 on devnet on 2026-12-24:

```ts
const hermes = new HermesClient(HERMES_URL, { accessToken: process.env.PYTH_API_KEY });
const upd = await hermes.getLatestPriceUpdates(["0x" + feedHex], { encoding: "base64" });
const builder = pythReceiver.newTransactionBuilder({ closeUpdateAccounts: true });
await builder.addUpdatePriceFeed(upd.binary.data, 0);   // shard 0 → writes 7UVim…
const txs = await builder.buildVersionedTransactions({ computeUnitPriceMicroLamports: 1 });
await pythReceiver.provider.sendAll(txs, { commitment: "confirmed" });
```

- This is **2 transactions**: write and verify the encoded VAA, then update the push feed. The VAA account is closed, so only fees are spent: about 0.00003 SOL per post.
- **Packaging gotchas:**
  - `@pythnetwork/pyth-solana-receiver` (^0.17) is built on `@solana/web3.js` 1.x and Anchor 0.29. Its ESM build fails to import `jito-ts` by extensionless paths, so the suite loads it through `createRequire(__filename)`. Don't use `import.meta.url`: the test file compiles to CommonJS.
  - `jito-ts` ships a nested `@solana/web3.js@1.77`, which crashes on `rpc-websockets`. `solana/pool/package.json` has `"overrides": {"jito-ts": {"@solana/web3.js": "1.99.0"}}`, and the nested lockfile entries had to be deleted before reinstalling.
  - `app` and `agent` use `@solana/kit`, not web3.js. Pulling the receiver SDK into either brings web3.js, Anchor 0.29 and jito-ts with it. Weigh that against hand-building the receiver's instructions with kit (see Open decisions).

## Where the price is used today

- **App, `app/components/swap/SwapCard.tsx` `doSwap()`:**
  1. `fillPrice(state, pool.pyth)` (shared) picks the freshest account from `PYTH_ACCOUNTS`.
  2. If it's newer than the pool's price, it prepends `refreshPriceIx` to `swapIx` in the same transaction.
  3. It sends through `runStep()` in `app/lib/client/shadePool.ts`, which the wallet signs.
- **App, `app/lib/client/shadePool.ts`:** `readPool()` and `readPyth()` read the accounts. There's no server involvement yet. API routes live in `app/app/api/*`; follow their pattern for auth and rate limiting.
- **Agent, `agent/src/adapters/shadePool.ts`:**
  - `RpcShadePoolVenue.queueSwap()` prepends `refreshPriceIx(priceAccount)` to `swapIx`.
  - `ConfidentialSwapExecutor.run()` gets the price from `PythPullPriceSource` (`agent/src/adapters/priceSource.ts`). That source refuses updates older than `maxAgeSecs - marginSecs`, so today it refuses on devnet.
  - `PoolKeeper` settles epochs and doesn't need a price.
  - `MockShadePool` (in `shadePoolMock.ts`) is the rule 5 mock.
  - `agent/src/config.ts` already reads `PYTH_API_KEY` and `PYTH_HERMES_URL` (`pythApiKey`, `hermesUrl`, `hermesNeedsKey()`).

## Proposed design (confirm with the user before building)

**App: a server route posts, the browser swaps.**
- Add `POST /api/pyth/post`, or similar. The server fetches the Hermes update with `PYTH_API_KEY` from server env (never `NEXT_PUBLIC_`), then posts it to `7UVim…`, paid by a small server fee-payer key.
  - It returns `{ publishTime, account }`, with no order data.
  - Rate-limit it: skip posting if `7UVim…` is already under about 5 s old, and cap posts per minute, so it can't drain the fee-payer.
- The browser calls the route just before building the swap, then refreshes from `7UVim…` in the swap transaction as it does now.
- Behind an adapter, with a mock (rule 5), so tests and `MARKET=mock` never hit Hermes.
- The price data is public and signed by Pyth, so the server is not a trust point for the price. It's only a convenience and a fee-payer.

**Agent: post inside the enclave before `queueSwap`.**
- Add a `PythPoster` adapter (real and mock).
- `ConfidentialSwapExecutor` posts, then re-reads the price, re-checks `minAmountOut`, then refreshes and swaps.
- Pay from the delegate key, whose fee SOL the user tops up, or from the keeper key. Decide which.
- Respect `EXECUTION_ENABLED`: with it off, don't post, and return `simulated` as now.

## Open decisions for the user

1. **Phantom approval delay vs the 15 s limit.** The price is posted, then the user takes seconds to approve in Phantom, and the swap must land within 15 s of the price's publish time. A slow approval fails `StalePrice`. The tx fails, the order isn't queued, and only fees are lost. Options:
   - (a) have the wallet sign the swap first (`solana:signTransaction`), then post the price, then send. This needs a variant of `runStep`/`sendInstructions`.
   - (b) raise the app pool's `max_price_age_secs`. That's fixed at `init_pool`, so it means a new pool, and the README's audit advises 5–15 s.
   - (c) accept retries.
2. **Receiver SDK vs hand-built instructions** in `app` (server only) and `agent`. The SDK is quickest. Hand-building with kit keeps web3.js and Anchor 0.29 out, but means encoding Wormhole `init_encoded_vaa`, `write_encoded_vaa` and `verify_encoded_vaa_v1`, plus the push oracle's `update_price_feed`, and splitting the VAA across transactions. Hand-built would need golden tests against the SDK's output.
3. **Who pays** on the server (a new devnet key funded with about 0.05 SOL?) and in the agent (the delegate or the keeper).

## Verify

- Unit tests with the mock poster: the app route skips when fresh, rate-limits, and never logs the key; the executor posts, then re-quotes, then refuses below `minAmountOut`; with `EXECUTION_ENABLED=0`, it doesn't post.
- `pnpm typecheck`, `pnpm test`, `pnpm lint`.
- On devnet, with the user's yes and cost stated: one swap from `/swap` and one copilot swap from the agent, each followed by a settle. Prerequisite: the app pool exists, is seeded, and its first epoch has started (the user does this from `/pool` and `/swap`).

## References

- `docs/handoff-shade-pool-devnet.md` step 6: devnet run results and the `HB9yUZ6` → `7UVim` finding.
- `solana/pool/README.md`: "Test from the app" and "Pre-devnet audit" (price age).
- Program: `solana/pool/programs/shade_pool/src/lib.rs`: `refresh_price` (~l.201), `swap` (~l.347), `require_fresh_price` (~l.1036).
- Devnet program `FgRbHECjyNiJECtLBKicQVLKTfSRcLuBvgT3WVzsXhLo`, Arcium cluster offset 456.
