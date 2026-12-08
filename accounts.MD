# Trading accounts: how the agent gets an account to trade from

_Status: designed 2026-12-06, built but not yet validated on chain. See `ROADMAP.md`._

## The problem

The agent must trade from an account the user funds, and the user must always be able to take the
money back. Two obvious options fail:

- **The user's own account.** The agent would need keys to the user's main account. Rejected.
- **A named sub-account (`shade.<you>.testnet`).** Creating one needs the parent to sign
  `CreateAccount` + `AddKey`(FullAccess). Meteor Wallet refuses to sign that for any website, and
  the block covers the whole transaction. This was built and tested, then found unreachable from a
  browser.
- **A pooled platform deposit account.** Rejected: pooled stored value held for users is the worst
  legal posture (money-transmission risk, operator control over user assets). Per-user, never pooled.

## The design: an enclave-derived implicit account

The enclave derives a trading keypair. The trading account is the **implicit account** whose
64-hex id is that public key.

- A plain `Transfer` to a 64-hex id creates the account, and that key is automatically its first
  full-access key. No `CreateAccount`, no `AddKey` from the wallet.
- The wallet only signs a `Transfer`, `storage_deposit` calls and a NEP-413 text message.
- The **agent** adds the user's recovery key itself, signing as the implicit account. The protocol
  only requires that `AddKey` is signed by the account it adds to. The key being added signs
  nothing and doesn't consent.

So the one action wallets forbid is moved onto the agent's own key. The limitation is wallet policy,
not the NEAR protocol.

### Who signs what

| Step | Signer | Why allowed |
|---|---|---|
| Create / fund account | user's wallet: `Transfer` to the 64-hex id | implicit accounts are created by a single `Transfer` |
| Register token storage | user's wallet: one `storage_deposit` tx per token | NEP-145; a tx has one receiver, so one tx per contract |
| Authorize the recovery key | user's wallet: NEP-413 `signMessage` | proves the user controls that key; no on-chain effect |
| Add the recovery key | the agent, as the implicit account | `AddKey` needs only signer == receiver |
| Trades | the agent, after guardrails and user approval | guardrails run in code before signing |

## Architecture

```
┌─────────────────────────┐   ┌──────────────────────────┐   ┌──────────────────────────────┐
│  BROWSER + WALLET       │   │  APP SERVER (untrusted)  │   │  ENCLAVE AGENT (TEE)         │
│ • holds user's keys     │   │ • sealed blobs, account  │   │ • derives trading key        │
│ • seals strategy to     │   │   ids, timestamps,       │   │   (never leaves the box)     │
│   enclave public key    │   │   statuses only          │   │ • signs trades + AddKey      │
│ • verifies attestation  │   │ • relays messages        │   │ • enforces guardrails        │
│ • signs Transfer,       │   │ • can't read strategies  │   │ • reads NEAR RPC             │
│   storage_deposit,      │   │ • can't pick keys        │   │                              │
│   NEP-413               │   │                          │   │                              │
└───────────┬─────────────┘   └────────────┬─────────────┘   └───────────────┬──────────────┘
            └──────────────┬───────────────┴─────────────────┬───────────────┘
                           ▼                                 ▼
                  ┌─────────────────────────────────────────────────┐
                  │  NEAR: user account │ implicit account │ DEX/FT │
                  └─────────────────────────────────────────────────┘
```

## Flow

```
 BROWSER / WALLET             SERVER               ENCLAVE AGENT               NEAR
 ────────────────             ──────               ─────────────               ────
 1. Fetch attestation ──────▶ relay ─────────────▶ report + trading pubkey K
    require verdict.ok                              signed statement (v2)
    implicit id = hex(K)

 2. Wallet signs NEP-413:
    "authorize account <id>
     + recovery key R"
    seal with strategy ─────▶ stores sealed blob

 3. Wallet sends:
    Transfer 0.05 NEAR ──────────────────────────────────────────────────────▶ account exists,
    storage_deposit x tokens ────────────────────────────────────────────────▶ sole key = K

 4.                          next tick (~1 min):
                             agent opens blob, verifies NEP-413 signature,
                             confirms R is FULL-ACCESS on the user's account
                             (>=2 RPC endpoints, finality final, fail closed)
                             signs AddKey(R) as the implicit account ──────────▶ keys: K + R
                             (broadcast only if EXECUTION_ENABLED)

 5. UI sees R on the account, unlocks the Fund step.
    User sends the real funds ───────────────────────────────────────────────▶ balance

 6.                          agent proposes trade → guardrails → user approves
                             → swap signed by K ───────────────────────────────▶ swap executes

 7. Recovery, any time: user signs with R (near-cli-rs) ───────────────────────▶ withdraw, no agent
```

