# M5 exploration: a wallet receipt for the private position

_Written 2026-12-25. Exploration only: nothing here is built. Read with
[handoff-confidential-swap-pool.md](handoff-confidential-swap-pool.md) (M1–M5) and
[`solana/pool/README.md`](../solana/pool/README.md) (the v2 design)._

## The question

A shade_pool position has two parts, both in the user's encrypted ledger:

- **custody**: shielded SOL and USDC, 1:1, which the user and their agent trade;
- **reserve shares**: a slice of the pool's liquidity, which earns the fee and can't be traded.

Today neither shows up in a wallet. Phantom lists the user's public tokens and nothing else, so a
user who shielded everything sees an almost empty wallet. Should the position appear in the wallet,
and as what?

## What was decided before this note (2026-12-25)

- **No cSOL or cUSDC.** A token per shielded asset would put the balance back on chain, unless it
  were itself confidential. And a confidential mint doesn't help trading: no DEX accepts confidential
  balances, which is why Token-2022 confidential transfers were rejected on 2026-12-23.
- **Positions live in the encrypted ledger.** Single-sided NAV shares (JLP-style) went into v2 on
  devnet. Mainnet waits for legal review.
- **Look at a receipt like Jupiter's.** When you open a Jupiter Lend borrow position, it mints a
  Position NFT to your wallet. The NFT stands for the position, it is the position id the SDK uses,
  and transferring it moves the whole position to another wallet
  ([Jupiter Lend docs, "Borrow" and "Create position"](https://developers.jup.ag/docs/lend/borrow)).

## Recommendation

**One non-transferable receipt per ledger, carrying no amounts.** It tells the wallet, and anyone
looking, only that this wallet has a private position in the SOL/USDC pool. That is already public:
the ledger account exists at a PDA of the owner. The amounts stay in the ledger and open only in the
app, with the owner's key. The receipt adds a visible, clickable entry in the wallet ("ShadeGPT
private position · SOL/USDC") that links to `/pool/sol-usdc`. It adds no new information.

Make it **non-transferable**. A transferable receipt would have to move the position, which means:

1. ledger ownership follows the token (the program reads the current holder, not `ledger.owner`);
2. the openings are re-sealed to the new holder's x25519 key, which needs an MPC step and the new
   holder's key on chain before the transfer;
3. agent delegation is cleared on transfer, because the delegate's caps were set by the old owner.

All three are possible, but they are a v3 feature with its own review. A transferable position is
also closer to a security, which counsel would want to see. Keep the receipt soulbound until there is
a reason not to.

Mint it from the program when the ledger is funded for the first time (`init_ledger` +
first deposit), and burn it on `exit_withdraw` or a future `close_ledger`. The mint authority is a
program PDA, so nobody else can issue one.

## The options

| Option | Non-transferable | Wallet display | Cost | Notes |
| --- | --- | --- | --- | --- |
| **Token-2022 mint, `NonTransferable` + `MetadataPointer`/`TokenMetadata`, supply 1 per ledger** | Enforced by the token program: holders can't `Transfer` or `TransferChecked` ([Solana docs](https://solana.com/docs/tokens/extensions/non-transferrable-tokens)) | Phantom supports Token-2022 and treats a token with total supply 1 and no standard set as an NFT ([Phantom token display](https://docs.phantom.com/best-practices/tokens/token-display)). Phantom's list of supported extensions doesn't name `NonTransferable` ([Phantom Token22 docs](https://docs.phantom.com/developer-powertools/solana-token-extensions-token22)), so **test it on devnet** | One mint + one token account per user (~0.004 SOL of rent together; measure it) | Stays in the SPL family we already use. No new program dependency. |
| **Metaplex Core asset with `PermanentFreezeDelegate`** | The freeze can't be revoked and survives transfers; Metaplex recommends it for soulbound assets. It has to be added at creation, and the asset can still be burned ([Metaplex: soulbound assets](https://developers.metaplex.com/core/guides/create-soulbound-nft-asset), [plugin](https://developers.metaplex.com/core/plugins/permanent-freeze-delegate)) | Core assets are first-class NFTs in the major wallets | One account per asset, cheaper than a mint + token account | Adds a CPI dependency on `mpl-core`. A collection-level freeze delegate would let one authority thaw every receipt at once, which is the wrong default. Use the per-asset plugin. |
| **Plain SPL mint, frozen by the program** | Only while frozen: the program keeps a freeze authority it could use to thaw | Shows as a normal token | Same as Token-2022 | Weaker: "non-transferable" becomes a promise, not a rule. Not recommended. |
| **Compressed NFT (Bubblegum v2, `setNonTransferableV2`)** | Permanent, and irreversible ([Metaplex](https://www.metaplex.com/docs/smart-contracts/bubblegum-v2/freeze-cnfts)) | Needs a DAS-capable RPC to show up | Cheapest at scale | Too much infrastructure for one pool. Revisit only if receipts number in the hundreds of thousands. |

**Lean: Token-2022 `NonTransferable` with on-mint metadata.** Fall back to Metaplex Core if Phantom
hides or flags the Token-2022 receipt in the devnet test below.

## What the receipt must never carry

- **Amounts, share counts or a value.** Not even rounded ones: a public "≈ $1,000" would undo the
  encryption. The metadata is static (name, pool, image, a link).
- **Anything that changes per trade.** Rewriting metadata on every swap or provide would put a public
  timing signal on the wallet, on top of the already-public ledger transactions.

## Checks before building (to do on devnet, each spend stated first)

1. Mint one Token-2022 `NonTransferable` receipt with metadata, and look at it in Phantom, Solflare
   and Backpack: whether it's shown at all, whether it's flagged as spam (Phantom applies trust
   signals to decide what to surface: [token display](https://docs.phantom.com/best-practices/tokens/token-display)),
   and whether the "send" button is hidden or fails.
2. The same for a Metaplex Core asset with `PermanentFreezeDelegate`.
3. Measure the rent and the extra compute on the first deposit.

## Arcium C-SPL

Arcium announced C-SPL, a confidential token standard that encrypts balances and transfer amounts for
any Solana token, at Breakpoint 2025, with a Q1 2026 target
([Solana on X](https://x.com/solana/status/1999740465353228535),
[Solana Compass keynote summary](https://solanacompass.com/learn/breakpoint-25/keynote-arcium-yannik-schrade)).
Reports since disagree about whether it is generally available or limited to early-access teams
([spendnode.io, Feb 2026](https://www.spendnode.io/blog/arcium-umbra-solana-privacy-mainnet-feb-2026/)).
I couldn't confirm a general-availability date from Arcium's own material as of 2026-12-25.
**Check Arcium's docs directly before relying on it.**

Even when it's live, C-SPL answers a different question: it hides **public token balances**. That
would close the custody-boundary leak (shield and unshield amounts), the original M5. It wouldn't
replace the ledger, because swaps fill against our pool's oracle pricing either way. And it wouldn't
replace the receipt, which is about visibility, not amounts.

## The custody-boundary leak (unchanged)

Shield and unshield amounts are public. Ways to narrow that, none of them built:

- **Batched boundary:** shields and unshields queue and move as one net per epoch, like swaps. This
  needs the pool to hold pending deposits, and turns "instant" shielding into "next epoch".
- **Fixed denominations:** shield only in standard sizes (1, 10, 100 USDC), so amounts blend.
- **Delay:** unshield a random number of epochs later. This weakens the timing link, not the amount.
- **C-SPL custody** once it's live and audited: see above.

## Open questions

- Does each ledger get its own mint (simplest), or one collection with an asset per ledger (cleaner in
  wallets)? This depends on the Phantom test.
- Image and metadata hosting: on-chain metadata only, or an Arweave image? Static either way.
- Should the agent's delegate status show on the receipt? **No**: it changes over time (see "What
  the receipt must never carry").
