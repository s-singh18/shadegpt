# Handoff: fix the two shade_pool circuit bugs before the first circuit release

_Written 2026-12-24. Do this **before** `docs/handoff-shade-pool-devnet.md` step 2. Changing a circuit changes its hash, and the release and the deployed program both pin that hash._

## Why now

The pre-devnet audit (`solana/pool/README.md` § Pre-devnet audit, "Open") left two circuit bugs:

1. **Dust order:** an order whose fill rounds to zero still succeeds, and the user loses the amount.
2. **Unchecked arithmetic:** `as u64` casts and `+` on encrypted values have no overflow guard.

The circuit release (`shade-pool-circuits-v1`) is not published, and nothing is deployed to devnet. A fix now costs a rebuild and a localnet run. After the release, the same fix needs a `-v2` tag, a bump to `CIRCUIT_BASE_URL`, a program upgrade and new computation definitions on devnet.

## Rules (from the user; still apply)

- Commit only when asked. Keep `ROADMAP.md` current (CLAUDE.md rule 1).
- Run `pnpm typecheck` and `pnpm test` before calling it done (rule 6).
- **Rule 2: refuse, never clamp.** A bad order is refused (`ok = false`) with balances unchanged, never filled at a reduced size.
- Don't publish the release or spend devnet SOL. That is the devnet handoff's step 2, and it needs the user's yes.
- Stop only processes you started.

## The code

`solana/pool/encrypted-ixs/src/lib.rs` (224 lines). The `swap` circuit:

```rust
let amount = o.amount as u128;
// u128 intermediates: amount × price overflows u64. Both round down, in the pool's favour.
let base_out = (amount * (base_scale as u128) / (ask as u128)) as u64;   // buy: base received
let quote_out = (amount * (bid as u128) / (base_scale as u128)) as u64;  // sell: quote received

let covered = if o.buy_base { o.amount <= b.quote } else { o.amount <= b.base };
let capped  = if o.buy_base { o.amount <= max_in_quote } else { o.amount <= max_in_base };
// nf = flow with this order added: nf.quote_in + o.amount, nf.base_out + base_out, etc.
let solvent = (nf.base_out as u128) <= (reserve_base as u128) + (nf.base_in as u128) && ...;
let ok = covered && capped && solvent;
if ok { /* b.quote - o.amount; b.base + base_out; ... f = nf */ }
```

`ask`, `bid`, `base_scale`, the caps and the reserves are public `u64` arguments the program passes at queue time. The order (`buy_base`, `amount`) and the balances are encrypted.

### Bug 1: dust fill

- **Where it happens on SOL/USDC.** With base = 9 decimals and quote = 6, `ask` and `bid` are about 1.5e8 (150 USDC × 10⁶), well below `base_scale` = 1e9. So:
  - **Buys never round to zero:** 1 quote unit buys about 6 base units.
  - **Sells of 1–6 lamports** give `quote_out = 0`. The user's base is debited and nothing is credited. The audit text says "dust buy", but on this pair the reachable case is a **sell**.
  - Fix both directions, because another pair (price above `base_scale`) flips it.
- **Fix:** add `filled = o.amount == 0 || out > 0` to `ok`, where `out` is `base_out` for a buy and `quote_out` for a sell.
  - Keep `amount == 0` valid: the field doc says zero is a no-op order for keeper dummies.
  - Use the **u128** value for the `> 0` test (see bug 2).

### Bug 2: unchecked arithmetic

- **`as u64` truncation in `swap`.** `amount * base_scale / ask` overflows u64 when `ask` is tiny relative to `base_scale`, which is a cheap base asset. The cast then silently wraps.
  - **Fix:** keep `base_out`/`quote_out` as u128.
  - Add `fits = out_wide <= u64::MAX as u128` to `ok`.
  - Cast only after the check.
- **Additions** (`b.base + base_out`, `b.quote + quote_out`, `nf.quote_in + o.amount`, `nf.base_out + base_out`, ...):
  - Compute them in u128.
  - Fold "every result ≤ u64::MAX" into `ok`. They're unreachable at real token supplies, but a wrapped **flow** total would make `settle_epoch` reveal a wrong net and move the wrong number of real tokens. That is an insolvency bug, not a user-loss bug, which is why the guard is worth its cost.
- **`deposit`: do not add a refusal.**
  - The tokens are already in custody when the circuit runs. Refusing would strand them unaccounted.
  - A balance can't exceed the mint's total supply (≤ u64::MAX), because every unit in a ledger is backed by a token in custody or the reserve. So `b.x + amount` can't overflow.
  - Leave it, and add a comment saying why.
- **`withdraw` and `settle_epoch`** already subtract only after a `<=` comparison. No change.
- **Check how Arcis treats u64 overflow** (wraps in the field, or fails to compile/execute) before deciding how much to guard. The Arcis docs for 0.20.0-rc.4 are the authority. If an operation is costly in MPC (u128 multiply and compare), measure the swap circuit's ACU before and after. It is 1,220 M ACU now, and `swap` is the hot path.

