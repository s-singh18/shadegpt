// shade_pool circuits (v2): an encrypted per-user ledger that swaps against our own pool at an
// oracle price, and lets users move shielded funds into the pool's reserve for shares of it, batched
// so only each epoch's net flow is revealed. Promoted from spikes/arcium_ledger (docs/arcium-spike.md);
// the design is solana/pool/README.md.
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
    // v3: perps on SOL, BTC and ETH, margined in quote, isolated, against the pool's reserve.
    //
    // The spec is packages/shared/src/perps.ts: every rule here mirrors one there, with the same
    // rounding (what a trader pays rounds up, what a trader receives rounds down), and golden tests
    // hold the two together. The v2 circuits above are untouched: a position lives in its own account
    // and the aggregate of every market in one encrypted book, so an order never shows its market.
    // Perp cash moves through the same Flow as swaps, so settle nets it with everything else.
    //
    // Market 0 is the pool's base asset: its longs lock their size in base and are paid their gain in
    // base. Everything else locks quote. Sizes are 1e-9 coins in every market, so every divisor stays
    // public. State only the MXE reads is packed, to keep the callback small.
    // ---------------------------------------------------------------------------------------------

    const BPS: u128 = 10_000;
    const LEVERAGE_SCALE: u128 = 100;
    const PROFIT_SCALE: u128 = 100;
    const BORROW_INDEX_SCALE: u128 = 1_000_000_000;
    const SIZE_SCALE: u128 = 1_000_000_000;
    const MARKETS: usize = 3;

    #[derive(Copy, Clone)]
    pub struct Position {
        pub market: u8,
        pub is_long: bool,
        /// 1e-9 coins. 0 means no position.
        pub size: u64,
        /// Fill price at open (quote base units per whole coin).
        pub entry: u64,
        pub collateral: u64,
        /// The public borrow index of the asset backing it when it opened.
        pub borrow_idx: u64,
    }

    /// The owner's view of the position, with what opens its commitment in exit mode.
    pub struct PositionOpening {
        pub market: u8,
        pub is_long: bool,
        pub size: u64,
        pub entry: u64,
        pub collateral: u64,
        pub borrow_idx: u64,
        pub salt: u128,
        /// false when the last request was refused; the position is then unchanged.
        pub ok: bool,
    }

    pub struct PerpOrder {
        /// 0 = open, 1 = close (the whole position), 2 = add collateral.
        pub kind: u8,
        /// Open only: which market. Close and add act on the position's own.
        pub market: u8,
        pub is_long: bool,
        /// Open: 1e-9 coins.
        pub size: u64,
        /// Open: collateral. Add: the amount added.
        pub collateral: u64,
    }

    /// One market's aggregate. settle_epoch_v3 reveals a snapshot of all of them. What is locked is
    /// derived from these (perps.ts `bookTotals`) rather than stored.
    #[derive(Copy, Clone)]
    pub struct OpenInterest {
        pub long_size: u64,
        pub long_value: u64,
        pub long_coll: u64,
        pub short_size: u64,
        pub short_value: u64,
        pub short_coll: u64,
    }

    /// Public inputs of a perp op, per market.
    pub struct MarketPublic {
        pub ask: [u64; MARKETS],
        pub bid: [u64; MARKETS],
        pub max_leverage_x100: [u64; MARKETS],
        pub max_side_value: [u64; MARKETS],
    }

    /// Public inputs of a perp op, for the pool (perps.ts `PerpParams`, `EpochLimits`).
    pub struct PerpPublic {
        pub index_quote: u64,
        pub index_base: u64,
        pub reserve_quote: u64,
        pub reserve_base: u64,
        pub open_cap_quote: u64,
        pub hold_quote: u64,
        pub hold_base: u64,
        pub fee_bps: u64,
        pub max_profit_x100: u64,
        pub min_value: u64,
    }

    fn no_position() -> Position {
        Position { market: 0, is_long: false, size: 0, entry: 0, collateral: 0, borrow_idx: 0 }
    }

    fn zero_oi() -> OpenInterest {
        OpenInterest { long_size: 0, long_value: 0, long_coll: 0, short_size: 0, short_value: 0, short_coll: 0 }
    }

    /// SHA3-256(market ‖ is_long ‖ size ‖ entry ‖ collateral ‖ borrow_idx ‖ salt), 50 bytes: the
    /// exit-mode anchor.
    fn commit_position(p: &Position, salt: u128) -> [u8; 32] {
        let mut msg = [0u8; 50];
        msg[0] = p.market;
        msg[1] = if p.is_long { 1 } else { 0 };
        let a = p.size.to_le_bytes();
        let b = p.entry.to_le_bytes();
        let c = p.collateral.to_le_bytes();
        let d = p.borrow_idx.to_le_bytes();
        let t = salt.to_le_bytes();
        for i in 0..8 {
            msg[2 + i] = a[i];
            msg[10 + i] = b[i];
            msg[18 + i] = c[i];
            msg[26 + i] = d[i];
        }
        for i in 0..16 {
            msg[34 + i] = t[i];
        }
        SHA3_256::new().digest(&msg)
    }

    fn position_opening(p: &Position, salt: u128, ok: bool) -> PositionOpening {
        PositionOpening { market: p.market, is_long: p.is_long, size: p.size, entry: p.entry, collateral: p.collateral, borrow_idx: p.borrow_idx, salt, ok }
    }

    fn ceil_div(a: u128, b: u128) -> u128 {
        (a + b - 1) / b
    }

    fn sub_floor(a: u128, b: u128) -> u128 {
        if a > b { a - b } else { 0 }
    }

    /// `values[market]`, without showing which. An unknown market reads 0.
    fn pick(values: &[u64; MARKETS], market: u8) -> u128 {
        let mut out = 0u64;
        for i in 0..MARKETS {
            if market == (i as u8) {
                out = values[i];
            }
        }
        out as u128
    }

    /// One side of one market: (size, entry value, collateral).
    fn pick_side(book: &[OpenInterest; MARKETS], market: u8, is_long: bool) -> (u128, u128, u128) {
        let mut size = 0u64;
        let mut value = 0u64;
        let mut coll = 0u64;
        for i in 0..MARKETS {
            if market == (i as u8) {
                size = if is_long { book[i].long_size } else { book[i].short_size };
                value = if is_long { book[i].long_value } else { book[i].short_value };
                coll = if is_long { book[i].long_coll } else { book[i].short_coll };
            }
        }
        (size as u128, value as u128, coll as u128)
    }

    /// The book with one side of one market replaced, when `write`. Values must already fit u64.
    fn put_side(book: &[OpenInterest; MARKETS], write: bool, market: u8, is_long: bool, size: u128, value: u128, coll: u128) -> [OpenInterest; MARKETS] {
        let mut out = *book;
        for i in 0..MARKETS {
            let hit = write && market == (i as u8);
            if hit && is_long {
                out[i].long_size = size as u64;
                out[i].long_value = value as u64;
                out[i].long_coll = coll as u64;
            }
            if hit && !is_long {
                out[i].short_size = size as u64;
                out[i].short_value = value as u64;
                out[i].short_coll = coll as u64;
            }
        }
        out
    }

    /// perps.ts `bookTotals`, before the profit scale: (collateral, quote-backed entry value, locked base).
    fn book_totals(book: &[OpenInterest; MARKETS]) -> (u128, u128, u128) {
        let mut coll = 0u128;
        let mut quote_backed = 0u128;
        for i in 0..MARKETS {
            coll = coll + (book[i].long_coll as u128) + (book[i].short_coll as u128);
            quote_backed = quote_backed + (book[i].short_value as u128);
            if i > 0 {
                quote_backed = quote_backed + (book[i].long_value as u128);
            }
        }
        (coll, quote_backed, book[0].long_size as u128)
    }

    /// perps.ts `pnlAt`, split into a gain (capped unless base-backed) and a loss.
    fn gain_loss(p: &Position, price: u128, base_backed: bool, max_profit_x100: u128) -> (u128, u128) {
        let size = p.size as u128;
        let entry_val = size * (p.entry as u128) / SIZE_SCALE;
        let exit_down = size * price / SIZE_SCALE;
        let exit_up = ceil_div(size * price, SIZE_SCALE);
        let gain = if p.is_long { sub_floor(exit_down, entry_val) } else { sub_floor(entry_val, exit_up) };
        let loss = if p.is_long { sub_floor(entry_val, exit_down) } else { sub_floor(exit_up, entry_val) };
        let cap = entry_val * max_profit_x100 / PROFIT_SCALE;
        let capped = if !base_backed && gain > cap { cap } else { gain };
        (capped, loss)
    }

    /// perps.ts `borrowFee`.
    fn borrow_owed(p: &Position, base_backed: bool, index_quote: u64, index_base: u64) -> u128 {
        let entry_val = (p.size as u128) * (p.entry as u128) / SIZE_SCALE;
        let index = if base_backed { index_base } else { index_quote };
        ceil_div(entry_val * sub_floor(index as u128, p.borrow_idx as u128), BORROW_INDEX_SCALE)
    }

    /// perps.ts `splitPayout`: (quote, base). `base_ask` is market 0's public price.
    fn split_payout(coll: u128, gain: u128, owed: u128, base_backed: bool, base_ask: u128) -> (u128, u128) {
        let gain_left = sub_floor(gain, sub_floor(owed, coll));
        // Bounded to u64 so the division stays cheap: by a runtime price, a dividend the compiler can't
        // bound costs 7x the circuit depth, and depth is what a liquidation waits for.
        let max = u64::MAX as u128;
        let bounded = (if gain_left > max { max } else { gain_left }) as u64;
        let in_base = (bounded as u128) * SIZE_SCALE / base_ask;
        let quote = if base_backed { sub_floor(coll, owed) } else { sub_floor(coll + gain, owed) };
        let base = if base_backed { in_base } else { 0 };
        (quote, base)
    }

    /// A closed position's money, waiting in its slot for `collect_v5`: size 0 and `is_long` set, with the
    /// quote in `collateral` and the base in `entry`. An empty slot has `is_long` clear, so a payout of zero
    /// is still told apart from it, and an open queued before a liquidation landed can't overwrite one.
    fn payout_slot(quote: u128, base: u128) -> Position {
        Position { market: 0, is_long: true, size: 0, entry: base as u64, collateral: quote as u64, borrow_idx: 0 }
    }

    fn is_payout(p: &Position) -> bool {
        p.size == 0 && p.is_long
    }

    /// Open, close or add collateral (perps.ts `openPosition`, `closePosition`, `addCollateral`).
    /// Nothing per order is revealed except the two new commitments. Refused, with nothing changed
    /// and only the openings saying so, when any check fails: never reduced.
    ///
    /// `fresh_pos`: the position account's first use, or its first since a payout was collected (ignore
    /// its stored bytes). `fresh_book`: the pool's first perp op. Only the owner can queue one.
    ///
    /// `to_slot`: a balance is still settling in another pool, so neither may change. Only a close can go
    /// through then, and it pays into the position's slot. `paid_to_slot` is revealed: true for such a
    /// close, and always false without `to_slot`, when it says nothing about the order.
    ///
    /// The position, flow and book come first, in liquidate_v5's order, so one function lands both.
    #[instruction]
    pub fn perp_v5(
        stored_quote: Enc<Mxe, Pack<Bal>>,
        stored_base: Enc<Mxe, Pack<Bal>>,
        order: Enc<Shared, PerpOrder>,
        owner_key: ArcisX25519Pubkey,
        agent_key: ArcisX25519Pubkey,
        flow_in: Enc<Mxe, Flow>,
        st_quote: BalState,
        st_base: BalState,
        keeper_key: ArcisX25519Pubkey,
        stored_pos: Enc<Mxe, Pack<Position>>,
        book_in: Enc<Mxe, Pack<[OpenInterest; MARKETS]>>,
        fresh_pos: bool,
        fresh_book: bool,
        to_slot: bool,
        mp: MarketPublic,
        pp: PerpPublic,
    ) -> (
        Enc<Mxe, Pack<Position>>,
        Enc<Shared, PositionOpening>,
        Enc<Shared, Pack<Position>>,
        Enc<Mxe, Flow>,
        Enc<Mxe, Pack<[OpenInterest; MARKETS]>>,
        [u8; 32],
        bool,
        [Enc<Mxe, Pack<Bal>>; 2],
        [Enc<Shared, Pack<BalOpening>>; 2],
        [Enc<Shared, Pack<BalView>>; 2],
        [[u8; 32]; 2],
    ) {
        let q = load_bal(stored_quote.to_arcis().unpack(), st_quote);
        let b = load_bal(stored_base.to_arcis().unpack(), st_base);
        let o = order.to_arcis();
        let mut f = flow_in.to_arcis();
        let sp = stored_pos.to_arcis().unpack();
        let pos = if fresh_pos { no_position() } else { sp };
        let sb = book_in.to_arcis().unpack();
        let book = if fresh_book { [zero_oi(); MARKETS] } else { sb };

        let max = u64::MAX as u128;
        let is_open = o.kind == 0;
        let is_close = o.kind == 1;
        let is_add = o.kind == 2;
        let has_pos = pos.size > 0;

        // The side of the book this order touches.
        let market = if is_open { o.market } else { pos.market };
        let is_long = if is_open { o.is_long } else { pos.is_long };
        let base_backed = is_long && market == 0;
        let ask = pick(&mp.ask, market);
        let bid = pick(&mp.bid, market);
        let (s_size, s_value, s_coll) = pick_side(&book, market, is_long);
        let (t_coll, t_quote_backed, t_base) = book_totals(&book);
        let coll = o.collateral as u128;

        // --- open ---
        let price = if is_long { ask } else { bid };
        let size = o.size as u128;
        let value = size * price / SIZE_SCALE;
        let debit = coll + ceil_div(value * (pp.fee_bps as u128), BPS);
        let locked_quote = (if base_backed { t_quote_backed } else { t_quote_backed + value }) * (pp.max_profit_x100 as u128) / PROFIT_SCALE;
        let locked_base = if base_backed { t_base + size } else { t_base };
        let open_owed = t_coll + coll + locked_quote;
        let open_in = (f.quote_in as u128) + debit;
        let open_ok = !to_slot
            && o.market < (MARKETS as u8)
            && !has_pos
            && !is_payout(&pos)
            && size > 0
            && coll > 0
            && value > 0
            && value >= (pp.min_value as u128)
            && value * LEVERAGE_SCALE <= coll * pick(&mp.max_leverage_x100, market)
            && debit <= (q.amount as u128)
            && s_value + value <= pick(&mp.max_side_value, market)
            && open_owed <= (pp.open_cap_quote as u128)
            && locked_base <= (pp.hold_base as u128)
            && open_owed + (f.quote_out as u128) <= (pp.reserve_quote as u128) + open_in
            && locked_base + (f.base_out as u128) <= (pp.reserve_base as u128) + (f.base_in as u128)
            && s_size + size <= max
            && s_coll + coll <= max
            && open_in <= max;

        // --- close ---
        let close_price = if is_long { bid } else { ask };
        let (gain, loss) = gain_loss(&pos, close_price, base_backed, pp.max_profit_x100 as u128);
        let close_fee = ceil_div(((pos.size as u128) * close_price / SIZE_SCALE) * (pp.fee_bps as u128), BPS);
        let owed = loss + close_fee + borrow_owed(&pos, base_backed, pp.index_quote, pp.index_base);
        let (pay_quote, pay_base) = split_payout(pos.collateral as u128, gain, owed, base_backed, mp.ask[0] as u128);
        let close_quote_out = (f.quote_out as u128) + pay_quote;
        let close_base_out = (f.base_out as u128) + pay_base;
        let close_quote = (q.amount as u128) + pay_quote;
        let close_base = (b.amount as u128) + pay_base;
        let close_ok = has_pos
            && close_quote_out <= max
            && close_base_out <= max
            && (to_slot || (close_quote <= max && close_base <= max))
            // Always true while the limits hold. A last check that settle can pay.
            && close_quote_out <= (pp.reserve_quote as u128) + (f.quote_in as u128)
            && close_base_out <= (pp.reserve_base as u128) + (f.base_in as u128);

        // --- add collateral ---
        let add_owed = t_coll + coll + t_quote_backed * (pp.max_profit_x100 as u128) / PROFIT_SCALE;
        let add_in = (f.quote_in as u128) + coll;
        let add_ok = !to_slot
            && has_pos
            && coll > 0
            && coll <= (q.amount as u128)
            && add_owed <= (pp.hold_quote as u128)
            && add_owed + (f.quote_out as u128) <= (pp.reserve_quote as u128) + add_in
            && (pos.collateral as u128) + coll <= max
            && s_coll + coll <= max
            && add_in <= max;

        let do_open = is_open && open_ok;
        let do_close = is_close && close_ok;
        let do_add = is_add && add_ok;
        let ok = do_open || do_close || do_add;
        let paid_to_slot = to_slot && do_close;

        let pos_value = (pos.size as u128) * (pos.entry as u128) / SIZE_SCALE;
        let mut nq = q;
        let mut nb = b;
        let mut np = pos;
        let mut n_size = s_size;
        let mut n_value = s_value;
        let mut n_coll = s_coll;
        if do_open {
            nq = shift(&q, 0, debit);
            f.quote_in = open_in as u64;
            let index = if base_backed { pp.index_base } else { pp.index_quote };
            np = Position { market: o.market, is_long: o.is_long, size: o.size, entry: price as u64, collateral: o.collateral, borrow_idx: index };
            n_size = s_size + size;
            n_value = s_value + value;
            n_coll = s_coll + coll;
        }
        if do_close {
            if !to_slot {
                nq = shift(&q, pay_quote, 0);
                nb = shift(&b, pay_base, 0);
            }
            f.quote_out = close_quote_out as u64;
            f.base_out = close_base_out as u64;
            np = if to_slot { payout_slot(pay_quote, pay_base) } else { no_position() };
            n_size = sub_floor(s_size, pos.size as u128);
            n_value = sub_floor(s_value, pos_value);
            n_coll = sub_floor(s_coll, pos.collateral as u128);
        }
        if do_add {
            nq = shift(&q, 0, coll);
            f.quote_in = add_in as u64;
            np.collateral = ((pos.collateral as u128) + coll) as u64;
            n_coll = s_coll + coll;
        }
        let new_book = put_side(&book, ok, market, is_long, n_size, n_value, n_coll);

        let psalt = ArcisRNG::gen_uniform::<u128>();
        let salt_q = ArcisRNG::gen_uniform::<u128>();
        let salt_b = ArcisRNG::gen_uniform::<u128>();
        let pc = commit_position(&np, psalt);
        let cq = commit_bal(&nq, salt_q);
        let cb = commit_bal(&nb, salt_b);
        (
            Mxe::get().from_arcis(Pack::new(np)),
            Shared::new(owner_key).from_arcis(position_opening(&np, psalt, ok)),
            Shared::new(keeper_key).from_arcis(Pack::new(np)),
            flow_in.owner.from_arcis(f),
            Mxe::get().from_arcis(Pack::new(new_book)),
            pc.reveal(),
            paid_to_slot.reveal(),
            // Pairs, quote then base: a circuit returns at most 12 values, and Arcium's callback macro
            // gets the size of a struct holding several encrypted values wrong.
            [Mxe::get().from_arcis(Pack::new(nq)), Mxe::get().from_arcis(Pack::new(nb))],
            [
                Shared::new(owner_key).from_arcis(bal_opening(&nq, salt_q, ok)),
                Shared::new(owner_key).from_arcis(bal_opening(&nb, salt_b, ok)),
            ],
            [
                Shared::new(agent_key).from_arcis(bal_view(&nq, ok)),
                Shared::new(agent_key).from_arcis(bal_view(&nb, ok)),
            ],
            [cq, cb].reveal(),
        )
    }

    /// perps.ts `liquidate` at the oracle mid. Permissionless: the keeper calls it when its cached
    /// view says a position is underwater, and anyone may call it as a backstop. Only `liquidated`
    /// and the commitments are revealed; the program writes the outputs only when it is true, so a
    /// healthy position is left exactly as it was. The remaining equity, less the liquidation fee,
    /// waits in the position's slot (`payout_slot`) until the owner or the keeper collects it; the rest
    /// stays in the reserve. It never touches the owner's balances: an owner could otherwise put it off by
    /// keeping one busy or unsettled in another pool.
    #[instruction]
    pub fn liquidate_v5(
        stored_pos: Enc<Mxe, Pack<Position>>,
        owner_key: ArcisX25519Pubkey,
        keeper_key: ArcisX25519Pubkey,
        flow_in: Enc<Mxe, Flow>,
        book_in: Enc<Mxe, Pack<[OpenInterest; MARKETS]>>,
        mid: [u64; MARKETS],
        maint_margin_bps: [u64; MARKETS],
        index_quote: u64,
        index_base: u64,
        reserve_quote: u64,
        reserve_base: u64,
        liq_fee_bps: u64,
        max_profit_x100: u64,
    ) -> (
        Enc<Mxe, Pack<Position>>,
        Enc<Shared, PositionOpening>,
        Enc<Shared, Pack<Position>>,
        Enc<Mxe, Flow>,
        Enc<Mxe, Pack<[OpenInterest; MARKETS]>>,
        [u8; 32],
        bool,
    ) {
        let pos = stored_pos.to_arcis().unpack();
        let mut f = flow_in.to_arcis();
        let book = book_in.to_arcis().unpack();
        let max = u64::MAX as u128;

        let base_backed = pos.is_long && pos.market == 0;
        let m = pick(&mid, pos.market);
        let (gain, loss) = gain_loss(&pos, m, base_backed, max_profit_x100 as u128);
        let borrow = borrow_owed(&pos, base_backed, index_quote, index_base);
        let plus = (pos.collateral as u128) + gain;
        let minus = loss + borrow;
        let mark_value = (pos.size as u128) * m / SIZE_SCALE;
        // equity < maint × mark value, with equity = plus − minus possibly negative.
        let under = plus * BPS < minus * BPS + mark_value * pick(&maint_margin_bps, pos.market);
        let charges = minus + ceil_div(mark_value * (liq_fee_bps as u128), BPS);
        let (pay_quote, pay_base) = split_payout(pos.collateral as u128, gain, charges, base_backed, mid[0] as u128);
        let quote_out = (f.quote_out as u128) + pay_quote;
        let base_out = (f.base_out as u128) + pay_base;
        let liquidated = pos.size > 0
            && under
            && quote_out <= max
            && base_out <= max
            && quote_out <= (reserve_quote as u128) + (f.quote_in as u128)
            && base_out <= (reserve_base as u128) + (f.base_in as u128);

        let (s_size, s_value, s_coll) = pick_side(&book, pos.market, pos.is_long);
        let pos_value = (pos.size as u128) * (pos.entry as u128) / SIZE_SCALE;
        let new_book = put_side(
            &book,
            liquidated,
            pos.market,
            pos.is_long,
            sub_floor(s_size, pos.size as u128),
            sub_floor(s_value, pos_value),
            sub_floor(s_coll, pos.collateral as u128),
        );
        let mut np = pos;
        if liquidated {
            f.quote_out = quote_out as u64;
            f.base_out = base_out as u64;
            np = payout_slot(pay_quote, pay_base);
        }
        let psalt = ArcisRNG::gen_uniform::<u128>();
        let pc = commit_position(&np, psalt);
        (
            stored_pos.owner.from_arcis(Pack::new(np)),
            Shared::new(owner_key).from_arcis(position_opening(&np, psalt, true)),
            Shared::new(keeper_key).from_arcis(Pack::new(np)),
            flow_in.owner.from_arcis(f),
            book_in.owner.from_arcis(Pack::new(new_book)),
            pc.reveal(),
            liquidated.reveal(),
        )
    }

    /// Move a payout from a position's slot to its owner's balances. The program runs it only once the
    /// payout's epoch has settled, so its tokens are in the hub, and marks the slot unused when it lands.
    /// As deposit_v5: nothing to refuse, no overflow, and a balance unsettled elsewhere keeps its owed
    /// amounts. A slot that holds no payout credits nothing.
    #[instruction]
    pub fn collect_v5(
        stored_quote: Enc<Mxe, Pack<Bal>>,
        stored_base: Enc<Mxe, Pack<Bal>>,
        stored_pos: Enc<Mxe, Pack<Position>>,
        owner_key: ArcisX25519Pubkey,
        agent_key: ArcisX25519Pubkey,
        st_quote: BalState,
        st_base: BalState,
    ) -> (
        [Enc<Mxe, Pack<Bal>>; 2],
        [Enc<Shared, Pack<BalOpening>>; 2],
        [Enc<Shared, Pack<BalView>>; 2],
        [[u8; 32]; 2],
    ) {
        let mut q = load_bal(stored_quote.to_arcis().unpack(), st_quote);
        let mut b = load_bal(stored_base.to_arcis().unpack(), st_base);
        let pos = stored_pos.to_arcis().unpack();
        if is_payout(&pos) {
            q.amount = q.amount + pos.collateral;
            b.amount = b.amount + pos.entry;
        }
        let salt_q = ArcisRNG::gen_uniform::<u128>();
        let salt_b = ArcisRNG::gen_uniform::<u128>();
        let cq = commit_bal(&q, salt_q);
        let cb = commit_bal(&b, salt_b);
        (
            // The same pairs perp_v5 ends with.
            [Mxe::get().from_arcis(Pack::new(q)), Mxe::get().from_arcis(Pack::new(b))],
            [
                Shared::new(owner_key).from_arcis(bal_opening(&q, salt_q, true)),
                Shared::new(owner_key).from_arcis(bal_opening(&b, salt_b, true)),
            ],
            [
                Shared::new(agent_key).from_arcis(bal_view(&q, true)),
                Shared::new(agent_key).from_arcis(bal_view(&b, true)),
            ],
            [cq, cb].reveal(),
        )
    }

    /// settle_epoch_v2 plus a snapshot of the book, which the program needs for the LPs' share value
    /// (perps.ts `traderLiability`), utilization and the next epoch's limits. The book isn't
    /// re-encrypted or written. `fresh_book`: no perp op has run yet, so the snapshot is zero.
    ///
    /// The snapshot is flat, `OpenInterest`'s six fields per market in order: Arcium's callback macro
    /// can't generate a type for an array of structs.
    #[instruction]
    pub fn settle_epoch_v3(
        flow_in: Enc<Mxe, Flow>,
        fresh: bool,
        book_in: Enc<Mxe, Pack<[OpenInterest; MARKETS]>>,
        fresh_book: bool,
    ) -> (Enc<Mxe, Flow>, bool, u64, bool, u64, bool, u64, [u64; 18]) {
        let stored = flow_in.to_arcis();
        let zero = Flow { quote_in: 0, quote_out: 0, base_in: 0, base_out: 0, shares_minted: 0, shares_burned: 0 };
        let mut f = Flow { quote_in: 0, quote_out: 0, base_in: 0, base_out: 0, shares_minted: 0, shares_burned: 0 };
        if !fresh {
            f.quote_in = stored.quote_in;
            f.quote_out = stored.quote_out;
            f.base_in = stored.base_in;
            f.base_out = stored.base_out;
            f.shares_minted = stored.shares_minted;
            f.shares_burned = stored.shares_burned;
        }
        let sb = book_in.to_arcis().unpack();
        let book = if fresh_book { [zero_oi(); MARKETS] } else { sb };
        let mut totals = [0u64; 18];
        for i in 0..MARKETS {
            totals[6 * i] = book[i].long_size;
            totals[6 * i + 1] = book[i].long_value;
            totals[6 * i + 2] = book[i].long_coll;
            totals[6 * i + 3] = book[i].short_size;
            totals[6 * i + 4] = book[i].short_value;
            totals[6 * i + 5] = book[i].short_coll;
        }
        let quote_net_in = f.quote_in >= f.quote_out;
        let quote_amt = if quote_net_in { f.quote_in - f.quote_out } else { f.quote_out - f.quote_in };
        let base_net_in = f.base_in >= f.base_out;
        let base_amt = if base_net_in { f.base_in - f.base_out } else { f.base_out - f.base_in };
        let shares_net_minted = f.shares_minted >= f.shares_burned;
        let shares_amt = if shares_net_minted { f.shares_minted - f.shares_burned } else { f.shares_burned - f.shares_minted };
        (
            Mxe::get().from_arcis(zero),
            quote_net_in.reveal(),
            quote_amt.reveal(),
            base_net_in.reveal(),
            base_amt.reveal(),
            shares_net_minted.reveal(),
            shares_amt.reveal(),
            totals.reveal(),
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

    // ---------------------------------------------------------------------------------------------
    // v5: shared custody ("the hub"). A user's money is one encrypted `Bal` per mint, held in one
    // program-wide token account per mint, and any pool can trade it. LP shares live in their own
    // account per pool. Pricing is v2's and v4's, unchanged; only where the money sits differs.
    //
    // A pool's tokens cross between the hub and its reserve only when its epoch settles. Until then a
    // balance records what the order moved: `owed_in` is still in the pool's reserve, `owed_out` is
    // still in the hub. The program keeps which pool and epoch that is, lets a balance be unsettled in
    // one pool at a time, and passes `reset` once that epoch has settled. Exit mode opens these fields
    // to work out which account holds what, without the cluster.
    //
    // Both owed fields are bounded by the pool's Flow totals for the epoch, which every circuit keeps
    // inside u64, so they never overflow. Everything stored is packed: two balances must fit a callback.
    // ---------------------------------------------------------------------------------------------

    #[derive(Copy, Clone)]
    pub struct Bal {
        pub amount: u64,
        /// Credited to `amount` this epoch by the unsettled pool: still in its reserve.
        pub owed_in: u64,
        /// Debited from `amount` this epoch: still in the hub.
        pub owed_out: u64,
    }

    /// The owner's view of a balance, with what opens its commitment in exit mode.
    #[derive(Copy, Clone)]
    pub struct BalOpening {
        pub amount: u64,
        pub owed_in: u64,
        pub owed_out: u64,
        pub salt: u128,
        /// false when the last request was refused; nothing changed then.
        pub ok: bool,
    }

    /// The agent's view: no salt, since only the owner exits.
    #[derive(Copy, Clone)]
    pub struct BalView {
        pub amount: u64,
        pub ok: bool,
    }

    #[derive(Copy, Clone)]
    pub struct Shares {
        pub shares: u64,
    }

    #[derive(Copy, Clone)]
    pub struct SharesOpening {
        pub shares: u64,
        pub salt: u128,
        pub ok: bool,
    }

    /// How to read a stored balance. `fresh`: the account was never written, so it is zero. `reset`:
    /// the epoch its owed fields belong to has settled, so they are zero.
    pub struct BalState {
        pub fresh: bool,
        pub reset: bool,
    }

    fn load_bal(stored: Bal, st: BalState) -> Bal {
        Bal {
            amount: if st.fresh { 0 } else { stored.amount },
            owed_in: if st.fresh || st.reset { 0 } else { stored.owed_in },
            owed_out: if st.fresh || st.reset { 0 } else { stored.owed_out },
        }
    }

    /// Take `minus` out for the pool and add `plus` from it. The caller has checked that both fit.
    fn shift(b: &Bal, plus: u128, minus: u128) -> Bal {
        Bal {
            amount: ((b.amount as u128) + plus - minus) as u64,
            owed_in: ((b.owed_in as u128) + plus) as u64,
            owed_out: ((b.owed_out as u128) + minus) as u64,
        }
    }

    /// SHA3-256(amount ‖ owed_in ‖ owed_out ‖ salt), 40 bytes: the exit-mode anchor.
    fn commit_bal(b: &Bal, salt: u128) -> [u8; 32] {
        commit(&Balances { quote: b.amount, base: b.owed_in, shares: b.owed_out }, salt)
    }

    /// SHA3-256(shares ‖ salt), 24 bytes.
    fn commit_shares(shares: u64, salt: u128) -> [u8; 32] {
        let mut msg = [0u8; 24];
        let h = shares.to_le_bytes();
        let t = salt.to_le_bytes();
        for i in 0..8 {
            msg[i] = h[i];
        }
        for i in 0..16 {
            msg[8 + i] = t[i];
        }
        SHA3_256::new().digest(&msg)
    }

    fn bal_opening(b: &Bal, salt: u128, ok: bool) -> Pack<BalOpening> {
        Pack::new(BalOpening { amount: b.amount, owed_in: b.owed_in, owed_out: b.owed_out, salt, ok })
    }

    fn bal_view(b: &Bal, ok: bool) -> Pack<BalView> {
        Pack::new(BalView { amount: b.amount, ok })
    }

    /// Credit a public deposit. As deposit_v2: it can't be refused, since the tokens are already in the
    /// hub, and can't overflow, since every unit is backed by a token.
    #[instruction]
    pub fn deposit_v5(
        stored: Enc<Mxe, Pack<Bal>>,
        owner_key: ArcisX25519Pubkey,
        agent_key: ArcisX25519Pubkey,
        st: BalState,
        amount: u64,
    ) -> (Enc<Mxe, Pack<Bal>>, Enc<Shared, Pack<BalOpening>>, Enc<Shared, Pack<BalView>>, [u8; 32]) {
        let mut b = load_bal(stored.to_arcis().unpack(), st);
        b.amount = b.amount + amount;
        let salt = ArcisRNG::gen_uniform::<u128>();
        let c = commit_bal(&b, salt);
        (
            Mxe::get().from_arcis(Pack::new(b)),
            Shared::new(owner_key).from_arcis(bal_opening(&b, salt, true)),
            Shared::new(agent_key).from_arcis(bal_view(&b, true)),
            c.reveal(),
        )
    }

    /// A public withdrawal: only whether it was allowed is revealed. The program refuses one while the
    /// balance is unsettled, so the hub holds all of `amount`.
    #[instruction]
    pub fn withdraw_v5(
        stored: Enc<Mxe, Pack<Bal>>,
        owner_key: ArcisX25519Pubkey,
        agent_key: ArcisX25519Pubkey,
        st: BalState,
        amount: u64,
    ) -> (Enc<Mxe, Pack<Bal>>, Enc<Shared, Pack<BalOpening>>, Enc<Shared, Pack<BalView>>, [u8; 32], bool) {
        let mut b = load_bal(stored.to_arcis().unpack(), st);
        let ok = amount <= b.amount;
        if ok {
            b.amount = b.amount - amount;
        }
        let salt = ArcisRNG::gen_uniform::<u128>();
        let c = commit_bal(&b, salt);
        (
            Mxe::get().from_arcis(Pack::new(b)),
            Shared::new(owner_key).from_arcis(bal_opening(&b, salt, ok)),
            Shared::new(agent_key).from_arcis(bal_view(&b, ok)),
            c.reveal(),
            ok.reveal(),
        )
    }

    /// swap_v2 on hub balances: the same prices, checks and refusals.
    #[instruction]
    pub fn swap_v5(
        stored_quote: Enc<Mxe, Pack<Bal>>,
        stored_base: Enc<Mxe, Pack<Bal>>,
        order: Enc<Shared, Order>,
        owner_key: ArcisX25519Pubkey,
        agent_key: ArcisX25519Pubkey,
        flow_in: Enc<Mxe, Flow>,
        st_quote: BalState,
        st_base: BalState,
        ask: u64,
        bid: u64,
        base_scale: u64,
        max_in_quote: u64,
        max_in_base: u64,
        reserve_quote: u64,
        reserve_base: u64,
    ) -> (
        Enc<Mxe, Pack<Bal>>,
        Enc<Shared, Pack<BalOpening>>,
        Enc<Shared, Pack<BalView>>,
        Enc<Mxe, Pack<Bal>>,
        Enc<Shared, Pack<BalOpening>>,
        Enc<Shared, Pack<BalView>>,
        Enc<Mxe, Flow>,
        [[u8; 32]; 2],
    ) {
        let q = load_bal(stored_quote.to_arcis().unpack(), st_quote);
        let b = load_bal(stored_base.to_arcis().unpack(), st_base);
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

        let covered = if o.buy_base { o.amount <= q.amount } else { o.amount <= b.amount };
        let capped = if o.buy_base { o.amount <= max_in_quote } else { o.amount <= max_in_base };
        // A fill that rounds to zero would take the amount and credit nothing. Zero itself stays a
        // valid no-op order (keeper dummies).
        let filled = o.amount == 0 || out > 0;

        // This order's effect, in u128: the credited balance and the flow totals.
        let credited = if o.buy_base { (b.amount as u128) + base_out } else { (q.amount as u128) + quote_out };
        let quote_in = if o.buy_base { (f.quote_in as u128) + amount } else { f.quote_in as u128 };
        let base_in = if o.buy_base { f.base_in as u128 } else { (f.base_in as u128) + amount };
        let base_paid = if o.buy_base { (f.base_out as u128) + base_out } else { f.base_out as u128 };
        let quote_paid = if o.buy_base { f.quote_out as u128 } else { (f.quote_out as u128) + quote_out };
        let fits = credited <= max && quote_in <= max && base_in <= max && base_paid <= max && quote_paid <= max;
        // The pool pays out of its reserve plus what this epoch's users paid in.
        let solvent = base_paid <= (reserve_base as u128) + base_in && quote_paid <= (reserve_quote as u128) + quote_in;

        let ok = covered && capped && filled && fits && solvent;
        let mut nq = q;
        let mut nb = b;
        if ok {
            if o.buy_base {
                nq = shift(&q, 0, amount);
                nb = shift(&b, base_out, 0);
            } else {
                nb = shift(&b, 0, amount);
                nq = shift(&q, quote_out, 0);
            }
            f.quote_in = quote_in as u64;
            f.quote_out = quote_paid as u64;
            f.base_in = base_in as u64;
            f.base_out = base_paid as u64;
        }
        let salt_q = ArcisRNG::gen_uniform::<u128>();
        let salt_b = ArcisRNG::gen_uniform::<u128>();
        let cq = commit_bal(&nq, salt_q);
        let cb = commit_bal(&nb, salt_b);
        (
            Mxe::get().from_arcis(Pack::new(nq)),
            Shared::new(owner_key).from_arcis(bal_opening(&nq, salt_q, ok)),
            Shared::new(agent_key).from_arcis(bal_view(&nq, ok)),
            Mxe::get().from_arcis(Pack::new(nb)),
            Shared::new(owner_key).from_arcis(bal_opening(&nb, salt_b, ok)),
            Shared::new(agent_key).from_arcis(bal_view(&nb, ok)),
            flow_in.owner.from_arcis(f),
            [cq, cb].reveal(),
        )
    }

    /// swap_amm_v4 on hub balances: the same prices, checks and refusals.
    #[instruction]
    pub fn swap_amm_v5(
        stored_quote: Enc<Mxe, Pack<Bal>>,
        stored_base: Enc<Mxe, Pack<Bal>>,
        order: Enc<Shared, AmmOrder>,
        owner_key: ArcisX25519Pubkey,
        agent_key: ArcisX25519Pubkey,
        flow_in: Enc<Mxe, Flow>,
        st_quote: BalState,
        st_base: BalState,
        price_quote: u64,
        price_base: u64,
        reserve_quote: u64,
        reserve_base: u64,
        fee_bps: u64,
        max_flow_bps: u64,
        max_in_quote: u64,
        max_in_base: u64,
    ) -> (
        Enc<Mxe, Pack<Bal>>,
        Enc<Shared, Pack<BalOpening>>,
        Enc<Shared, Pack<BalView>>,
        Enc<Mxe, Pack<Bal>>,
        Enc<Shared, Pack<BalOpening>>,
        Enc<Shared, Pack<BalView>>,
        Enc<Mxe, Flow>,
        [[u8; 32]; 2],
    ) {
        let q = load_bal(stored_quote.to_arcis().unpack(), st_quote);
        let b = load_bal(stored_base.to_arcis().unpack(), st_base);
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

        let covered = if o.buy_base { o.amount <= q.amount } else { o.amount <= b.amount };
        let capped = if o.buy_base { o.amount <= max_in_quote } else { o.amount <= max_in_base };
        let filled = o.amount == 0 || out > 0;
        let enough = o.amount == 0 || out >= (o.min_out as u128);

        let credited = if o.buy_base { (b.amount as u128) + out } else { (q.amount as u128) + out };
        let quote_in = if o.buy_base { (f.quote_in as u128) + amount } else { f.quote_in as u128 };
        let base_in = if o.buy_base { f.base_in as u128 } else { (f.base_in as u128) + amount };
        let base_paid = if o.buy_base { (f.base_out as u128) + out } else { f.base_out as u128 };
        let quote_paid = if o.buy_base { f.quote_out as u128 } else { (f.quote_out as u128) + out };
        let fits = credited <= max && quote_in <= max && base_in <= max && base_paid <= max && quote_paid <= max;
        let solvent = base_paid <= (reserve_base as u128) + base_in && quote_paid <= (reserve_quote as u128) + quote_in;

        let ok = covered && capped && under_cap && filled && enough && fits && solvent;
        let mut nq = q;
        let mut nb = b;
        if ok {
            if o.buy_base {
                nq = shift(&q, 0, amount);
                nb = shift(&b, out, 0);
            } else {
                nb = shift(&b, 0, amount);
                nq = shift(&q, out, 0);
            }
            f.quote_in = quote_in as u64;
            f.quote_out = quote_paid as u64;
            f.base_in = base_in as u64;
            f.base_out = base_paid as u64;
        }
        let salt_q = ArcisRNG::gen_uniform::<u128>();
        let salt_b = ArcisRNG::gen_uniform::<u128>();
        let cq = commit_bal(&nq, salt_q);
        let cb = commit_bal(&nb, salt_b);
        (
            Mxe::get().from_arcis(Pack::new(nq)),
            Shared::new(owner_key).from_arcis(bal_opening(&nq, salt_q, ok)),
            Shared::new(agent_key).from_arcis(bal_view(&nq, ok)),
            Mxe::get().from_arcis(Pack::new(nb)),
            Shared::new(owner_key).from_arcis(bal_opening(&nb, salt_b, ok)),
            Shared::new(agent_key).from_arcis(bal_view(&nb, ok)),
            flow_in.owner.from_arcis(f),
            [cq, cb].reveal(),
        )
    }

    /// provide_v2 on hub balances and an LP position: the same prices, checks and refusals.
    #[instruction]
    pub fn provide_v5(
        stored_quote: Enc<Mxe, Pack<Bal>>,
        stored_base: Enc<Mxe, Pack<Bal>>,
        stored_shares: Enc<Mxe, Pack<Shares>>,
        order: Enc<Shared, LpOrder>,
        owner_key: ArcisX25519Pubkey,
        agent_key: ArcisX25519Pubkey,
        flow_in: Enc<Mxe, Flow>,
        st_quote: BalState,
        st_base: BalState,
        fresh_shares: bool,
        ask: u64,
        bid: u64,
        base_scale: u64,
        reserve_value: u64,
        total_shares: u64,
        max_in_quote: u64,
        max_in_base: u64,
        reserve_quote: u64,
        reserve_base: u64,
    ) -> (
        Enc<Mxe, Pack<Bal>>,
        Enc<Shared, Pack<BalOpening>>,
        Enc<Shared, Pack<BalView>>,
        Enc<Mxe, Pack<Bal>>,
        Enc<Shared, Pack<BalOpening>>,
        Enc<Shared, Pack<BalView>>,
        Enc<Mxe, Flow>,
        Enc<Mxe, Pack<Shares>>,
        Enc<Shared, Pack<SharesOpening>>,
        Enc<Shared, Pack<BalView>>,
        [[u8; 32]; 3],
    ) {
        let q = load_bal(stored_quote.to_arcis().unpack(), st_quote);
        let b = load_bal(stored_base.to_arcis().unpack(), st_base);
        let held = if fresh_shares { 0 } else { stored_shares.to_arcis().unpack().shares };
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
            if o.is_base { o.amount <= b.amount } else { o.amount <= q.amount }
        } else {
            o.amount <= held
        };
        // The delegate's caps bound the asset that moves: paid in when adding, paid out when removing.
        let moved = if o.add { amount } else { paid };
        let capped = if o.is_base { moved <= max_in_base as u128 } else { moved <= max_in_quote as u128 };
        let filled = o.amount == 0 || (if o.add { minted > 0 } else { paid > 0 });

        // Balances after the order, in u128.
        let new_shares = if o.add { (held as u128) + minted } else { (held as u128) - amount };
        let quote_after = if o.is_base {
            q.amount as u128
        } else if o.add {
            (q.amount as u128) - amount
        } else {
            (q.amount as u128) + paid
        };
        let base_after = if !o.is_base {
            b.amount as u128
        } else if o.add {
            (b.amount as u128) - amount
        } else {
            (b.amount as u128) + paid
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
        let mut nq = q;
        let mut nb = b;
        let mut ns = held;
        if ok {
            if o.add {
                if o.is_base {
                    nb = shift(&b, 0, amount);
                } else {
                    nq = shift(&q, 0, amount);
                }
            } else {
                if o.is_base {
                    nb = shift(&b, paid, 0);
                } else {
                    nq = shift(&q, paid, 0);
                }
            }
            ns = new_shares as u64;
            f.quote_in = quote_in as u64;
            f.quote_out = quote_paid as u64;
            f.base_in = base_in as u64;
            f.base_out = base_paid as u64;
            f.shares_minted = minted_total as u64;
            f.shares_burned = burned_total as u64;
        }
        let salt_q = ArcisRNG::gen_uniform::<u128>();
        let salt_b = ArcisRNG::gen_uniform::<u128>();
        let cq = commit_bal(&nq, salt_q);
        let cb = commit_bal(&nb, salt_b);
        let salt_s = ArcisRNG::gen_uniform::<u128>();
        let cs = commit_shares(ns, salt_s);
        (
            Mxe::get().from_arcis(Pack::new(nq)),
            Shared::new(owner_key).from_arcis(bal_opening(&nq, salt_q, ok)),
            Shared::new(agent_key).from_arcis(bal_view(&nq, ok)),
            Mxe::get().from_arcis(Pack::new(nb)),
            Shared::new(owner_key).from_arcis(bal_opening(&nb, salt_b, ok)),
            Shared::new(agent_key).from_arcis(bal_view(&nb, ok)),
            flow_in.owner.from_arcis(f),
            Mxe::get().from_arcis(Pack::new(Shares { shares: ns })),
            Shared::new(owner_key).from_arcis(Pack::new(SharesOpening { shares: ns, salt: salt_s, ok })),
            Shared::new(agent_key).from_arcis(Pack::new(BalView { amount: ns, ok })),
            [cq, cb, cs].reveal(),
        )
    }

    /// provide_amm_v4 on hub balances and an LP position: the same prices, checks and refusals.
    #[instruction]
    pub fn provide_amm_v5(
        stored_quote: Enc<Mxe, Pack<Bal>>,
        stored_base: Enc<Mxe, Pack<Bal>>,
        stored_shares: Enc<Mxe, Pack<Shares>>,
        order: Enc<Shared, AmmLpOrder>,
        owner_key: ArcisX25519Pubkey,
        agent_key: ArcisX25519Pubkey,
        flow_in: Enc<Mxe, Flow>,
        st_quote: BalState,
        st_base: BalState,
        fresh_shares: bool,
        reserve_quote: u64,
        reserve_base: u64,
        total_shares: u64,
        max_in_quote: u64,
        max_in_base: u64,
    ) -> (
        Enc<Mxe, Pack<Bal>>,
        Enc<Shared, Pack<BalOpening>>,
        Enc<Shared, Pack<BalView>>,
        Enc<Mxe, Pack<Bal>>,
        Enc<Shared, Pack<BalOpening>>,
        Enc<Shared, Pack<BalView>>,
        Enc<Mxe, Flow>,
        Enc<Mxe, Pack<Shares>>,
        Enc<Shared, Pack<SharesOpening>>,
        Enc<Shared, Pack<BalView>>,
        [[u8; 32]; 3],
    ) {
        let q = load_bal(stored_quote.to_arcis().unpack(), st_quote);
        let b = load_bal(stored_base.to_arcis().unpack(), st_base);
        let held = if fresh_shares { 0 } else { stored_shares.to_arcis().unpack().shares };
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
        let covered = if o.add { o.quote <= q.amount && o.base <= b.amount } else { o.shares <= held };
        // The delegate's caps bound what moves: taken in when adding, paid out when removing.
        let moved_q = if o.add { used_q } else { out_q };
        let moved_b = if o.add { used_b } else { out_b };
        let capped = moved_q <= max_in_quote as u128 && moved_b <= max_in_base as u128;
        let filled = noop || (if o.add { minted > 0 } else { out_q > 0 || out_b > 0 });

        let new_shares = if o.add { (held as u128) + minted } else { (held as u128) - burn };
        let quote_after = if o.add { (q.amount as u128) - used_q } else { (q.amount as u128) + out_q };
        let base_after = if o.add { (b.amount as u128) - used_b } else { (b.amount as u128) + out_b };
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
        let mut nq = q;
        let mut nb = b;
        let mut ns = held;
        if ok {
            if o.add {
                nq = shift(&q, 0, used_q);
                nb = shift(&b, 0, used_b);
            } else {
                nq = shift(&q, out_q, 0);
                nb = shift(&b, out_b, 0);
            }
            ns = new_shares as u64;
            f.quote_in = quote_in as u64;
            f.quote_out = quote_paid as u64;
            f.base_in = base_in as u64;
            f.base_out = base_paid as u64;
            f.shares_minted = minted_total as u64;
            f.shares_burned = burned_total as u64;
        }
        let salt_q = ArcisRNG::gen_uniform::<u128>();
        let salt_b = ArcisRNG::gen_uniform::<u128>();
        let cq = commit_bal(&nq, salt_q);
        let cb = commit_bal(&nb, salt_b);
        let salt_s = ArcisRNG::gen_uniform::<u128>();
        let cs = commit_shares(ns, salt_s);
        (
            Mxe::get().from_arcis(Pack::new(nq)),
            Shared::new(owner_key).from_arcis(bal_opening(&nq, salt_q, ok)),
            Shared::new(agent_key).from_arcis(bal_view(&nq, ok)),
            Mxe::get().from_arcis(Pack::new(nb)),
            Shared::new(owner_key).from_arcis(bal_opening(&nb, salt_b, ok)),
            Shared::new(agent_key).from_arcis(bal_view(&nb, ok)),
            flow_in.owner.from_arcis(f),
            Mxe::get().from_arcis(Pack::new(Shares { shares: ns })),
            Shared::new(owner_key).from_arcis(Pack::new(SharesOpening { shares: ns, salt: salt_s, ok })),
            Shared::new(agent_key).from_arcis(Pack::new(BalView { amount: ns, ok })),
            [cq, cb, cs].reveal(),
        )
    }

    // ---- private transfers (v6) -----------------------------------------------------------------
    //
    // A send debits the sender and leaves a sealed note; the recipient claims it from a group of notes, so
    // the chain shows neither the amount nor who was paid (README.md § Private transfers). Notes never
    // change once written: a claim shows a tag that only the note's secret gives, and each tag is used once.
    //
    // Both requests name the wallet that signs (`from`), sealed. Without it, anyone could register someone
    // else's x25519 key, send their ciphertexts again as their own, and read the answer off what is public:
    // `claim_v6`'s `ok`, or a withdrawal's after a send.
    // ---------------------------------------------------------------------------------------------

    /// How many notes a claim hides among.
    const GROUP: usize = 8;

    #[derive(Copy, Clone)]
    pub struct Note {
        pub amount: u64,
        /// The recipient's wallet, as two little-endian halves.
        pub to_lo: u128,
        pub to_hi: u128,
        pub secret: u128,
    }

    pub struct SendOrder {
        pub amount: u64,
        pub to_lo: u128,
        pub to_hi: u128,
        pub secret: u128,
        /// The first 16 bytes of the sender's wallet.
        pub from: u128,
    }

    pub struct ClaimOrder {
        /// Which of the group is the claimant's.
        pub index: u8,
        /// The first 16 bytes of the claimant's wallet.
        pub from: u128,
    }

    /// SHA3-256(amount ‖ to ‖ secret ‖ id), 64 bytes: what the recipient opens in exit mode.
    fn commit_note(n: &Note, id: u64) -> [u8; 32] {
        let mut msg = [0u8; 64];
        let a = n.amount.to_le_bytes();
        let d = id.to_le_bytes();
        let lo = n.to_lo.to_le_bytes();
        let hi = n.to_hi.to_le_bytes();
        let s = n.secret.to_le_bytes();
        for i in 0..8 {
            msg[i] = a[i];
            msg[56 + i] = d[i];
        }
        for i in 0..16 {
            msg[8 + i] = lo[i];
            msg[24 + i] = hi[i];
            msg[40 + i] = s[i];
        }
        SHA3_256::new().digest(&msg)
    }

    /// Debit the sender and write the note. One the balance doesn't cover still leaves a note, worth zero:
    /// refusing it in public would say something about the balance. The program only allows a send from a
    /// settled balance, so the hub holds every note's tokens.
    #[instruction]
    pub fn send_v6(
        stored: Enc<Mxe, Pack<Bal>>,
        order: Enc<Shared, SendOrder>,
        owner_key: ArcisX25519Pubkey,
        agent_key: ArcisX25519Pubkey,
        st: BalState,
        id: u64,
        from: u128,
    ) -> (Enc<Mxe, Pack<Bal>>, Enc<Shared, Pack<BalOpening>>, Enc<Shared, Pack<BalView>>, Enc<Mxe, Pack<Note>>, [[u8; 32]; 2]) {
        let mut b = load_bal(stored.to_arcis().unpack(), st);
        let o = order.to_arcis();
        let ok = o.from == from && o.amount <= b.amount;
        let sent = if ok { o.amount } else { 0 };
        b.amount = b.amount - sent;
        let note = Note { amount: sent, to_lo: o.to_lo, to_hi: o.to_hi, secret: o.secret };
        let salt = ArcisRNG::gen_uniform::<u128>();
        let cb = commit_bal(&b, salt);
        let cn = commit_note(&note, id);
        (
            Mxe::get().from_arcis(Pack::new(b)),
            Shared::new(owner_key).from_arcis(bal_opening(&b, salt, ok)),
            Shared::new(agent_key).from_arcis(bal_view(&b, ok)),
            Mxe::get().from_arcis(Pack::new(note)),
            [cb, cn].reveal(),
        )
    }

    /// Credit one note of the group, without showing which. `tag` is SHA3-256(id ‖ secret) of that note; the
    /// program lets each be used once. The id is in it so that two notes with the same secret both count.
    #[instruction]
    pub fn claim_v6(
        stored: Enc<Mxe, Pack<Bal>>,
        order: Enc<Shared, ClaimOrder>,
        owner_key: ArcisX25519Pubkey,
        agent_key: ArcisX25519Pubkey,
        st: BalState,
        to_lo: u128,
        to_hi: u128,
        tag: [u8; 32],
        ids: [u64; GROUP],
        notes: [Enc<Mxe, Pack<Note>>; GROUP],
    ) -> (Enc<Mxe, Pack<Bal>>, Enc<Shared, Pack<BalOpening>>, Enc<Shared, Pack<BalView>>, [u8; 32], bool) {
        let mut b = load_bal(stored.to_arcis().unpack(), st);
        let o = order.to_arcis();
        let mut note = Note { amount: 0, to_lo: 0, to_hi: 0, secret: 0 };
        let mut id = 0u64;
        let mut found = false;
        for i in 0..GROUP {
            let n = notes[i].to_arcis().unpack();
            if o.index == i as u8 {
                note = n;
                id = ids[i];
                found = true;
            }
        }
        let expected = commit_shares(id, note.secret);
        let mut ok = found && o.from == to_lo && note.to_lo == to_lo && note.to_hi == to_hi;
        for i in 0..32 {
            ok = ok && expected[i] == tag[i];
        }
        if ok {
            // Can't overflow: every note is backed by tokens in the hub.
            b.amount = b.amount + note.amount;
        }
        let salt = ArcisRNG::gen_uniform::<u128>();
        let c = commit_bal(&b, salt);
        (
            Mxe::get().from_arcis(Pack::new(b)),
            Shared::new(owner_key).from_arcis(bal_opening(&b, salt, ok)),
            Shared::new(agent_key).from_arcis(bal_view(&b, ok)),
            c.reveal(),
            ok.reveal(),
        )
    }
}
