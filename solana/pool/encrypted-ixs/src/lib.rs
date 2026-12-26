// shade_pool circuits (v2): an encrypted per-user ledger that swaps against our own pool at an
// oracle price, and lets users move shielded funds into the pool's reserve for shares of it, batched
// so only each epoch's net flow is revealed. Promoted from spikes/arcium_ledger (docs/arcium-spike.md);
// the plan is docs/handoff-confidential-swap-pool.md.
//
// State, all ciphertext on chain:
//   - per user: Enc<Mxe, Balances> = custody (quote, base: tradable) and reserve shares (earning
//     the fee, not tradable); two Enc<Shared, Opening> copies, one for the owner's x25519 key and one
//     for the agent's (the owner's again when no delegate is set); and a revealed commitment
//     c = SHA3-256(quote ‖ base ‖ shares ‖ salt), the escape-hatch anchor.
//   - per pool: Enc<Mxe, Flow>, the epoch's running totals. Only settle_epoch_v2 reveals it, and only
//     as one net amount per asset plus the net change in shares.
//
// Swaps and liquidity moves feed the same token totals, so a liquidity move hides inside the swap
// flow: settle moves one net per asset between custody and reserve either way.
//
// Balances are named for the pair, not the asset (quote = USDC, base = SOL for the first pool), so
// another pair is another pool, not another circuit.
//
// Every circuit name carries `_v2`: deployed programs pin each circuit by name and hash, and the v1
// computation definitions still exist on devnet under the old names. A change here means a new
// circuit release (see solana/pool/README.md).
use arcis::*;

#[encrypted]
mod circuits {
    use arcis::*;

    pub struct Balances {
        /// Custody: tradable, 1:1 with tokens the pool holds for the owner.
        pub quote: u64,
        pub base: u64,
        /// Shares of the pool's reserve: earn the fee, carry the reserve's risk, never tradable.
        pub shares: u64,
    }

    /// What the owner (and the agent) get back: enough to read the balance, and for the owner to
    /// open the commitment without the cluster.
    pub struct Opening {
        pub quote: u64,
        pub base: u64,
        pub shares: u64,
        pub salt: u128,
        /// false when the last request was refused; balances are then unchanged.
        pub ok: bool,
    }

    pub struct Order {
        /// true: spend quote for base. false: spend base for quote.
        pub buy_base: bool,
        /// In the spent asset's base units. Zero is a valid no-op order (keeper dummies).
        pub amount: u64,
    }

    pub struct LpOrder {
        /// true: custody → reserve (mint shares). false: reserve → custody (burn shares).
        pub add: bool,
        /// The asset paid in (add) or taken out (remove).
        pub is_base: bool,
        /// Add: base units of the asset paid in. Remove: shares to burn. Zero is a valid no-op.
        pub amount: u64,
    }

    pub struct Flow {
        /// Into the pool from users' custody: swaps' spent side and liquidity added.
        pub quote_in: u64,
        /// Out of the pool to users' custody: swaps' fills and liquidity removed.
        pub quote_out: u64,
        pub base_in: u64,
        pub base_out: u64,
        pub shares_minted: u64,
        pub shares_burned: u64,
    }

    /// The commitment the program checks in exit mode, recomputed there over the same 40 bytes.
    fn commit(b: &Balances, salt: u128) -> [u8; 32] {
        let mut msg = [0u8; 40];
        let q = b.quote.to_le_bytes();
        let s = b.base.to_le_bytes();
        let h = b.shares.to_le_bytes();
        let t = salt.to_le_bytes();
        for i in 0..8 {
            msg[i] = q[i];
            msg[8 + i] = s[i];
            msg[16 + i] = h[i];
        }
        for i in 0..16 {
            msg[24 + i] = t[i];
        }
        SHA3_256::new().digest(&msg)
    }

    fn opening(b: &Balances, salt: u128, ok: bool) -> Opening {
        Opening { quote: b.quote, base: b.base, shares: b.shares, salt, ok }
    }