## Tests

- **Localnet suite** (`solana/pool/tests/shade_pool.ts`): add a case next to "a swap the balance can't cover":
  - A user sells **5 base units** (`sellOut(5n) === 0n` at the stub price of 150).
  - Expect `expectBalances(u, false)`: refused, balance unchanged.
  - Keep a zero-amount order passing, if a test covers it (none does today; add one only if it's cheap).
- **Overflow:** an order with a tiny `ask` can't be driven from the test, because the price comes from `set_price` or Pyth and the circuit gets ask/bid from the program.
  - Use a localnet pool with `set_price(1, 0)` and a huge `base_scale`? `base_scale` is fixed by the mint's decimals (max 9 → 1e9), so a u128 overflow before the cast needs `amount × 1e9 / 1 > u64::MAX`. That means `amount > 1.8e10`, which is reachable with test mints.
  - Sketch: a stub pool priced at `1`, a user with 2e10 quote buying base. Today this wraps; after the fix it's refused.
  - Do it if it's cheap. Otherwise document why it's untested.
- **Rust unit tests** (`programs/shade_pool/src/lib.rs`, 30 today) cover program logic, not circuits. Circuits are only exercised by the localnet suite.
- **TypeScript:** if the swap math is mirrored anywhere, update it. Today only the test's `buyOut`/`sellOut` mirror it, and `packages/shared/src/shadePool.ts` doesn't exist yet (M4).

## Rebuild order (the build order matters)

`circuit_hash!` reads `build/<name>.hash` at **compile** time, so the circuits come first:

```sh
cd solana/pool
export ARCIUM_NO_UPDATE_CHECK=1
mkdir -p /tmp/anchor-bin && ln -sf ~/.avm/bin/anchor-1.2.2 /tmp/anchor-bin/anchor
export PATH=/tmp/anchor-bin:$HOME/.local/share/solana/install/releases/4.4.2/solana-release/bin:$PATH

arcium build --skip-program --skip-keys-sync        # circuits → build/*.arcis, build/*.hash
anchor build --ignore-keys                          # devnet program (id FgRb…XhLo); check e_flags at ELF offset 48 is 0x3
mkdir -p target/devnet && cp target/deploy/shade_pool.so target/idl/shade_pool.json target/devnet/
anchor build --ignore-keys -- --features localnet   # localnet program (id 9jq8…) for the suite
cd build && shasum -a 256 deposit.arcis settle_epoch.arcis swap.arcis withdraw.arcis > SHA256SUMS
```

- **The localnet must be restarted after a circuit change.**
  - `arcium localnet` preloads `artifacts/*_raw_circuit_0.json` and computation definitions from its start.
  - A computation definition that already exists is reused by `initCompDef`.
  - Restart it, then run:

```sh
(sleep 100000 | caffeinate -i arcium localnet --skip-build) &    # wait for the 4 arx-node containers
ARCIUM_CLUSTER_OFFSET=0 ANCHOR_PROVIDER_URL=http://127.0.0.1:8899 ANCHOR_WALLET=~/.config/solana/id.json \
  caffeinate -i npx ts-mocha -p ./tsconfig.json -t 3000000 tests/shade_pool.ts
```

- **Expect** 11 tests: 10 pass and 1 is pending (the devnet-only LP exit). Each MPC step takes about 3 s.
- **If steps take 20 s or the seed settle leaves `flowSeeded` false,** the cluster is wedged ("Wrong MAC" in `artifacts/arx_node_logs/`). Restart the localnet.
- **Keep the Mac awake** (`caffeinate -i`). On 2026-12-24, idle sleep on battery stalled one run for 23 minutes and wedged the cluster on another.
- **Check whether a localnet is already running** before you start one (`pgrep -fl "arcium localnet|solana-test-validator"`). The last session left one running under `caffeinate -i`. Restarting it is fine, because that session started it for this work.

## When done, update

- **`docs/handoff-shade-pool-devnet.md`:**
  - the hash table under "Circuit SHA-256s at handoff" (lines ~48–53);
  - the "circuits are unchanged" bullet;
  - the program size and rent if they moved (now 806,320 bytes, 2.077 SOL devnet rent: `solana rent <size+45> -u https://api.devnet.solana.com`);
  - the devnet build's sha256 in "Step 1 is done".
- **`solana/pool/README.md`:** move the two items from "Open" to "Fixed" in § Pre-devnet audit, and update the circuit weights (ACU) if they changed.
- **`ROADMAP.md`:** add a line to the shade_pool audit entry, and update `_Last updated:_`.

Then continue with `docs/handoff-shade-pool-devnet.md` step 2: the release, then the SOL, both with the user's yes.
