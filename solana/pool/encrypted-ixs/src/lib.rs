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

    // ---------------------------------------------------------------------------------------------
    // v3: perps (SOL-PERP margined in quote, isolated, one position per owner), against the reserve.
    //
    // The spec is packages/shared/src/perps.ts: every function here mirrors one there, with the same
    // rounding (what a trader pays rounds up, what a trader receives rounds down), and golden tests
    // hold the two together. The v2 circuits above are untouched: a position lives in its own
    // account (PerpLedger: Enc<Mxe, Position> plus its openings and commitment) and the aggregate in
    // the pool's PerpMarket (Enc<Mxe, OpenInterest>). Perp cash moves through the same Flow as swaps
    // (collateral and fees in, payouts and refunds out), so settle nets it with everything else.
    // ---------------------------------------------------------------------------------------------

    const BPS: u128 = 10_000;
    const LEVERAGE_SCALE: u128 = 100;
    const PROFIT_SCALE: u128 = 100;
    const BORROW_INDEX_SCALE: u128 = 1_000_000_000;

    pub struct Position {
        pub is_long: bool,
        /// Base units. 0 means no position.
        pub size: u64,
        /// Fill price at open (quote base units per whole base token).
        pub entry: u64,
        pub collateral: u64,
        /// The pool's public borrow index when the position opened.
        pub borrow_idx: u64,
    }

    /// The owner's view of the position, with what opens its commitment in exit mode.
    pub struct PositionOpening {
        pub is_long: bool,
        pub size: u64,
        pub entry: u64,
        pub collateral: u64,
        pub borrow_idx: u64,
        pub salt: u128,
        /// false when the last request was refused; the position is then unchanged.
        pub ok: bool,
    }

    /// The liquidation keeper's view (the attested enclave's key): the position and nothing else.
    pub struct KeeperView {
        pub is_long: bool,
        pub size: u64,
        pub entry: u64,
        pub collateral: u64,
        pub borrow_idx: u64,
    }

    pub struct PerpOrder {
        /// 0 = open, 1 = close (the whole position), 2 = add collateral.
        pub kind: u8,
        pub is_long: bool,
        /// Open: base units.
        pub size: u64,
        /// Open: collateral. Add: the amount added.
        pub collateral: u64,
    }

    /// Persistent aggregate; settle_epoch_v3 reveals a snapshot. Locked USDC is derived from the
    /// entry values (perps.ts `lockedTotal`) rather than stored.
    pub struct OpenInterest {
        pub long_size: u64,
        pub long_entry_value: u64,
        pub long_collateral: u64,
        pub short_size: u64,
        pub short_entry_value: u64,
        pub short_collateral: u64,
    }

    /// Public pool parameters a perp op needs (perps.ts `PerpParams`), passed as plaintext.
    pub struct PerpPublic {
        pub ask: u64,
        pub bid: u64,
        pub base_scale: u64,
        pub borrow_index: u64,
        pub reserve_quote: u64,
        pub max_leverage_x100: u64,
        pub fee_bps: u64,
        pub max_utilization_bps: u64,
        pub max_profit_x100: u64,
    }

    fn no_position() -> Position {
        Position { is_long: false, size: 0, entry: 0, collateral: 0, borrow_idx: 0 }
    }

    fn zero_oi() -> OpenInterest {
        OpenInterest { long_size: 0, long_entry_value: 0, long_collateral: 0, short_size: 0, short_entry_value: 0, short_collateral: 0 }
    }

    /// SHA3-256(is_long ‖ size ‖ entry ‖ collateral ‖ borrow_idx ‖ salt), 49 bytes: the exit-mode anchor.
    fn commit_position(p: &Position, salt: u128) -> [u8; 32] {
        let mut msg = [0u8; 49];
        msg[0] = if p.is_long { 1 } else { 0 };
        let a = p.size.to_le_bytes();
        let b = p.entry.to_le_bytes();
        let c = p.collateral.to_le_bytes();
        let d = p.borrow_idx.to_le_bytes();
        let t = salt.to_le_bytes();
        for i in 0..8 {
            msg[1 + i] = a[i];
            msg[9 + i] = b[i];
            msg[17 + i] = c[i];
            msg[25 + i] = d[i];
        }
        for i in 0..16 {
            msg[33 + i] = t[i];
        }
        SHA3_256::new().digest(&msg)
    }

    fn position_opening(p: &Position, salt: u128, ok: bool) -> PositionOpening {
        PositionOpening { is_long: p.is_long, size: p.size, entry: p.entry, collateral: p.collateral, borrow_idx: p.borrow_idx, salt, ok }
    }

    fn keeper_view(p: &Position) -> KeeperView {
        KeeperView { is_long: p.is_long, size: p.size, entry: p.entry, collateral: p.collateral, borrow_idx: p.borrow_idx }
    }

    fn ceil_div(a: u128, b: u128) -> u128 {
        (a + b - 1) / b
    }

    fn sub_floor(a: u128, b: u128) -> u128 {
        if a > b { a - b } else { 0 }
    }

    /// perps.ts `pnlAt`, split into a capped gain and a loss (Arcis has no signed integers here).
    fn gain_loss(p: &Position, price: u128, base_scale: u128, max_profit_x100: u128) -> (u128, u128) {
        let size = p.size as u128;
        let entry_val = size * (p.entry as u128) / base_scale;
        let exit_down = size * price / base_scale;
        let exit_up = ceil_div(size * price, base_scale);
        let gain = if p.is_long { sub_floor(exit_down, entry_val) } else { sub_floor(entry_val, exit_up) };
        let loss = if p.is_long { sub_floor(entry_val, exit_down) } else { sub_floor(exit_up, entry_val) };
        let cap = entry_val * max_profit_x100 / PROFIT_SCALE;
        let capped = if gain > cap { cap } else { gain };
        (capped, loss)
    }

    /// perps.ts `borrowFee`.
    fn borrow_owed(p: &Position, borrow_index: u128, base_scale: u128) -> u128 {
        let entry_val = (p.size as u128) * (p.entry as u128) / base_scale;
        let delta = sub_floor(borrow_index, p.borrow_idx as u128);
        ceil_div(entry_val * delta, BORROW_INDEX_SCALE)
    }

    /// perps.ts `removeFromOi`.
    fn remove_from_oi(oi: &OpenInterest, p: &Position, base_scale: u128) -> OpenInterest {
        let entry_val = (p.size as u128) * (p.entry as u128) / base_scale;
        let mut n = OpenInterest {
            long_size: oi.long_size,
            long_entry_value: oi.long_entry_value,
            long_collateral: oi.long_collateral,
            short_size: oi.short_size,
            short_entry_value: oi.short_entry_value,
            short_collateral: oi.short_collateral,
        };
        if p.is_long {
            n.long_size = sub_floor(oi.long_size as u128, p.size as u128) as u64;
            n.long_entry_value = sub_floor(oi.long_entry_value as u128, entry_val) as u64;
            n.long_collateral = sub_floor(oi.long_collateral as u128, p.collateral as u128) as u64;
        } else {
            n.short_size = sub_floor(oi.short_size as u128, p.size as u128) as u64;
            n.short_entry_value = sub_floor(oi.short_entry_value as u128, entry_val) as u64;
            n.short_collateral = sub_floor(oi.short_collateral as u128, p.collateral as u128) as u64;
        }
        n
    }

    /// Open, close or add collateral (perps.ts `openPosition`, `closePosition`, `addCollateral`).
    /// Nothing per order is revealed except the two new commitments. Refused, with nothing changed
    /// and only the openings saying so, when any check fails: never reduced.
    ///
    /// `fresh_pos`: the PerpLedger's first use (ignore its stored bytes). `fresh_oi`: the market's
    /// first perp op. `is_delegate`: refused in v1 (humans first).
    #[instruction]
    pub fn perp_v3(
        stored: Enc<Mxe, Balances>,
        stored_pos: Enc<Mxe, Position>,
        order: Enc<Shared, PerpOrder>,
        owner_key: ArcisX25519Pubkey,
        agent_key: ArcisX25519Pubkey,
        keeper_key: ArcisX25519Pubkey,
        flow_in: Enc<Mxe, Flow>,
        oi_in: Enc<Mxe, OpenInterest>,
        fresh_pos: bool,
        fresh_oi: bool,
        is_delegate: bool,
        pp: PerpPublic,
    ) -> (
        Enc<Mxe, Balances>,
        Enc<Shared, Opening>,
        Enc<Shared, Opening>,
        Enc<Mxe, Position>,
        Enc<Shared, PositionOpening>,
        Enc<Shared, KeeperView>,
        Enc<Mxe, Flow>,
        Enc<Mxe, OpenInterest>,
        [u8; 32],
        [u8; 32],
    ) {
        let mut b = stored.to_arcis();
        let o = order.to_arcis();
        let mut f = flow_in.to_arcis();
        let sp = stored_pos.to_arcis();
        let pos = if fresh_pos { no_position() } else { sp };
        let so = oi_in.to_arcis();
        let oi = if fresh_oi { zero_oi() } else { so };

        let max = u64::MAX as u128;
        let bs = pp.base_scale as u128;
        let idx = pp.borrow_index as u128;
        let is_open = o.kind == 0;
        let is_close = o.kind == 1;
        let is_add = o.kind == 2;
        let has_pos = pos.size > 0;

        // --- open ---
        let price = if o.is_long { pp.ask as u128 } else { pp.bid as u128 };
        let size = o.size as u128;
        let coll = o.collateral as u128;
        let value = size * price / bs;
        let open_fee = ceil_div(value * (pp.fee_bps as u128), BPS);
        let debit = coll + open_fee;
        let n_long_size = if o.is_long { (oi.long_size as u128) + size } else { oi.long_size as u128 };
        let n_long_val = if o.is_long { (oi.long_entry_value as u128) + value } else { oi.long_entry_value as u128 };
        let n_long_coll = if o.is_long { (oi.long_collateral as u128) + coll } else { oi.long_collateral as u128 };
        let n_short_size = if o.is_long { oi.short_size as u128 } else { (oi.short_size as u128) + size };
        let n_short_val = if o.is_long { oi.short_entry_value as u128 } else { (oi.short_entry_value as u128) + value };
        let n_short_coll = if o.is_long { oi.short_collateral as u128 } else { (oi.short_collateral as u128) + coll };
        let locked = (n_long_val + n_short_val) * (pp.max_profit_x100 as u128) / PROFIT_SCALE;
        let open_quote_in = (f.quote_in as u128) + debit;
        let open_ok = !is_delegate
            && !has_pos
            && size > 0
            && coll > 0
            && value > 0
            && value * LEVERAGE_SCALE <= coll * (pp.max_leverage_x100 as u128)
            && debit <= (b.quote as u128)
            && locked * BPS <= (pp.reserve_quote as u128) * (pp.max_utilization_bps as u128)
            && n_long_size <= max
            && n_long_val <= max
            && n_long_coll <= max
            && n_short_size <= max
            && n_short_val <= max
            && n_short_coll <= max
            && open_quote_in <= max;

        // --- close ---
        let close_price = if pos.is_long { pp.bid as u128 } else { pp.ask as u128 };
        let (gain, loss) = gain_loss(&pos, close_price, bs, pp.max_profit_x100 as u128);
        let close_fee = ceil_div(((pos.size as u128) * close_price / bs) * (pp.fee_bps as u128), BPS);
        let borrow = borrow_owed(&pos, idx, bs);
        let plus = (pos.collateral as u128) + gain;
        let minus = loss + close_fee + borrow;
        let payout = sub_floor(plus, minus);
        let close_quote_out = (f.quote_out as u128) + payout;
        let close_credit = (b.quote as u128) + payout;
        let close_ok = has_pos
            && close_quote_out <= max
            && close_credit <= max
            // The pool pays out of its reserve plus what this epoch's users paid in.
            && close_quote_out <= (pp.reserve_quote as u128) + (f.quote_in as u128);

        // --- add collateral ---
        let add_coll = (pos.collateral as u128) + coll;
        let add_side_coll = if pos.is_long { (oi.long_collateral as u128) + coll } else { (oi.short_collateral as u128) + coll };
        let add_quote_in = (f.quote_in as u128) + coll;
        let add_ok = has_pos && !is_delegate && coll > 0 && coll <= (b.quote as u128) && add_coll <= max && add_side_coll <= max && add_quote_in <= max;

        let ok = (is_open && open_ok) || (is_close && close_ok) || (is_add && add_ok);

        let mut np = Position { is_long: pos.is_long, size: pos.size, entry: pos.entry, collateral: pos.collateral, borrow_idx: pos.borrow_idx };
        let mut noi = OpenInterest {
            long_size: oi.long_size,
            long_entry_value: oi.long_entry_value,
            long_collateral: oi.long_collateral,
            short_size: oi.short_size,
            short_entry_value: oi.short_entry_value,
            short_collateral: oi.short_collateral,
        };
        let removed = remove_from_oi(&oi, &pos, bs);
        if is_open && open_ok {
            b.quote = b.quote - (debit as u64);
            f.quote_in = open_quote_in as u64;
            np = Position { is_long: o.is_long, size: o.size, entry: price as u64, collateral: o.collateral, borrow_idx: pp.borrow_index };
            noi.long_size = n_long_size as u64;
            noi.long_entry_value = n_long_val as u64;
            noi.long_collateral = n_long_coll as u64;
            noi.short_size = n_short_size as u64;
            noi.short_entry_value = n_short_val as u64;
            noi.short_collateral = n_short_coll as u64;
        }
        if is_close && close_ok {
            b.quote = close_credit as u64;
            f.quote_out = close_quote_out as u64;
            np = no_position();
            noi = removed;
        }
        if is_add && add_ok {
            b.quote = b.quote - o.collateral;
            f.quote_in = add_quote_in as u64;
            np.collateral = add_coll as u64;
            if pos.is_long {
                noi.long_collateral = add_side_coll as u64;
            } else {
                noi.short_collateral = add_side_coll as u64;
            }
        }

        let salt = ArcisRNG::gen_uniform::<u128>();
        let psalt = ArcisRNG::gen_uniform::<u128>();
        let c = commit(&b, salt);
        let pc = commit_position(&np, psalt);
        let op = opening(&b, salt, ok);
        let ap = opening(&b, salt, ok);
        let po = position_opening(&np, psalt, ok);
        let kv = keeper_view(&np);
        (
            stored.owner.from_arcis(b),
            Shared::new(owner_key).from_arcis(op),
            Shared::new(agent_key).from_arcis(ap),
            Mxe::get().from_arcis(np),
            Shared::new(owner_key).from_arcis(po),
            Shared::new(keeper_key).from_arcis(kv),
            flow_in.owner.from_arcis(f),
            Mxe::get().from_arcis(noi),
            c.reveal(),
            pc.reveal(),
        )
    }

    /// perps.ts `liquidate` at the oracle mid. Permissionless: the keeper calls it when its cached
    /// view says a position is underwater, and anyone may call it as a backstop. Only `liquidated`
    /// and the commitments are revealed; the program writes the outputs only when it is true, so a
    /// healthy position is left exactly as it was. The remaining equity, less the liquidation fee,
    /// goes back to the owner's custody; the rest stays in the reserve.
    #[instruction]
    pub fn liquidate_v3(
        stored: Enc<Mxe, Balances>,
        stored_pos: Enc<Mxe, Position>,
        owner_key: ArcisX25519Pubkey,
        agent_key: ArcisX25519Pubkey,
        keeper_key: ArcisX25519Pubkey,
        flow_in: Enc<Mxe, Flow>,
        oi_in: Enc<Mxe, OpenInterest>,
        mid: u64,
        base_scale: u64,
        borrow_index: u64,
        maint_margin_bps: u64,
        liq_fee_bps: u64,
        max_profit_x100: u64,
    ) -> (
        Enc<Mxe, Balances>,
        Enc<Shared, Opening>,
        Enc<Shared, Opening>,
        Enc<Mxe, Position>,
        Enc<Shared, PositionOpening>,
        Enc<Shared, KeeperView>,
        Enc<Mxe, Flow>,
        Enc<Mxe, OpenInterest>,
        [u8; 32],
        [u8; 32],
        bool,
    ) {
        let mut b = stored.to_arcis();
        let pos = stored_pos.to_arcis();
        let mut f = flow_in.to_arcis();
        let oi = oi_in.to_arcis();
        let max = u64::MAX as u128;
        let bs = base_scale as u128;
        let m = mid as u128;

        let (gain, loss) = gain_loss(&pos, m, bs, max_profit_x100 as u128);
        let borrow = borrow_owed(&pos, borrow_index as u128, bs);
        let plus = (pos.collateral as u128) + gain;
        let minus = loss + borrow;
        let mark_value = (pos.size as u128) * m / bs;
        // equity < maint × mark value, with equity = plus − minus possibly negative:
        // plus × BPS < (minus × BPS) + mark × maint
        let under = plus * BPS < minus * BPS + mark_value * (maint_margin_bps as u128);
        let equity = sub_floor(plus, minus);
        let refund = sub_floor(equity, ceil_div(mark_value * (liq_fee_bps as u128), BPS));
        let quote_out = (f.quote_out as u128) + refund;
        let credit = (b.quote as u128) + refund;
        let liquidated = pos.size > 0 && under && quote_out <= max && credit <= max;

        let mut np = Position { is_long: pos.is_long, size: pos.size, entry: pos.entry, collateral: pos.collateral, borrow_idx: pos.borrow_idx };
        let mut noi = OpenInterest {
            long_size: oi.long_size,
            long_entry_value: oi.long_entry_value,
            long_collateral: oi.long_collateral,
            short_size: oi.short_size,
            short_entry_value: oi.short_entry_value,
            short_collateral: oi.short_collateral,
        };
        let removed = remove_from_oi(&oi, &pos, bs);
        if liquidated {
            b.quote = credit as u64;
            f.quote_out = quote_out as u64;
            np = no_position();
            noi = removed;
        }
        let salt = ArcisRNG::gen_uniform::<u128>();
        let psalt = ArcisRNG::gen_uniform::<u128>();
        let c = commit(&b, salt);
        let pc = commit_position(&np, psalt);
        let op = opening(&b, salt, true);
        let ap = opening(&b, salt, true);
        let po = position_opening(&np, psalt, true);
        let kv = keeper_view(&np);
        (
            stored.owner.from_arcis(b),
            Shared::new(owner_key).from_arcis(op),
            Shared::new(agent_key).from_arcis(ap),
            stored_pos.owner.from_arcis(np),
            Shared::new(owner_key).from_arcis(po),
            Shared::new(keeper_key).from_arcis(kv),
            flow_in.owner.from_arcis(f),
            oi_in.owner.from_arcis(noi),
            c.reveal(),
            pc.reveal(),
            liquidated.reveal(),
        )
    }

    /// settle_epoch_v2 plus a snapshot of the open interest, which the program needs for the LP's
    /// NAV (perps.ts `traderLiability`) and for utilization. The OI isn't re-encrypted or written:
    /// only revealed (as one nested tuple: a circuit returns at most 12 values). `fresh_oi`: no perp op
    /// has run yet, so the snapshot is zero.
    #[instruction]
    pub fn settle_epoch_v3(
        flow_in: Enc<Mxe, Flow>,
        fresh: bool,
        oi_in: Enc<Mxe, OpenInterest>,
        fresh_oi: bool,
    ) -> (Enc<Mxe, Flow>, bool, u64, bool, u64, bool, u64, (u64, u64, u64, u64, u64, u64)) {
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
        let so = oi_in.to_arcis();
        let oi = if fresh_oi { zero_oi() } else { so };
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
            (
                oi.long_size.reveal(),
                oi.long_entry_value.reveal(),
                oi.long_collateral.reveal(),
                oi.short_size.reveal(),
                oi.short_entry_value.reveal(),
                oi.short_collateral.reveal(),
            ),
        )
    }

    // ---------------------------------------------------------------------------------------------
    // v4: constant-product (x·y=k) curve pools. The spec is packages/shared/src/amm.ts, with the same
    // rounding, and its golden tests pin the numbers these must return. A curve pool uses the v2
    // ledger, Flow, deposit, withdraw and settle unchanged; only swaps and liquidity moves differ.
    //
    // Fills are priced against the reserves as they stood at the epoch's start (public), with the
    // epoch's earlier inflow on the same side (Flow.quote_in / base_in, hidden) as the curve's
    // progress. Every division is by a public number: the hidden direction only selects between two
    // results that were each computed with public divisors.
    // ---------------------------------------------------------------------------------------------

    pub struct AmmOrder {
        /// true: spend quote for base. false: spend base for quote.
        pub buy_base: bool,
        /// In the spent asset's base units, before the fee. Zero is a valid no-op order.
        pub amount: u64,
        /// Refused unless at least this much is received (slippage protection).
        pub min_out: u64,
    }

    pub struct AmmLpOrder {
        /// true: custody → reserve (mint shares). false: shares → custody (both assets).
        pub add: bool,
        /// Add: the most quote and base offered; only what the mint needs is taken.
        pub quote: u64,
        pub base: u64,
        /// Remove: shares to burn.
        pub shares: u64,
    }

    /// amm.ts `quoteSwap`'s curve term for one direction: what `a` (after the fee) receives when the
    /// epoch already paid `prev` into a reserve of `r_in`, from a reserve of `r_out`. Rounded down
    /// (the subtracted term rounds up). The cap check is separate.
    fn amm_out(a: u128, prev: u128, r_in: u128, r_out: u128) -> u128 {
        let first = r_out * a / r_in;
        let t = ceil_div(a * (2 * prev + a), r_in);
        let second = ceil_div(r_out * t, r_in);
        sub_floor(first, second)
    }

    /// Swap custody against a curve pool. As swap_v2: nothing per swap is revealed except the new
    /// commitment, and a refusal changes nothing and shows only in the openings.
    ///
    /// `price_quote`/`price_base`: the reserves the price is read from (equal to the real ones for a
    /// full-range pool; virtual ones for a ranged pool later). `reserve_quote`/`reserve_base`: the real
    /// reserves, for solvency. All four are > 0 (the program checks).
    ///
    /// Refused when the balance can't cover the order, it's over the delegate's caps, the epoch's
    /// inflow on this side would pass `max_flow_bps` of the reserve, the fill rounds to zero, it's
    /// under `min_out`, a total would pass u64::MAX, or the reserve couldn't pay. Never reduced.
    #[instruction]
    pub fn swap_amm_v4(
        stored: Enc<Mxe, Balances>,
        order: Enc<Shared, AmmOrder>,
        owner_key: ArcisX25519Pubkey,
        agent_key: ArcisX25519Pubkey,
        flow_in: Enc<Mxe, Flow>,
        price_quote: u64,
        price_base: u64,
        reserve_quote: u64,
        reserve_base: u64,
        fee_bps: u64,
        max_flow_bps: u64,
        max_in_quote: u64,
        max_in_base: u64,
    ) -> (Enc<Mxe, Balances>, Enc<Shared, Opening>, Enc<Shared, Opening>, Enc<Mxe, Flow>, [u8; 32]) {
        let mut b = stored.to_arcis();
        let o = order.to_arcis();
        let mut f = flow_in.to_arcis();
        // u128 throughout, narrowed only once known to fit (see swap_v2 on Arcis integer semantics).
        let max = u64::MAX as u128;
        let bps = 10_000u128;
        let amount = o.amount as u128;
        let pq = price_quote as u128;
        let pb = price_base as u128;
        let a = amount * (bps - fee_bps as u128) / bps;

        // Both directions, each with public divisors; the hidden side only selects.
        let out_buy = amm_out(a, f.quote_in as u128, pq, pb);
        let out_sell = amm_out(a, f.base_in as u128, pb, pq);
        let out = if o.buy_base { out_buy } else { out_sell };
        let under_cap_buy = ((f.quote_in as u128) + amount) * bps <= pq * (max_flow_bps as u128);
        let under_cap_sell = ((f.base_in as u128) + amount) * bps <= pb * (max_flow_bps as u128);
        let under_cap = if o.buy_base { under_cap_buy } else { under_cap_sell };

        let covered = if o.buy_base { o.amount <= b.quote } else { o.amount <= b.base };
        let capped = if o.buy_base { o.amount <= max_in_quote } else { o.amount <= max_in_base };
        let filled = o.amount == 0 || out > 0;
        let enough = o.amount == 0 || out >= (o.min_out as u128);

        let credited = if o.buy_base { (b.base as u128) + out } else { (b.quote as u128) + out };
        let quote_in = if o.buy_base { (f.quote_in as u128) + amount } else { f.quote_in as u128 };
        let base_in = if o.buy_base { f.base_in as u128 } else { (f.base_in as u128) + amount };
        let base_paid = if o.buy_base { (f.base_out as u128) + out } else { f.base_out as u128 };
        let quote_paid = if o.buy_base { f.quote_out as u128 } else { (f.quote_out as u128) + out };
        let fits = credited <= max && quote_in <= max && base_in <= max && base_paid <= max && quote_paid <= max;
        let solvent = base_paid <= (reserve_base as u128) + base_in && quote_paid <= (reserve_quote as u128) + quote_in;

        let ok = covered && capped && under_cap && filled && enough && fits && solvent;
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

    /// Two-sided liquidity for a curve pool (amm.ts `lpAdd` / `lpRemove`). Add mints at the pool
    /// ratio and takes only what the mint needs (rounded up); remove pays both assets pro rata
    /// (rounded down). `reserve_*` and `total_shares` are public and > 0 (the program checks), as of
    /// the epoch's start. Refusals mirror provide_v2. An all-zero order is a valid no-op.
    #[instruction]
    pub fn provide_amm_v4(
        stored: Enc<Mxe, Balances>,
        order: Enc<Shared, AmmLpOrder>,
        owner_key: ArcisX25519Pubkey,
        agent_key: ArcisX25519Pubkey,
        flow_in: Enc<Mxe, Flow>,
        reserve_quote: u64,
        reserve_base: u64,
        total_shares: u64,
        max_in_quote: u64,
        max_in_base: u64,
    ) -> (Enc<Mxe, Balances>, Enc<Shared, Opening>, Enc<Shared, Opening>, Enc<Mxe, Flow>, [u8; 32]) {
        let mut b = stored.to_arcis();
        let o = order.to_arcis();
        let mut f = flow_in.to_arcis();
        let max = u64::MAX as u128;
        let rq = reserve_quote as u128;
        let rb = reserve_base as u128;
        let ts = total_shares as u128;
        let offer_q = o.quote as u128;
        let offer_b = o.base as u128;
        let burn = o.shares as u128;

        // Add.
        let by_quote = offer_q * ts / rq;
        let by_base = offer_b * ts / rb;
        let minted = if by_quote < by_base { by_quote } else { by_base };
        let used_q = ceil_div(minted * rq, ts);
        let used_b = ceil_div(minted * rb, ts);
        // Remove.
        let out_q = burn * rq / ts;
        let out_b = burn * rb / ts;

        let noop = if o.add { o.quote == 0 && o.base == 0 } else { o.shares == 0 };
        let covered = if o.add { o.quote <= b.quote && o.base <= b.base } else { o.shares <= b.shares };
        // The delegate's caps bound what moves: taken in when adding, paid out when removing.
        let moved_q = if o.add { used_q } else { out_q };
        let moved_b = if o.add { used_b } else { out_b };
        let capped = moved_q <= max_in_quote as u128 && moved_b <= max_in_base as u128;
        let filled = noop || (if o.add { minted > 0 } else { out_q > 0 || out_b > 0 });

        let new_shares = if o.add { (b.shares as u128) + minted } else { (b.shares as u128) - burn };
        let quote_after = if o.add { (b.quote as u128) - used_q } else { (b.quote as u128) + out_q };
        let base_after = if o.add { (b.base as u128) - used_b } else { (b.base as u128) + out_b };
        let quote_in = if o.add { (f.quote_in as u128) + used_q } else { f.quote_in as u128 };
        let base_in = if o.add { (f.base_in as u128) + used_b } else { f.base_in as u128 };
        let quote_paid = if o.add { f.quote_out as u128 } else { (f.quote_out as u128) + out_q };
        let base_paid = if o.add { f.base_out as u128 } else { (f.base_out as u128) + out_b };
        let minted_total = if o.add { (f.shares_minted as u128) + minted } else { f.shares_minted as u128 };
        let burned_total = if o.add { f.shares_burned as u128 } else { (f.shares_burned as u128) + burn };

        let fits = new_shares <= max
            && quote_after <= max
            && base_after <= max
            && quote_in <= max
            && base_in <= max
            && quote_paid <= max
            && base_paid <= max
            && minted_total <= max
            && burned_total <= max;
        let solvent = base_paid <= rb + base_in && quote_paid <= rq + quote_in;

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
}