    /// Credit a public deposit (shield). `fresh` ignores the stored ciphertext (an account's first deposit).
    #[instruction]
    pub fn deposit_v2(
        stored: Enc<Mxe, Balances>,
        owner_key: ArcisX25519Pubkey,
        agent_key: ArcisX25519Pubkey,
        fresh: bool,
        is_base: bool,
        amount: u64,
    ) -> (Enc<Mxe, Balances>, Enc<Shared, Opening>, Enc<Shared, Opening>, [u8; 32]) {
        let old = stored.to_arcis();
        let mut b = Balances { quote: 0, base: 0, shares: 0 };
        if !fresh {
            b.quote = old.quote;
            b.base = old.base;
            b.shares = old.shares;
        }
        // No overflow refusal here, on purpose: the tokens are already in custody when this runs, so
        // refusing would strand them unaccounted. Nor can it overflow: every ledger unit is backed by
        // a token in custody or the reserve, so a balance never exceeds the mint's supply (≤ u64::MAX).
        if is_base {
            b.base = b.base + amount;
        } else {
            b.quote = b.quote + amount;
        }
        let salt = ArcisRNG::gen_uniform::<u128>();
        let c = commit(&b, salt);
        let o = opening(&b, salt, true);
        let a = opening(&b, salt, true);
        (Mxe::get().from_arcis(b), Shared::new(owner_key).from_arcis(o), Shared::new(agent_key).from_arcis(a), c.reveal())
    }

    /// Swap custody against the pool. Nothing per swap is revealed except the new commitment; the
    /// pool learns the epoch's net flow only at settle_epoch_v2. Shares are never touched.
    ///
    /// `ask`/`bid`: quote base units per whole base token, with the fee and spread already applied
    /// by the program (a buy pays `ask`, a sell receives `bid`). `base_scale` = 10^base_decimals.
    /// `max_in_quote`/`max_in_base`: the delegate's per-trade caps (u64::MAX for the owner).
    /// `reserve_quote`/`reserve_base`: the pool's own inventory when the order was queued.
    ///
    /// Refused, with nothing changed and only the openings saying so, when the balance can't cover
    /// the order, the order is over the cap, the fill rounds to zero (a dust order), a balance or flow
    /// total would pass u64::MAX, or the epoch's net outflow of either asset would exceed the reserve
    /// (so settle can always pay). Refused, never filled at a reduced size.
    #[instruction]
    pub fn swap_v2(
        stored: Enc<Mxe, Balances>,
        order: Enc<Shared, Order>,
        owner_key: ArcisX25519Pubkey,
        agent_key: ArcisX25519Pubkey,
        flow_in: Enc<Mxe, Flow>,
        ask: u64,
        bid: u64,
        base_scale: u64,
        max_in_quote: u64,
        max_in_base: u64,
        reserve_quote: u64,
        reserve_base: u64,
    ) -> (Enc<Mxe, Balances>, Enc<Shared, Opening>, Enc<Shared, Opening>, Enc<Mxe, Flow>, [u8; 32]) {
        let mut b = stored.to_arcis();
        let o = order.to_arcis();
        let mut f = flow_in.to_arcis();
        // Arcis integer semantics (0.20.0-rc.4): `+` is field addition and never wraps, so a u64 sum
        // past u64::MAX silently stays a larger value typed u64, later truncated by to_le_bytes and
        // reveal; `as u64` truncates mod 2^64. So every result is computed in u128, checked against
        // u64::MAX inside `ok`, and narrowed only once it is known to fit.
        let max = u64::MAX as u128;
        let amount = o.amount as u128;
        // amount × price overflows u64. Both round down, in the pool's favour.
        let base_out = amount * (base_scale as u128) / (ask as u128);
        let quote_out = amount * (bid as u128) / (base_scale as u128);
        let out = if o.buy_base { base_out } else { quote_out };

        let covered = if o.buy_base { o.amount <= b.quote } else { o.amount <= b.base };
        let capped = if o.buy_base { o.amount <= max_in_quote } else { o.amount <= max_in_base };
        // A fill that rounds to zero would take the amount and credit nothing. Zero itself stays a
        // valid no-op order (keeper dummies).
        let filled = o.amount == 0 || out > 0;

        // This order's effect, in u128: the credited balance and the flow totals.
        let credited = if o.buy_base { (b.base as u128) + base_out } else { (b.quote as u128) + quote_out };
        let quote_in = if o.buy_base { (f.quote_in as u128) + amount } else { f.quote_in as u128 };
        let base_in = if o.buy_base { f.base_in as u128 } else { (f.base_in as u128) + amount };
        let base_paid = if o.buy_base { (f.base_out as u128) + base_out } else { f.base_out as u128 };
        let quote_paid = if o.buy_base { f.quote_out as u128 } else { (f.quote_out as u128) + quote_out };
        let fits = credited <= max && quote_in <= max && base_in <= max && base_paid <= max && quote_paid <= max;
        // The pool pays out of its reserve plus what this epoch's users paid in.
        let solvent = base_paid <= (reserve_base as u128) + base_in && quote_paid <= (reserve_quote as u128) + quote_in;

        let ok = covered && capped && filled && fits && solvent;
        if ok {
            if o.buy_base {
                b.quote = b.quote - o.amount;
                b.base = credited as u64;
            } else {
                b.base = b.base - o.amount;
                b.quote = credited as u64;
            }
            f.quote_in = quote_in as u64;
            f.quote_out = quote_paid as u64;
            f.base_in = base_in as u64;
            f.base_out = base_paid as u64;
        }
        let salt = ArcisRNG::gen_uniform::<u128>();
        let c = commit(&b, salt);
        let op = opening(&b, salt, ok);
        let ap = opening(&b, salt, ok);
        (
            stored.owner.from_arcis(b),
            Shared::new(owner_key).from_arcis(op),
            Shared::new(agent_key).from_arcis(ap),
            flow_in.owner.from_arcis(f),
            c.reveal(),
        )
    }

