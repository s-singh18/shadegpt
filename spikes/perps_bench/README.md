# Perps bench: the M0 measurements

A throwaway localnet program that runs the perp circuits (`solana/pool/encrypted-ixs`) with the account lists the real `shade_pool` handlers will need. It answers two questions: can the traded market stay hidden, and is 3x safe at MPC speed? **Never deploy it.** It moves no tokens and checks no authority.

Measured 2026-12-29 on an Arcium 0.20.0-rc.4 localnet with 2 nodes. Arcium's devnet cluster (offset 456) also has 2, so callback sizes there will match. Raw numbers: `perps-measurements.json`.

## Results

Every balance, position, commitment, net flow and revealed total equalled `packages/shared/src/perps.ts`, across opens, closes at a profit (in USDC and in SOL), a refusal, added collateral, and healthy and underwater liquidations.

| Step | Send to callback, alone | Queue transaction | Callback transaction |
|---|---|---|---|
| `perp_v3` | 3.3–4.0 s | 1,052 of 1,232 bytes, up to 161k CU | **3,598 of 4,096 bytes**, up to 454k CU |
| `liquidate_v3` | 3.5 s | 851 bytes, up to 142k CU | 3,599 bytes, up to 447k CU |
| `settle_epoch_v3` | 2.9–3.0 s | 615 bytes, up to 127k CU | 2,572 bytes, up to 416k CU |

Settle's callback carries stand-ins for its token accounts, but makes no transfers, so the real one uses more compute.

- **The hidden market fits in one callback.** Arcium's callbacks are version 1 transactions (4,096 bytes), so `multi-tx-callbacks` isn't needed. About 500 bytes are left. Each extra cluster node adds a 666-byte signature, so **a 3-node cluster would not fit.** Check the mainnet cluster's size before M5.
- **Orders on one pool run one at a time, about 3 s each**, because each reads the encrypted state the one before it writes. That is about 20 a minute. Different pools run in parallel: two orders on two pools finished in 3.4–4.0 s. One account per market would not help by itself, since all markets still share the pool's `Flow`.
- **A liquidation can jump the queue.** Behind 4 orders it took 12.7–14.2 s with no priority and 4.8–7.2 s with `cu_price_micro` of 1 or more (5 runs). It still waits for the order already running. A price of 1 cost the keeper 2,151 lamports more.
- **Three fresh prices take 3 transactions** (1 feed takes 2), built with Pyth's SDK from a live Hermes update and not sent. The time to land them wasn't measured.

## What this says about 3x

A 3x position is liquidated with 5% of its value left, so the pool loses money only if the price moves about 5% further before the liquidation lands. The largest moves on Binance 1 s candles, 2025-10-10 20:45–21:51 UTC (that day's crash), were:

| Window | SOL | BTC | ETH |
|---|---|---|---|
| 10 s | −3.3% / +3.2% | −2.5% / +3.8% | −3.2% / +3.1% |
| 15 s | −3.3% / +3.6% | −2.7% / +2.8% | −3.0% / +3.3% |
| 30 s | −4.2% / +4.1% | −3.6% / +3.0% | −3.5% / +4.2% |
| 60 s | −4.4% / +5.6% | −6.0% / +3.5% | −4.1% / +5.4% |

One liquidation is well inside the margin. **Many at once are not:** at 3 s each, roughly the first 8 finish within 30 s, and about 18 take a minute, which is where the margin runs out. This is one event on one exchange; the M2 simulation has to cover more.

## For the real program (M1)

1. **Read outputs with `verify_output_raw`, field by field.** Arcium's typed `verify_output` overflows Solana's 4 KB stack frame on the 1.5 KB results of `perp_v3` and `liquidate_v3`. The signature check is the same.
2. **No arrays of structs in circuit outputs.** The callback macro doesn't generate their type. `settle_epoch_v3` now returns `[u64; 18]`.
3. **Seed the book alone.** Two first orders in flight would both carry `fresh_book`, and the second would erase the first.
4. **Queue liquidations with `cu_price_micro` 1, and everything else with 0**, fixed by the program so a trader can't outbid the keeper.
5. **Finding a callback's signature:** both nodes submit it and the slower one fails with Arcium's error 6204. Take the one without an error.

## Run it

Same toolchain as [solana/pool](../../solana/pool/README.md). Only one localnet can run at a time.

```sh
export ARCIUM_NO_UPDATE_CHECK=1 PATH=/tmp/anchor-bin:$HOME/.local/share/solana/install/releases/4.4.2/solana-release/bin:$PATH
(cd ../../solana/pool && arcium build --skip-program --skip-keys-sync)
npm install && mkdir -p build target/deploy
for c in deposit_v2 perp_v3 liquidate_v3 settle_epoch_v3; do cp ../../solana/pool/build/$c.* build/; done
# A new clone has no program key: make one, then put its address in Anchor.toml and declare_id!.
solana-keygen new --no-bip39-passphrase -o target/deploy/perps_bench-keypair.json
anchor build --ignore-keys -- --features localnet
(sleep 100000 | arcium localnet --skip-build) &
./run.sh               # results against perps.ts, about a minute
BENCH=queue ./run.sh   # the queue and priority, about a minute
```