## Decisions and why

1. **Implicit account, not named sub-account.** Wallets refuse `AddKey`/`CreateAccount` for websites
   (Meteor: "only allows this for approved account recovery services"). Implicit accounts need
   neither.
2. **Per-user, funded by the user, never pooled.** Bounds rogue-agent loss to what the user put in
   and avoids pooled-custody legal exposure (a posture for counsel to review, not legal advice).
3. **The user keeps a key on the account.** The enclave root key comes from the enclave
   measurement, so a code update changes the key and would strand funds. The user's key is the
   escape hatch, and the legal-control argument also depends on it.
4. **Full access (not function-call keys) for the agent's key.** Testnet function-call keys cannot
   attach the 1 yocto deposit that `ft_transfer_call` needs, so swaps would fail.
5. **Add exactly one recovery key, proven by a wallet signature.** The first draft added all of the
   owner's full-access keys (cap 10). That hands control to stale, shared or backup keys, and the cap
   could silently drop the user's real key. Now the user signs a NEP-413 message naming the key; the
   agent checks it is full-access on the owner and adds only it.
6. **The server never chooses a key, and the RPC is not blindly trusted.** The owner account id in a
   work row is server-supplied, so activation requires the user's signature. The key check uses two
   or more RPC endpoints and fails closed. State proofs are a future improvement.
7. **Browser gates on attestation.** The trading key is accepted only if the attestation verdict
   passes, and the statement account is compared with the wallet account. Otherwise a forged report
   would give the user an attacker-held address to fund.
8. **Small first deposit, funding unlocked later.** 0.05 NEAR covers storage and the AddKey gas.
   Until the user's key is on chain the enclave is the only key holder, so real funding waits.
   `balances()` reports 0 until a non-agent full-access key exists.
9. **Executor refuses to trade without a non-agent full-access key.** This is a footgun guard
   (enclave upgrades, bugs), not a security control: the agent key can still delete the user's key.
   Trust in the enclave rests on attestation.
10. **Per-account signing mutex and tracked nonce.** Executor and activator share one key; reads at
    `finality: final` lag broadcasts, so a local nonce prevents reuse.
11. **Broadcast with `send_tx` (`EXECUTED_OPTIMISTIC`).** On timeout poll `tx`, don't resend; treat
    `AddKeyAlreadyExists` as success.
12. **Activation sits behind `EXECUTION_ENABLED`.** With it off, the AddKey is built and signed but
    not sent. A mock activator exists for the mock market.
13. **Guardrails are unaffected.** `AddKey` is not a trade, so `guardrails.ts` doesn't cover it; it
    stays out of the trade path. Over-limit trades are still rejected, never clamped.
14. **Logs carry counts only.** Activation outcomes are counted per tick. Errors surface as fixed
    codes, never raw RPC error data (it can embed account and key ids).

## Protocol facts relied on

- Implicit account: created by a single `Transfer`; the key decoded from the hex id becomes a
  full-access key (nomicon.io/DataStructures/Account).
- `AddKey` requires predecessor == receiver and nothing else (nomicon.io/RuntimeSpec/Actions).
- Borsh: Action `AddKey` = 5; PublicKey KeyType 0 + 32 bytes; `AccessKey{nonce: u64, permission}`;
  `FullAccess` = 1. The nonce inside the action is ignored.
- Transaction nonce = live access-key nonce + 1 (a new implicit key starts near block_height * 1e6).
- Storage: 1e19 yocto per byte.

## Risks and open items

- **Activation window.** Between funding and the AddKey landing, only the enclave key exists.
  Mitigated by the 0.05 NEAR cap in the UI and `balances() == 0`, but anyone can send to a public
  address earlier; the UI warns against it.
- **Trusting the enclave.** A malicious or compromised enclave could delete the user's key.
- **Unauthenticated strategies.** The server can still seal a strategy for any account id. Binding a
  strategy to its owner with a NEP-413 signature is tracked in `ROADMAP.md`.
- **Exportable recovery key.** If the user's only full-access key is wallet-internal (HOT/MPC), it
  is not usable outside that wallet. The UI warns.
- **Browser-wallet recovery is untested.** Use near-cli-rs (`account import-account`, then send out).
  A wallet importing by seed phrase derives its own implicit account and won't find one that only
  carries your key.
- **Unconfirmed.** Meteor signing a plain `Transfer` to an implicit id and `storage_deposit` with a
  deposit on testnet; testnet vs mainnet differences; exact `UNKNOWN_ACCOUNT` error shape;
  per-key storage cost.
- **Mainnet.** `add_public_key` on `intents.near` grants full control of the intents balance, so
  mainnet remains unbounded until addressed (see `ROADMAP.md`).