    /// Move custody into the pool's reserve for shares, or shares back into custody, at the reserve's
    /// value per share. Nothing per order is revealed except the new commitment: the direction, the
    /// asset and the size are hidden, and the tokens move only as part of the epoch's net.
    ///
    /// `reserve_value`: the reserve at the oracle mid, in quote base units (computed by the program
    /// from public balances). `total_shares`: every share outstanding at the last settle. Both are
    /// public and > 0 (the program checks), so every division here is by a public number.
    /// The base leg is valued at `bid` going in and `ask` coming out, as a swap would be, so the
    /// reserve is never a free way to swap at the mid.
    ///
    /// Refused, with nothing changed, when the balance can't cover the order, it's over the
    /// delegate's caps, the result rounds to zero, a total would pass u64::MAX, or the payout would
    /// exceed the reserve plus this epoch's inflow. Refused, never reduced.
    #[instruction]
    pub fn provide_v2(
        stored: Enc<Mxe, Balances>,
        order: Enc<Shared, LpOrder>,
        owner_key: ArcisX25519Pubkey,
        agent_key: ArcisX25519Pubkey,
        flow_in: Enc<Mxe, Flow>,
        ask: u64,
        bid: u64,
        base_scale: u64,
        reserve_value: u64,
        total_shares: u64,
        max_in_quote: u64,
        max_in_base: u64,
        reserve_quote: u64,
        reserve_base: u64,
    ) -> (Enc<Mxe, Balances>, Enc<Shared, Opening>, Enc<Shared, Opening>, Enc<Mxe, Flow>, [u8; 32]) {
        let mut b = stored.to_arcis();
        let o = order.to_arcis();
        let mut f = flow_in.to_arcis();
        let max = u64::MAX as u128;
        let amount = o.amount as u128;
        let rv = reserve_value as u128;
        let ts = total_shares as u128;

        // Add: value the asset paid in, then mint at the value per share. All round down.
        let add_value = if o.is_base { amount * (bid as u128) / (base_scale as u128) } else { amount };
        let minted = add_value * ts / rv;
        // Remove: the value of the shares burned, paid as the chosen asset. All round down.
        let remove_value = amount * rv / ts;
        let paid = if o.is_base { remove_value * (base_scale as u128) / (ask as u128) } else { remove_value };

        let covered = if o.add {
            if o.is_base { o.amount <= b.base } else { o.amount <= b.quote }
        } else {
            o.amount <= b.shares
        };
        // The delegate's caps bound the asset that moves: paid in when adding, paid out when removing.
        let moved = if o.add { amount } else { paid };
        let capped = if o.is_base { moved <= max_in_base as u128 } else { moved <= max_in_quote as u128 };
        let filled = o.amount == 0 || (if o.add { minted > 0 } else { paid > 0 });

        // Balances after the order, in u128.
        let new_shares = if o.add { (b.shares as u128) + minted } else { (b.shares as u128) - amount };
        let quote_after = if o.is_base {
            b.quote as u128
        } else if o.add {
            (b.quote as u128) - amount
        } else {
            (b.quote as u128) + paid
        };
        let base_after = if !o.is_base {
            b.base as u128
        } else if o.add {
            (b.base as u128) - amount
        } else {
            (b.base as u128) + paid
        };
        // Flow totals after the order. A covered order never underflows the subtractions above; an
        // uncovered one is refused and its values discarded.
        let quote_in = if o.add && !o.is_base { (f.quote_in as u128) + amount } else { f.quote_in as u128 };
        let base_in = if o.add && o.is_base { (f.base_in as u128) + amount } else { f.base_in as u128 };
        let quote_paid = if !o.add && !o.is_base { (f.quote_out as u128) + paid } else { f.quote_out as u128 };
        let base_paid = if !o.add && o.is_base { (f.base_out as u128) + paid } else { f.base_out as u128 };
        let minted_total = if o.add { (f.shares_minted as u128) + minted } else { f.shares_minted as u128 };
        let burned_total = if o.add { f.shares_burned as u128 } else { (f.shares_burned as u128) + amount };

        let fits = new_shares <= max
            && quote_after <= max
            && base_after <= max
            && quote_in <= max
            && base_in <= max
            && quote_paid <= max
            && base_paid <= max
            && minted_total <= max
            && burned_total <= max;
        let solvent = base_paid <= (reserve_base as u128) + base_in && quote_paid <= (reserve_quote as u128) + quote_in;

        let ok = covered && capped && filled && fits && solvent;
        if ok {
            b.quote = quote_after as u64;
            b.base = base_after as u64;
            b.shares = new_shares as u64;
            f.quote_in = quote_in as u64;
            f.quote_out = quote_paid as u64;
            f.base_in = base_in as u64;
            f.base_out = base_paid as u64;
            f.shares_minted = minted_total as u64;
            f.shares_burned = burned_total as u64;
        }
        let salt = ArcisRNG::gen_uniform::<u128>();
        let c = commit(&b, salt);
        let op = opening(&b, salt, ok);
        let ap = opening(&b, salt, ok);
        (
            stored.owner.from_arcis(b),
            Shared::new(owner_key).from_arcis(op),
            Shared::new(agent_key).from_arcis(ap),
            flow_in.owner.from_arcis(f),
            c.reveal(),
        )
    }

