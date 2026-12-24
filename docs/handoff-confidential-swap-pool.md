# Handoff: a confidential SOL/USDC swap against our own dark pool, on devnet

_Written 2026-12-23. Read with [solana-arcium-handoff.md](solana-arcium-handoff.md) (the overall plan),
[arcium-spike.md](arcium-spike.md) (what is already proven) and
[handoff-devnet-execution.md](handoff-devnet-execution.md) (why public devnet swaps are blocked)._

## The goal

Real `USDC → SOL` and `SOL → USDC` swaps that settle on devnet, where the **amount and direction of
each user's trade stay encrypted**. The counterparty is our own pool, not an external DEX.

## Why this is the easier path, not the harder one

The previous handoff found three blockers to a *public* devnet swap: the agent's mainnet-only gate,
Jupiter having no devnet deployment, and the vault's on-chain allowlist admitting only Jupiter.

**A confidential swap against our own pool sidesteps all three.** There is no Jupiter, no route, and
no `begin_swap` allowlist, because we are the venue. The swap is a circuit that debits one encrypted
balance and credits another at the Pyth price, and the pool's custody moves only in net, once per
epoch. So the dark-pool route is a *shorter* path to a real devnet fill than fixing the public one.

That makes this the recommended next build, and it is already phase 5C/6 of the agreed plan.

## What is already proven (do not rebuild)

The phase 2 spike in [`spikes/arcium_ledger/`](../spikes/arcium_ledger/README.md) **ran on devnet** on
2026-12-23 against Arcium's real cluster (offset 456), program `8XRNa6AsrEGFptYaKZ8VjBKw8CkeKJ8YuWEte5ndS8xr`:

- `deposit`, `swap`, `settle_epoch`, `withdraw` circuits, all passing, **5 of 5 tests**.
- Three concurrent swaps netted into one epoch, revealing only `+300 USDC, −2 SOL` — never the
  individual orders. **This is the core dark-pool property, already demonstrated.**
- ~3.5 s per MPC step, ~0.00001 SOL of Arcium fee plus refundable rent; a whole devnet run ≈ 0.005 SOL
  once rent is claimed back.
- The commitment escape hatch (`enter_exit_mode` / `exit_withdraw`) works, and every callback must
  return early in exit mode.
- Circuits live off-chain pinned by SHA-256 (on-chain storage would lock ~24.6 SOL of rent).

## The gap: what the spike deliberately left out

| Spike | Needed for a real devnet swap |
| --- | --- |
| Custody is **two integer counters** | Real SPL token accounts: devnet USDC `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU` and WSOL, owned by a pool PDA |
| Price is a **public argument** | Pyth (`PYTH_API_KEY` for Hermes, or sponsored price accounts over RPC); staleness circuit-breaker |
| `settle_epoch` only **reveals** the net | It must also **move tokens**: transfer the revealed net in/out of custody |
| No keeper | A permissionless `settle_epoch` caller on a timer; keeper liveness is a listed risk |
| No LP side | Minimal pool: who provides the SOL and USDC the pool trades against |
| No agent path | A `ConfidentialSwapExecutor` behind `EXECUTION_ENABLED`, with a mock (CLAUDE.md rule 5) |
| No UI | Swap page with a privacy label; `PreviewNote` until live (rule 4) |

## On the "confidential USDC mint": probably not needed, and not the core

Worth settling early, because it is the one place the idea as stated may cost a lot for little.

**The encrypted ledger already hides what you want hidden.** Per-user balances, and each trade's size
and direction, are ciphertext inside the MXE. A confidential *mint* would not add privacy to the swap
itself — the swap never touches a token account.

What a confidential mint *would* add is hiding the **deposit and withdraw amounts at the custody
boundary**, which is the one leak the ledger does not close (that, and the timing of per-user account
writes). So it is a **later privacy layer for the edges, not the mechanism for the swap**.

Two further facts to weigh:

- Token-2022 confidential transfers were **rejected for this project** on 2026-12-23, because no DEX
  accepts confidential balances. That reason **weakens here** — we are the DEX — but the rejection's
  second leg still stands: the extension only works for mints that enable it, and **real USDC and wSOL
  do not**. You would be minting your own fake USDC, so it proves the plumbing, not the product.
- The ZK ElGamal proof program **is re-enabled on devnet and mainnet** (spike, 2026-12-23), so it is
  technically available if you later want it.
- Arcium's own **C-SPL** confidential token standard is the more natural fit than Token-2022, but
  whether it is live is recorded as **unverified** — check before planning around it.

**Recommendation: build the pool on plain SPL custody first.** Treat a confidential mint as an
optional M5 that closes the deposit/withdraw leak. If you want it sooner, the cheapest honest version
is a Token-2022 mint of *test* USDC on devnet, labelled as such.

## C-SPL is not needed to trade any SPL token (wBTC, wETH, anything)

Settled 2026-12-23. **C-SPL changes how deposits and withdrawals look, never which tokens you can
trade.** The pattern is mint-agnostic because custody is public and only the *ledger* is private:

- Real tokens sit in ordinary SPL token accounts owned by the pool PDA. Anyone can see the pool holds
  50,000 USDC and 300 SOL. That is fine.
- Encrypted is the **accounting**: who owns which share, and what each order was. One encrypted
  balance per mint per user, inside the MXE.
- A swap debits one encrypted balance and credits another at the oracle price. **No token moves**, so
  no token needs a confidential representation during the confidential part.
- An epoch reveals exactly one number per mint — the pool's net flow. Only that net crosses the public
  token accounts; if orders net to zero, nothing moves at all.

Leaks: deposit and withdraw amounts at the boundary, and the per-epoch net. Hidden: the size,
direction, timing and running balance of every individual swap. That boundary leak is all C-SPL (or
M5) would close.

### What actually scales per mint

Adding wBTC is a reserve account, a price feed and a field in the circuit — not a new token standard.
The real costs:

| Cost | Why |
| --- | --- |
| **A price feed** | We price internally rather than routing to a market. No Pyth feed, no pair. |
| **Reserves on both sides** | To fill `USDC → wBTC` the pool must already hold wBTC. Each pair is working capital someone seeds (the LP question above). |
| **Directional risk** | We are the venue, so an epoch's net flow is a position the pool takes at oracle price. Many mints means many inventories drifting against us unless something rebalances. **This is a market-making problem, not a privacy one, and it is what limits how many pairs are sensible.** |
| **A thinner anonymity set** | Orders only hide inside orders in the same pair and epoch. Ten pairs splits flow ten ways — each pool gets *less* private. |

**Devnet caveat:** wBTC and wETH do not meaningfully exist on devnet, so anything tested there is a
mint we created. Multi-asset work proves the plumbing, not real liquidity. SOL/USDC stays the honest
demo pair.

## Milestones

**M1 — Pool custody, plain SPL (no new privacy).** A pool PDA owning a USDC ATA and a WSOL ATA.
`settle_epoch`'s callback moves the revealed net flow in and out. Port the spike's two counters to
these accounts. Devnet cost: small, plus the USDC/SOL you seed. *Deliverable: an epoch settles and
real tokens move.*

**M2 — Pyth pricing and circuit breakers. Built 2026-12-23.** `refresh_price` reads a Pyth
`PriceUpdateV2` on chain and `set_price` is now compiled only under the `localnet` feature. The flat
fee grew an oracle-confidence term and an inventory skew, both from public inputs, so the circuit is
unchanged. 14 Rust unit tests pass, including a golden test of the hand-written layout against bytes
from a live devnet account. The localnet suite passes 10 of 10 with the fixture loaded at genesis.
Details and the measured devnet oracle landscape: [`solana/pool/README.md`](../solana/pool/README.md).

**M3 — The round trip, both directions.** `USDC → SOL` and `SOL → USDC` from two users in one epoch,
with the net settling once. Assert from outside that only the net is observable on chain.
*Deliverable: the thing you asked for.*

