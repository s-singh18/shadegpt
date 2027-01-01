# Private transfers between users: options

_Written 2026-12-29. **Status: B is built on the hub, for test networks only** (decided by Sohil, 2026-12-31; on devnet since 2027-01-01). This reverses the 2026-12-23 rule that shielded balances aren't transferable, on localnet and devnet. **Mainnet waits for counsel:** the program refuses to send unless it is built with the `transfers` feature. How it works: [solana/pool README](../solana/pool/README.md#private-transfers-v6)._

Audience: Sohil, and any session that picks this up.

## The question

Can one user send shielded funds to another, without the chain showing who paid whom or how much? `shade_pool` already hides balances and orders: each user's balance is an encrypted ledger (`Enc<Mxe, Balances>`) per pool, and only an epoch's net flow is public. A transfer would move value between two ledgers inside MPC.

## What exists to build on

- **Per-pool ledgers** (`[b"ledger", pool, owner]`), each with a SHA3 commitment the owner can open in exit mode.
- **Deposit and withdraw are public** (the token transfer into and out of custody). Only what happens in between is hidden.
- **The epoch batch:** many ledgers change in one epoch, and only the net is revealed.

## Options

| | How | Hidden | Visible | Cost |
|---|---|---|---|---|
| **A. Linked transfer** | One circuit reads both ledgers and moves `amount` from sender to recipient | Amount | That these two ledgers interacted (both accounts are in the transaction) | One new circuit, about as heavy as `deposit_v2` |
| **B. Inbox and claim** | The sender's circuit debits their ledger and writes an encrypted note to a shared inbox account, sealed to the recipient's x25519 key. The recipient later claims it into their own ledger | Amount; the link, if many notes sit in the inbox and claims are batched or delayed | That *someone* sent and *someone* claimed | Two circuits plus an inbox account; notes need expiry or a refund path |
| **C. Through shared custody** | Ledgers move to per-mint custody shared by all pools, so a transfer is A or B on one ledger per user rather than per pool | As A or B | As A or B | The shared custody itself is built (the hub, 2026-12-30, localnet; `solana/pool/README.md`); a transfer circuit is not |

A on its own leaks the social graph, which is often the sensitive part. B is the minimum useful privacy, and C is what makes either one work across pools.

## Exit mode

Every option must keep the escape hatch. A recipient's balance has to be openable from their own commitment without the cluster. In B, an unclaimed note must be recoverable by the sender, or by the recipient from the note itself, once the cluster stalls.

## Legal

- **Tornado Cash** (OFAC 2022; the sanctions were lifted in 2025 after *Van Loon v. Treasury*): immutable mixing contracts were the target. The developers' criminal exposure has been about money transmission and laundering, not the code itself. A transfer feature is closer to that line than private trading is.
- **Privacy Pools** (association sets): users prove their funds are not from a published bad set, without revealing which deposit is theirs. This is a model for a compliant B.
- **Viewing keys:** a per-user key that lets a chosen party (an auditor, the user's accountant) read that user's history.

## What was built (2026-12-31)

B, with three choices the table leaves open:
- **No shared inbox.** Every note is its own account and is never changed. A claim names eight notes and shows a one-time tag, so sends and claims don't wait for each other.
- **No refund path.** Only the recipient can claim a note, and in exit mode they open it themselves. So a sender can only pay a wallet that already has a private account.
- **No association sets or viewing keys yet.** Both are still open questions for counsel.

## Recommendation (2026-12-29, before the decision)

Don't build until counsel has looked at B with association sets and viewing keys. If it goes ahead, build B on the hub (C's shared custody, built 2026-12-30 for multi-pool trading). Keep transfers out of the agent's tools until a guardrail exists for them.