    /// Reveal only the epoch's net flow per asset and the net change in shares, and start a new
    /// epoch at zero. Returns (quote_net_in, quote_amount, base_net_in, base_amount, shares_net_minted,
    /// shares_amount): `*_net_in` true means users paid that asset into the pool on net. `fresh` (the
    /// pool's first call) ignores the stored bytes, so the accumulator's first zero is made inside MPC
    /// rather than by a client.
    #[instruction]
    pub fn settle_epoch_v2(flow_in: Enc<Mxe, Flow>, fresh: bool) -> (Enc<Mxe, Flow>, bool, u64, bool, u64, bool, u64) {
        let stored = flow_in.to_arcis();
        let mut f = Flow { quote_in: 0, quote_out: 0, base_in: 0, base_out: 0, shares_minted: 0, shares_burned: 0 };
        if !fresh {
            f.quote_in = stored.quote_in;
            f.quote_out = stored.quote_out;
            f.base_in = stored.base_in;
            f.base_out = stored.base_out;
            f.shares_minted = stored.shares_minted;
            f.shares_burned = stored.shares_burned;
        }
        let quote_net_in = f.quote_in >= f.quote_out;
        let quote_amt = if quote_net_in { f.quote_in - f.quote_out } else { f.quote_out - f.quote_in };
        let base_net_in = f.base_in >= f.base_out;
        let base_amt = if base_net_in { f.base_in - f.base_out } else { f.base_out - f.base_in };
        let shares_net_minted = f.shares_minted >= f.shares_burned;
        let shares_amt = if shares_net_minted { f.shares_minted - f.shares_burned } else { f.shares_burned - f.shares_minted };
        let zero = Flow { quote_in: 0, quote_out: 0, base_in: 0, base_out: 0, shares_minted: 0, shares_burned: 0 };
        (
            Mxe::get().from_arcis(zero),
            quote_net_in.reveal(),
            quote_amt.reveal(),
            base_net_in.reveal(),
            base_amt.reveal(),
            shares_net_minted.reveal(),
            shares_amt.reveal(),
        )
    }

    /// A public withdrawal (unshield) from custody: only whether it was allowed is revealed. Shares
    /// can't be withdrawn directly; they go back to custody first (provide_v2, remove).
    #[instruction]
    pub fn withdraw_v2(
        stored: Enc<Mxe, Balances>,
        owner_key: ArcisX25519Pubkey,
        agent_key: ArcisX25519Pubkey,
        is_base: bool,
        amount: u64,
    ) -> (Enc<Mxe, Balances>, Enc<Shared, Opening>, Enc<Shared, Opening>, [u8; 32], bool) {
        let mut b = stored.to_arcis();
        let ok = if is_base { amount <= b.base } else { amount <= b.quote };
        if ok {
            if is_base {
                b.base = b.base - amount;
            } else {
                b.quote = b.quote - amount;
            }
        }
        let salt = ArcisRNG::gen_uniform::<u128>();
        let c = commit(&b, salt);
        let o = opening(&b, salt, ok);
        let a = opening(&b, salt, ok);
        (stored.owner.from_arcis(b), Shared::new(owner_key).from_arcis(o), Shared::new(agent_key).from_arcis(a), c.reveal(), ok.reveal())
    }
}