**M4 — Agent and UI.** `ConfidentialSwapExecutor` + mock, guardrails unchanged (they reject, never
clamp), Copilot first so the user signs. Swap page with an honest privacy label.

**M5 (optional) — Close the custody-boundary leak.** Confidential mint, or batched/delayed deposits.

## Decisions (answered 2026-12-23)

- **Seeding:** the user's own wallet is `lp_authority` on devnet. On mainnet it's a multisig. A public SHLP share token comes only after counsel.
- **Pricing:** Pyth plus a fee in bps (JLP-style), not an AMM curve. **Re-examined 2026-12-23 at the
  user's request and upheld**, on a sharper argument than the original: a curve prices each order off
  the reserves as they stand when it fills, so a fill becomes a *measurement* of the hidden flow ahead
  of it — two probe orders bracketing an epoch would read off the batch's aggregate size, which is
  precisely what batching exists to hide. It would also let the keeper price orders by choosing the
  queue order, and would need division by an encrypted reserve inside MPC. **What the curve did give
  for free — a rebalancing incentive — is now supplied by an inventory-skew term** computed from the
  pool's public reserves, which leaks nothing an observer cannot already compute.
- **The oracle itself (settled 2026-12-23, measured not assumed):** Pyth's **pull** path, read
  keylessly. Pyth's on-chain read was never the paid product — an API key is needed only to *post* an
  update. The pool pins the **feed id**, not an account address, so `refresh_price` is permissionless
  and no keeper is in the trust path. **Switchboard shut down 2026-09-25; Chainlink's devnet SOL/USD
  has been frozen since 2022-10-27 while still decoding cleanly; RedStone is mainnet-only; Pyth's
  sponsored push PDAs were deprecated 2026-11-15.** Do not re-research this: the table is in
  [`solana/pool/README.md`](../solana/pool/README.md).
- **Epochs:** a fixed 1-minute timer with no minimum order count. A lone order shows in the net. `min_orders` is a pool parameter (default 0).
- **Confidential mint:** stays M5.
- **Who shields:** both wallets and vaults, into the same per-owner ledger. `shade_vault` gets an owner-signed `shield` instruction in M4.

**M1 is done on localnet** (2026-12-23): [`solana/pool`](../solana/pool/README.md), 9/9 tests.

## Decisions needed from you before M1 (original questions)

1. **Who seeds the pool?** For a devnet test the simplest is your own wallet depositing both sides;
   a real LP/SHLP mint is phase 6. Seeding needs devnet USDC (faucet) and SOL — **I will state the
   cost and ask before spending.**
2. **Epoch length.** Short epochs mean fast fills and weak anonymity sets; long epochs the reverse.
   With one test user an epoch reveals everything, so M3 needs at least two users to be meaningful.
3. **Is a confidential mint in scope now, or M5?** My recommendation is M5.

## Known risks, carried from the plan

- Arcium is alpha with a curated node set; 0.20.0-rc is a release candidate — re-pin at GA.
- **Batching is the whole privacy property.** Per-swap custody movement would leak every trade.
- A stalled cluster can land old callbacks after exit mode — every callback must check it.
- Pyth staleness; keeper liveness must be permissionless.
- Public devnet RPC rate-limits program uploads (HTTP 429); use the dedicated RPC and keep its key out
  of the repo and logs.

## Prompt to start the next session

> Read `docs/handoff-confidential-swap-pool.md`, then `docs/arcium-spike.md`,
> `docs/solana-arcium-handoff.md`, `CLAUDE.md` and `ROADMAP.md`. We're building a confidential
> SOL/USDC swap against our own dark pool, tested on devnet. The Arcium ledger spike already passes on
> devnet, so start from its gap list: real SPL custody, Pyth pricing, and a settle_epoch that moves
> tokens. Start in plan mode and settle the three decisions at the end of that handoff with me first.
> Ask before spending any devnet SOL. Two things are already settled, so do not relitigate them: a
> confidential mint is optional M5, not the mechanism, and C-SPL is not needed to trade any SPL token.
