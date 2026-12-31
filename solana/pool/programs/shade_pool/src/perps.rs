// Perps on an oracle pool: leveraged SOL, BTC and ETH positions, margined in USDC, isolated, against the
// same reserve that fills swaps. The spec is packages/shared/src/perps.ts; the circuits (perp_v5,
// liquidate_v5, collect_v5, settle_epoch_v3) check every order against it, and this file mirrors the public half:
// quotes, epoch limits, borrow indexes, what the reserve owes traders, and exit mode. Both read the
// golden vectors in tests/fixtures/perp-vectors.txt.
//
// Margin comes from the owner's hub balances (hub.rs), so perps run only on a pool that is on the hub. An
// open or added collateral leaves a balance, a close returns to them, all settled with the pool's epoch.
// Two results go to the position's own account instead, as a payout that `collect` moves to the balances
// once the epoch has settled: a liquidation, which must never wait for anything the owner controls, and a
// close made while a balance is still settling in another pool.
//
// A pool runs perps once `init_perps` has created its `PerpBook`. `Pool` keeps its layout, so pools made
// before this keep loading. Every instruction that values or pays out the reserve also
// takes the book's address: a PDA, so a caller can't leave it out, and an empty account when the pool has
// no perps, which then behaves exactly as before.
//
// Inside an epoch, swaps, withdrawals and opens can't see each other. `epoch_limits` splits the reserve
// at each settle so they can never together take what traders are owed.
use super::*;

pub const PERP_BOOK_SEED: &[u8] = b"perp_book";
pub const PERP_LEDGER_SEED: &[u8] = b"perp";
/// Market 0 is the pool's own base asset. Changing the count means new circuits.
pub const MARKETS: usize = 3;
/// Isolated positions an owner may hold at once, each in its own account.
pub const PERP_SLOTS: u8 = 3;
/// Position sizes are 1e-9 coins in every market. For SOL that is lamports.
pub const SIZE_SCALE: u128 = 1_000_000_000;
pub const BORROW_INDEX_SCALE: u128 = 1_000_000_000;
/// How long a new keeper waits, so owners can close before a new party can read their positions.
#[cfg(not(feature = "localnet"))]
pub const KEEPER_DELAY_SECS: i64 = 86_400;
#[cfg(feature = "localnet")]
pub const KEEPER_DELAY_SECS: i64 = 3;

/// How long LPs get to leave before perps start, when users already hold shares.
#[cfg(not(feature = "localnet"))]
pub const START_NOTICE_SECS: i64 = 86_400;
#[cfg(feature = "localnet")]
pub const START_NOTICE_SECS: i64 = 3;

/// How long a change to the parameters is public before it applies, so traders can close and LPs can leave.
#[cfg(not(feature = "localnet"))]
pub const PARAMS_DELAY_SECS: i64 = 86_400;
#[cfg(feature = "localnet")]
pub const PARAMS_DELAY_SECS: i64 = 3;

/// The least `stall_slots` and `lp_exit_delay_slots` of a pool: about a day. New pools with less are refused,
/// and an older pool is raised to it when it moves to the hub. Exit mode is one-way and freezes open
/// positions, so a short outage of the cluster must not be enough for it, and owners need time to claim what
/// is theirs before the LPs may take what is left.
#[cfg(not(feature = "localnet"))]
pub const MIN_STALL_SLOTS: u64 = 216_000;
#[cfg(feature = "localnet")]
pub const MIN_STALL_SLOTS: u64 = 20;

/// The feeds markets 1 and 2 must price from on a Pyth pool: BTC/USD and ETH/USD.
pub const PINNED_FEEDS: [[u8; 32]; MARKETS - 1] = [
    [0xe6, 0x2d, 0xf6, 0xc8, 0xb4, 0xa8, 0x5f, 0xe1, 0xa6, 0x7d, 0xb4, 0x4d, 0xc1, 0x2d, 0xe5, 0xdb, 0x33, 0x0f, 0x7a, 0xc6, 0x6b, 0x72, 0xdc, 0x65, 0x8a, 0xfe, 0xdf, 0x0f, 0x4a, 0x41, 0x5b, 0x43],
    [0xff, 0x61, 0x49, 0x1a, 0x93, 0x11, 0x12, 0xdd, 0xf1, 0xbd, 0x81, 0x47, 0xcd, 0x1b, 0x64, 0x13, 0x75, 0xf7, 0x9f, 0x58, 0x25, 0x12, 0x6d, 0x66, 0x54, 0x80, 0x87, 0x46, 0x34, 0xfd, 0x0a, 0xce],
];

/// The most positions of the minimum size that the caps may allow on one side of all markets together.
/// Liquidations run one at a time, about 3 s each, and one price move can put a whole side under water: with
/// 100, the worst moment since 2020 left up to 3.5% of their value uncovered; with 500, up to 11% (perps-sim.ts).
pub const MAX_SIDE_POSITIONS: u128 = 100;

/// Ceiling on `PerpParams::max_price_age_secs`. An old price is a free option for whoever trades on it.
#[cfg(not(feature = "localnet"))]
const MAX_PRICE_AGE_SECS: u64 = 300;
#[cfg(feature = "localnet")]
const MAX_PRICE_AGE_SECS: u64 = 86_400;

/// Liquidations accept a confidence this many times wider than trades do. A volatile market widens it, and
/// that is when positions must still be closed.
const LIQ_CONF_X: u64 = 4;

const POS_LEN: u32 = 16 + 32 * 2;
const BOOK_LEN: u32 = 16 + 32 * 6;
const BPS128: u128 = BPS as u128;

// ---- parameters ----------------------------------------------------------------------------------

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, InitSpace)]
pub struct PerpMarketParams {
    /// Pyth feed id. Market 0's must be the pool's own.
    pub feed_id: [u8; 32],
    /// Refuse to trade on a price whose confidence interval is wider than this, in bps.
    pub max_conf_bps: u16,
    /// Charged each side of the mid, on top of `PerpParams::k_conf_bps` of the confidence.
    pub spread_bps: u16,
    pub max_leverage_x100: u16,
    pub maint_margin_bps: u16,
    /// Ceiling on each side's total entry value, in quote base units. 0 takes no new positions.
    pub max_side_value: u64,
}

/// Mirrors perps.ts `PerpParams`. Changed by `set_perp_params`, after `PARAMS_DELAY_SECS`.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, InitSpace)]
pub struct PerpParams {
    pub open_close_fee_bps: u16,
    pub liq_fee_bps: u16,
    pub max_utilization_bps: u16,
    pub add_buffer_bps: u16,
    pub borrow_base_bps_per_hour: u16,
    pub borrow_slope_bps_per_hour: u16,
    pub max_profit_x100: u16,
    pub k_conf_bps: u16,
    /// Orders and liquidations need every market's price at most this old.
    pub max_price_age_secs: u64,
    /// Anyone but the keeper may check a position for liquidation at most once per this many slots.
    pub liq_cooldown_slots: u64,
    /// The smallest entry value a position may open with. With the caps, it limits how many can exist.
    pub min_value: u64,
    pub markets: [PerpMarketParams; MARKETS],
}

impl PerpParams {
    /// perps.ts `checkPerpParams`, plus what only the program knows.
    pub fn check(&self) -> Result<()> {
        require!((self.open_close_fee_bps as u64) < BPS && (self.liq_fee_bps as u64) < BPS, PoolError::BadParams);
        require!(self.max_utilization_bps > 0 && self.max_utilization_bps as u64 + self.add_buffer_bps as u64 <= BPS, PoolError::BadParams);
        require!(self.max_profit_x100 > 0, PoolError::BadParams);
        require!((self.borrow_base_bps_per_hour as u64 + self.borrow_slope_bps_per_hour as u64) < BPS, PoolError::BadParams);
        require!(self.max_price_age_secs > 0 && self.max_price_age_secs <= MAX_PRICE_AGE_SECS && self.liq_cooldown_slots > 0, PoolError::BadParams);
        let caps: u128 = self.markets.iter().map(|m| m.max_side_value as u128).sum();
        require!(self.min_value > 0 && caps / self.min_value as u128 <= MAX_SIDE_POSITIONS, PoolError::BadParams);
        for m in &self.markets {
            require!(m.max_leverage_x100 >= 100 && m.max_leverage_x100 <= 1_000, PoolError::BadParams);
            let widest = self.widen_bps(m, m.max_conf_bps);
            require!(widest < BPS / 10, PoolError::BadParams);
            // A position opened at max leverage must not be liquidatable on the spot.
            let equity = (BPS * 100 / m.max_leverage_x100 as u64) as i64 - self.open_close_fee_bps as i64 - widest as i64;
            require!(m.maint_margin_bps > 0 && (m.maint_margin_bps as i64) < equity, PoolError::BadParams);
        }
        Ok(())
    }

    /// Whether a pool with positions open may move to `next`. Not when a feed differs: a position would be
    /// closed at another coin's price. Nor the profit cap: each position's maximum profit was locked under it.
    pub fn check_change(&self, next: &PerpParams) -> Result<()> {
        next.check()?;
        let feeds = |p: &PerpParams| p.markets.map(|m| m.feed_id);
        require!(feeds(self) == feeds(next) && self.max_profit_x100 == next.max_profit_x100, PoolError::FixedParam);
        Ok(())
    }

    fn widen_bps(&self, m: &PerpMarketParams, conf_bps: u16) -> u64 {
        m.spread_bps as u64 + self.k_conf_bps as u64 * conf_bps as u64 / BPS
    }

    /// perps.ts `perpQuote`: (ask rounded up, bid rounded down).
    pub fn quote(&self, market: usize, mid: u64, conf_bps: u16) -> Result<(u64, u64)> {
        let w = self.widen_bps(&self.markets[market], conf_bps) as u128;
        let mid = mid as u128;
        let ask = u64::try_from((mid * (BPS128 + w)).div_ceil(BPS128)).map_err(|_| PoolError::Overflow)?;
        let bid = (mid * BPS128.saturating_sub(w) / BPS128) as u64;
        require!(bid > 0, PoolError::BadPrice);
        Ok((ask, bid))
    }

    fn max_profit(&self, value: u128) -> u128 {
        value * self.max_profit_x100 as u128 / 100
    }
}

// ---- state ---------------------------------------------------------------------------------------

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, InitSpace)]
pub struct PerpPrice {
    /// Quote base units per whole coin.
    pub price: u64,
    pub conf_bps: u16,
    pub publish_time: i64,
}

/// One market's totals, as the last settle revealed them. The circuit returns these six per market, in
/// this order.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, InitSpace)]
pub struct OpenInterest {
    pub long_size: u64,
    pub long_value: u64,
    pub long_collateral: u64,
    pub short_size: u64,
    pub short_value: u64,
    pub short_collateral: u64,
}

impl OpenInterest {
    fn is_empty(&self) -> bool {
        self.long_size == 0 && self.short_size == 0
    }
}

#[account]
#[derive(InitSpace)]
#[cfg_attr(test, derive(Default))]
pub struct PerpBook {
    // Must stay first: ENC_OFFSET points at these two fields.
    pub book_nonce: u128,
    /// Enc<Mxe, Pack<[OpenInterest; 3]>>: every market's live totals.
    pub book: [[u8; 32]; 6],
    pub pool: Pubkey,
    /// The encrypted book exists. The first order writes it, alone: two first orders in flight would each
    /// start from an empty book, and the second would erase the first.
    pub seeded: bool,
    pub seeding_since: u64,
    /// The keeper reads every position (sealed to `keeper_x25519`) and may liquidate at any time. Anyone
    /// else may too, under `liq_cooldown_slots`.
    pub keeper: Pubkey,
    pub keeper_x25519: [u8; 32],
    pub next_keeper: Pubkey,
    pub next_keeper_x25519: [u8; 32],
    /// Unix seconds from which `apply_keeper` works; 0 when no change is waiting.
    pub next_keeper_at: i64,
    pub params: PerpParams,
    /// Unix seconds from which orders are taken (`START_NOTICE_SECS`). Until then nothing is held back.
    pub starts_at: i64,
    /// Markets 1 and 2. Market 0 trades at the pool's own price; entry 0 is only for liquidations, when the
    /// pool refuses a newer price for its wide confidence.
    pub prices: [PerpPrice; MARKETS],
    /// Cumulative borrow owed per unit of value, × BORROW_INDEX_SCALE, as of `accrued_at`. One per
    /// backing asset, since each has its own utilization.
    pub index_quote: u64,
    pub index_base: u64,
    pub accrued_at: i64,
    pub util_quote_bps: u16,
    pub util_base_bps: u16,
    /// Fixed at each settle from the revealed book: opens are refused past `open_cap_quote`, and swaps and
    /// withdrawals must leave the two holds in the reserve.
    pub open_cap_quote: u64,
    pub hold_quote: u64,
    pub hold_base: u64,
    pub revealed: [OpenInterest; MARKETS],
    /// No new positions. Closing, adding collateral, liquidating and settling go on.
    pub paused: bool,
    pub next_params: PerpParams,
    /// Unix seconds from which `apply_perp_params` works; 0 when no change is waiting.
    pub next_params_at: i64,
    pub bump: u8,
}

/// One isolated position: `[PERP_LEDGER_SEED, pool, owner, slot]`. Its existence is public; whether it holds
/// anything, and in which market, is not.
///
/// A payout waiting here is a position of size 0 with `is_long` set, its quote in `collateral` and its base
/// in `entry` (the circuits' `payout_slot`).
#[account]
#[derive(InitSpace)]
#[cfg_attr(test, derive(Default))]
pub struct PerpLedger {
    // Must stay first: ENC_OFFSET points at these two fields.
    pub pos_nonce: u128,
    /// Enc<Mxe, Pack<Position>>.
    pub pos: [[u8; 32]; 2],
    /// Enc<Shared, PositionOpening> (market, is_long, size, entry, collateral, borrow_idx, salt, ok) for
    /// the owner's x25519 key.
    pub opening_nonce: u128,
    pub opening: [[u8; 32]; 8],
    /// Enc<Shared, Pack<Position>> for `keeper_key`.
    pub keeper_nonce: u128,
    pub keeper_copy: [[u8; 32]; 2],
    pub keeper_key: [u8; 32],
    pub commitment: [u8; 32],
    pub pool: Pubkey,
    pub owner: Pubkey,
    /// The owner's `Holder`.
    pub holder: Pubkey,
    pub slot: u8,
    /// An order has landed here since the last payout was collected, so `pos` is readable.
    pub used: bool,
    /// The epoch of the last change. Later than `Pool::epoch` means the revealed book doesn't show it yet.
    pub epoch: u64,
    /// Slot the in-flight liquidation was queued at; 0 when none is.
    pub liquidating_since: u64,
    pub last_check_slot: u64,
    /// The order in flight may not change the balances, because one was settling in another pool.
    pub to_slot: bool,
    /// `pos` is a payout, not a position. Its tokens are in the hub once `Pool::epoch` reaches `payout_epoch`.
    pub payout_pending: bool,
    pub payout_epoch: u64,
    /// Exit mode: the position or its payout has been paid.
    pub exited: bool,
    pub bump: u8,
}

impl PerpLedger {
    /// Money for the owner was left here, by a liquidation or a close, in the epoch after `epoch`.
    fn hold_payout(&mut self, epoch: u64) {
        self.payout_pending = true;
        self.payout_epoch = epoch + 1;
    }

    /// Whether the payout's tokens have reached the hub.
    fn payout_settled(&self, epoch: u64) -> Result<bool> {
        require!(self.payout_pending && !self.exited, PoolError::NoPayout);
        Ok(epoch >= self.payout_epoch)
    }

    /// The balances have the payout: the slot is free, and the next order ignores what it holds.
    fn collected(&mut self) {
        self.payout_pending = false;
        self.used = false;
    }

    /// Who may be charged, and for what: an order or a liquidation needs a slot that holds no payout.
    fn require_no_payout(&self) -> Result<()> {
        require!(!self.payout_pending, PoolError::PayoutPending);
        Ok(())
    }
}

/// perps.ts `bookTotals`.
#[derive(Debug, PartialEq, Eq)]
pub struct BookTotals {
    pub collateral: u128,
    pub locked_quote: u128,
    pub locked_base: u128,
}

fn value_down(size: u64, price: u64) -> i128 {
    (size as u128 * price as u128 / SIZE_SCALE) as i128
}
fn value_up(size: u64, price: u64) -> i128 {
    (size as u128 * price as u128).div_ceil(SIZE_SCALE) as i128
}
/// Used where an error would stop a settle: a total this large only ever makes the pool more careful.
fn cap64(v: u128) -> u64 {
    u64::try_from(v).unwrap_or(u64::MAX)
}
fn utilization_bps(locked: u128, available: u128) -> u16 {
    if available == 0 {
        return if locked == 0 { 0 } else { BPS as u16 };
    }
    (locked * BPS128 / available).min(BPS128) as u16
}

impl PerpBook {
    pub fn totals(&self) -> BookTotals {
        let (mut collateral, mut backed, mut locked_base) = (0u128, 0u128, 0u128);
        for (i, oi) in self.revealed.iter().enumerate() {
            collateral += oi.long_collateral as u128 + oi.short_collateral as u128;
            backed += oi.short_value as u128;
            if i == 0 {
                locked_base += oi.long_size as u128;
            } else {
                backed += oi.long_value as u128;
            }
        }
        BookTotals { collateral, locked_quote: self.params.max_profit(backed), locked_base }
    }

    /// Both borrow indexes at `now_ts` (perps.ts `advanceBorrowIndex`).
    pub fn indexes(&self, now_ts: i64) -> (u64, u64) {
        let secs = now_ts.saturating_sub(self.accrued_at).max(0) as u128;
        let step = |index: u64, util: u16| {
            let rate = self.params.borrow_base_bps_per_hour as u128 * BPS128 + self.params.borrow_slope_bps_per_hour as u128 * util as u128;
            cap64(index as u128 + rate * secs * BORROW_INDEX_SCALE / (BPS128 * BPS128 * 3_600))
        };
        (step(self.index_quote, self.util_quote_bps), step(self.index_base, self.util_base_bps))
    }

    /// Bring the indexes to `now_ts` at the utilization so far, then set utilization and limits from the
    /// reserve and the revealed book (perps.ts `epochLimits`). Only right when the revealed book is the
    /// live one: at a settle, or between epochs.
    pub fn refresh(&mut self, reserve_quote: u64, reserve_base: u64, now_ts: i64) {
        self.accrue(now_ts);
        let t = self.totals();
        if now_ts < self.starts_at {
            // LPs may still leave with everything.
            (self.open_cap_quote, self.hold_quote, self.hold_base) = (0, 0, 0);
            return;
        }
        let (rq, rb) = (reserve_quote as u128, reserve_base as u128);
        let free = rq.saturating_sub(t.collateral);
        let util = self.params.max_utilization_bps as u128;
        let open_cap = t.collateral + free * util / BPS128;
        let held = (t.collateral + t.locked_quote).max(open_cap) + free * self.params.add_buffer_bps as u128 / BPS128;
        self.open_cap_quote = cap64(open_cap);
        self.hold_quote = held.min(rq) as u64;
        self.hold_base = t.locked_base.max(rb * util / BPS128).min(rb) as u64;
        self.util_quote_bps = utilization_bps(t.locked_quote, free);
        self.util_base_bps = utilization_bps(t.locked_base, rb);
    }

    /// The open interest caps the circuit gets. An order's kind is hidden, so the program can't refuse opens
    /// itself while paused: a cap of 0 makes the circuit do it, and closes and collateral don't read the caps.
    pub fn open_caps(&self) -> [u64; MARKETS] {
        self.params.markets.map(|m| if self.paused { 0 } else { m.max_side_value })
    }

    /// Switch to the waiting parameters. Borrow so far is charged at the old rate.
    pub fn apply_params(&mut self, now_ts: i64) -> Result<()> {
        require!(self.next_params_at != 0 && now_ts >= self.next_params_at, PoolError::ParamsNotReady);
        self.accrue(now_ts);
        self.params = self.next_params;
        self.next_params = PerpParams::default();
        self.next_params_at = 0;
        Ok(())
    }

    /// Store what a settle revealed and start the next epoch from it. Returns what the reserve now owes
    /// traders, at the prices stored.
    pub fn land_settle(&mut self, pool: &Pool, totals: &[u64; 6 * MARKETS], reserve_quote: u64, reserve_base: u64, now_ts: i64) -> u64 {
        self.accrue(now_ts);
        for (oi, t) in self.revealed.iter_mut().zip(totals.chunks_exact(6)) {
            *oi = OpenInterest { long_size: t[0], long_value: t[1], long_collateral: t[2], short_size: t[3], short_value: t[4], short_collateral: t[5] };
        }
        self.refresh(reserve_quote, reserve_base, now_ts);
        self.owed(&self.mids(pool))
    }

    pub fn accrue(&mut self, now_ts: i64) {
        (self.index_quote, self.index_base) = self.indexes(now_ts);
        self.accrued_at = self.accrued_at.max(now_ts);
    }

    fn mids(&self, pool: &Pool) -> [u64; MARKETS] {
        [pool.price, self.prices[1].price, self.prices[2].price]
    }

    fn price_of(&self, pool: &Pool, market: usize) -> PerpPrice {
        if market == 0 {
            PerpPrice { price: pool.price, conf_bps: pool.conf_bps, publish_time: pool.price_publish_time }
        } else {
            self.prices[market]
        }
    }

    /// Refuses unless this market's price is fresh and its confidence is inside the ceiling.
    fn fresh(&self, pool: &Pool, market: usize, now_ts: i64) -> Result<PerpPrice> {
        let p = self.price_of(pool, market);
        require!(p.price > 0 && price_is_fresh(now_ts, p.publish_time, self.params.max_price_age_secs), PoolError::StalePrice);
        require!(p.conf_bps <= self.params.markets[market].max_conf_bps, PoolError::WideConfidence);
        Ok(p)
    }

    /// Every market's ask and bid. All must be fresh: which one an order needs is hidden.
    pub fn quotes(&self, pool: &Pool, now_ts: i64) -> Result<([u64; MARKETS], [u64; MARKETS])> {
        let (mut ask, mut bid) = ([0; MARKETS], [0; MARKETS]);
        for i in 0..MARKETS {
            let p = self.fresh(pool, i, now_ts)?;
            (ask[i], bid[i]) = self.params.quote(i, p.price, p.conf_bps)?;
        }
        Ok((ask, bid))
    }

    /// Whether every market has a recent price, however wide its confidence.
    fn all_fresh(&self, pool: &Pool, now_ts: i64) -> bool {
        (0..MARKETS).all(|i| {
            let p = self.price_of(pool, i);
            p.price > 0 && price_is_fresh(now_ts, p.publish_time, self.params.max_price_age_secs)
        })
    }

    /// The mids a liquidation checks at: as fresh as a trade's, but with `LIQ_CONF_X` times the confidence.
    pub fn liquidation_mids(&self, pool: &Pool, now_ts: i64) -> Result<[u64; MARKETS]> {
        let mut mids = [0; MARKETS];
        for (i, mid) in mids.iter_mut().enumerate() {
            let mut p = self.price_of(pool, i);
            if i == 0 && self.prices[0].publish_time > p.publish_time {
                p = self.prices[0];
            }
            require!(p.price > 0 && price_is_fresh(now_ts, p.publish_time, self.params.max_price_age_secs), PoolError::StalePrice);
            require!(p.conf_bps as u64 <= self.params.markets[i].max_conf_bps as u64 * LIQ_CONF_X, PoolError::WideConfidence);
            *mid = p.price;
        }
        Ok(mids)
    }

    /// What the reserve owes traders at `mids`, in quote (perps.ts `traderLiability`).
    pub fn owed(&self, mids: &[u64; MARKETS]) -> u64 {
        let mut sum = 0u128;
        for (i, oi) in self.revealed.iter().enumerate() {
            let (long, short) = self.side_pnl(i, oi, mids[i]);
            sum += (oi.long_collateral as i128 + long).max(0) as u128 + (oi.short_collateral as i128 + short).max(0) as u128;
        }
        cap64(sum)
    }

    /// The same, split by the asset it is paid in: (quote, base). Mirrors perps.ts `exitOwed`.
    pub fn owed_by_asset(&self, mids: &[u64; MARKETS]) -> (u64, u64) {
        let (mut quote, mut base) = (0u128, 0u128);
        for (i, oi) in self.revealed.iter().enumerate() {
            let (long, short) = self.side_pnl(i, oi, mids[i]);
            let in_quote = if i == 0 { long.min(0) } else { long };
            quote += (oi.long_collateral as i128 + in_quote).max(0) as u128 + (oi.short_collateral as i128 + short).max(0) as u128;
            if i == 0 && long > 0 && mids[0] > 0 {
                base += (long as u128 * SIZE_SCALE).div_ceil(mids[0] as u128);
            }
        }
        (cap64(quote), cap64(base))
    }

    /// Each side's PnL at `mid`, capped at the profit it locked. A base-backed long has no cap.
    fn side_pnl(&self, market: usize, oi: &OpenInterest, mid: u64) -> (i128, i128) {
        let cap = |v: u64| self.params.max_profit(v as u128) as i128;
        let long = value_down(oi.long_size, mid) - oi.long_value as i128;
        let short = oi.short_value as i128 - value_up(oi.short_size, mid);
        (if market == 0 { long } else { long.min(cap(oi.long_value)) }, short.min(cap(oi.short_value)))
    }

    /// What an exit-mode close pays: (quote, base), at the frozen prices and indexes. Mirrors perps.ts
    /// `exitPayout`.
    pub fn exit_payout(&self, pos: &Position, mids: &[u64; MARKETS]) -> Result<(u64, u64)> {
        let market = pos.market as usize;
        require!(market < MARKETS && mids[market] > 0, PoolError::BadPrice);
        let mid = mids[market];
        let base_backed = pos.is_long && market == 0;
        let entry = value_down(pos.size, pos.entry_price);
        let pnl = if pos.is_long { value_down(pos.size, mid) - entry } else { entry - value_up(pos.size, mid) };
        let pnl = if base_backed { pnl } else { pnl.min(self.params.max_profit(entry as u128) as i128) };
        let index = if base_backed { self.index_base } else { self.index_quote };
        let borrow = (entry as u128 * index.saturating_sub(pos.borrow_index) as u128).div_ceil(BORROW_INDEX_SCALE);
        let fee = (value_down(pos.size, mid) as u128 * self.params.open_close_fee_bps as u128).div_ceil(BPS128);
        let gain = pnl.max(0) as u128;
        let charges = borrow + fee + (-pnl).max(0) as u128;
        let collateral = pos.collateral as u128;
        if !base_backed {
            return Ok((cap64((collateral + gain).saturating_sub(charges)), 0));
        }
        let gain_left = gain.saturating_sub(charges.saturating_sub(collateral)).min(u64::MAX as u128);
        Ok((cap64(collateral.saturating_sub(charges)), cap64(gain_left * SIZE_SCALE / mid as u128)))
    }

    /// Take a paid-out position off the revealed book, so LP redemptions no longer keep its money back.
    fn remove(&mut self, pos: &Position) {
        let value = value_down(pos.size, pos.entry_price) as u64;
        let oi = &mut self.revealed[pos.market as usize];
        let (size, entry, collateral) = if pos.is_long {
            (&mut oi.long_size, &mut oi.long_value, &mut oi.long_collateral)
        } else {
            (&mut oi.short_size, &mut oi.short_value, &mut oi.short_collateral)
        };
        *size = size.saturating_sub(pos.size);
        *entry = entry.saturating_sub(value);
        *collateral = collateral.saturating_sub(pos.collateral);
    }
}

/// A position as its owner opens it in exit mode.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy)]
pub struct Position {
    pub market: u8,
    pub is_long: bool,
    pub size: u64,
    pub entry_price: u64,
    pub collateral: u64,
    pub borrow_index: u64,
}

/// SHA3-256 of the same 50 bytes the circuits hash (perps.ts `positionCommitment`).
pub fn position_commitment(p: &Position, salt: u128) -> [u8; 32] {
    let mut msg = [0u8; 50];
    msg[0] = p.market;
    msg[1] = p.is_long as u8;
    for (i, v) in [p.size, p.entry_price, p.collateral, p.borrow_index].into_iter().enumerate() {
        msg[2 + 8 * i..10 + 8 * i].copy_from_slice(&v.to_le_bytes());
    }
    msg[34..].copy_from_slice(&salt.to_le_bytes());
    Sha3_256::digest(msg).into()
}

// ---- what the rest of the pool may not touch -----------------------------------------------------

/// The perps side of the reserve, for the instructions that share it. All zero for a pool without perps.
#[derive(Default, Clone, Copy)]
pub struct PerpView {
    /// Owed to traders, in quote: the LPs' value is the reserve less this.
    pub owed: u64,
    /// What must stay in the reserve.
    pub hold_quote: u64,
    pub hold_base: u64,
}

impl PerpView {
    /// How much of a reserve balance swaps and withdrawals may use.
    pub fn free(&self, is_base: bool, reserve: u64) -> u64 {
        reserve.saturating_sub(if is_base { self.hold_base } else { self.hold_quote })
    }
}

/// `init_perps` and `migrate_pool_to_hub`: lift both exit periods to `MIN_STALL_SLOTS`. Never shortens one.
/// Raising both to the same floor keeps the exit delay at least as long as the stall period, as `init_pool`
/// requires.
pub fn raise_exit_periods(pool: &mut Pool) {
    pool.stall_slots = pool.stall_slots.max(MIN_STALL_SLOTS);
    pool.lp_exit_delay_slots = pool.lp_exit_delay_slots.max(MIN_STALL_SLOTS);
}

/// The pool's book, or `None` when `init_perps` never ran. `ai` must be the pool's book PDA (every caller
/// constrains it by seeds), so a missing book can't be faked.
#[inline(never)]
pub fn read_book(ai: &AccountInfo) -> Result<Option<Box<PerpBook>>> {
    if *ai.owner != crate::ID {
        return Ok(None);
    }
    let d = ai.try_borrow_data()?;
    Ok(Some(Box::new(PerpBook::try_deserialize(&mut &d[..])?)))
}

#[inline(never)]
fn write_book(ai: &AccountInfo, book: &PerpBook) -> Result<()> {
    let mut d = ai.try_borrow_mut_data()?;
    book.try_serialize(&mut &mut d[..])
}

/// The holds only: enough for a swap.
#[inline(never)]
pub fn holds(ai: &AccountInfo) -> Result<PerpView> {
    Ok(read_book(ai)?.map(|b| PerpView { owed: 0, hold_quote: b.hold_quote, hold_base: b.hold_base }).unwrap_or_default())
}

/// The holds and what traders are owed now. Needs a fresh price in every market that has open interest,
/// since shares are bought and sold on the result.
#[inline(never)]
pub fn valued(ai: &AccountInfo, pool: &Pool, now_ts: i64) -> Result<PerpView> {
    let Some(b) = read_book(ai)? else { return Ok(PerpView::default()) };
    for (i, oi) in b.revealed.iter().enumerate() {
        if !oi.is_empty() {
            b.fresh(pool, i, now_ts)?;
        }
    }
    Ok(PerpView { owed: b.owed(&b.mids(pool)), hold_quote: b.hold_quote, hold_base: b.hold_base })
}

/// Exit mode, before shares are redeemed: fix the LPs' value at the first redemption, less what open
/// positions are owed at the frozen prices, and return what must stay behind for them.
///
/// That keeps too much when a position was closed, or paid here, in the epoch that never settled: the
/// revealed book still lists it. So after a second `lp_exit_delay_slots`, everything left is the shares'.
#[inline(never)]
pub fn exit_valued(ai: &AccountInfo, pool: &mut Pool, reserve_base: u64, reserve_quote: u64, slot: u64) -> Result<PerpView> {
    let Some(b) = read_book(ai)? else {
        pool.freeze_exit_nav_less(reserve_base, reserve_quote, 0)?;
        return Ok(PerpView::default());
    };
    if slot >= pool.exit_mode_slot.saturating_add(pool.lp_exit_delay_slots.saturating_mul(2)) {
        pool.freeze_exit_nav_less(reserve_base, reserve_quote, 0)?;
        pool.exit_reserve_value = pool.reserve_value(reserve_base, reserve_quote, pool.exit_price)?;
        return Ok(PerpView::default());
    }
    let mids = b.mids(pool);
    let owed = b.owed(&mids);
    pool.freeze_exit_nav_less(reserve_base, reserve_quote, owed)?;
    let (hold_quote, hold_base) = b.owed_by_asset(&mids);
    Ok(PerpView { owed, hold_quote, hold_base })
}

/// After protocol liquidity moved between epochs. Inside one, the next settle does it: the revealed book
/// isn't the live one then.
#[inline(never)]
pub fn refresh_limits(ai: &AccountInfo, pool: &Pool, reserve_base: u64, reserve_quote: u64, now_ts: i64) -> Result<()> {
    if !pool.between_epochs() {
        return Ok(());
    }
    let Some(mut b) = read_book(ai)? else { return Ok(()) };
    b.refresh(reserve_quote, reserve_base, now_ts);
    write_book(ai, &b)
}

/// Entering exit mode: borrow stops here. Prices freeze too, since no refresh works in exit mode: so
/// every one must be fresh, or whoever enters could pick an old one to be paid at. `overdue` waives that, so
/// a dead oracle can't keep everyone's money in.
#[inline(never)]
pub fn freeze(ai: &AccountInfo, pool: &Pool, now_ts: i64, overdue: bool) -> Result<()> {
    let Some(mut b) = read_book(ai)? else { return Ok(()) };
    require!(overdue || b.all_fresh(pool, now_ts), PoolError::StalePrice);
    b.accrue(now_ts);
    write_book(ai, &b)
}

// ---- circuit results -----------------------------------------------------------------------------

// perp_v5 returns about 1.5 KB. Arcium's typed `verify_output` copies that past Solana's
// 4 KB stack frame, so the verified bytes are read field by field into the accounts instead.

#[inline(never)]
fn take<const N: usize>(raw: &mut &[u8], out: &mut [[u8; 32]; N]) -> Result<()> {
    for ct in out.iter_mut() {
        *ct = AnchorDeserialize::deserialize(raw)?;
    }
    Ok(())
}
/// Enc<Mxe, _>: nonce ‖ ciphertexts.
pub fn take_mxe<const N: usize>(raw: &mut &[u8], nonce: &mut u128, out: &mut [[u8; 32]; N]) -> Result<()> {
    *nonce = AnchorDeserialize::deserialize(raw)?;
    take(raw, out)
}
/// Enc<Shared, _>: the reader's key ‖ nonce ‖ ciphertexts.
pub fn take_shared<const N: usize>(raw: &mut &[u8], key: &mut [u8; 32], nonce: &mut u128, out: &mut [[u8; 32]; N]) -> Result<()> {
    *key = AnchorDeserialize::deserialize(raw)?;
    take_mxe(raw, nonce, out)
}

/// Where the keeper's copy starts: after the position and its opening.
const KEEPER_COPY_AT: usize = (16 + 32 * 2) + (32 + 16 + 32 * 8);

/// The seven values both circuits start with, in this order. Returns the last, whether the position's money
/// went to its slot, and leaves `raw` after them.
#[inline(never)]
fn land_position(pl: &mut PerpLedger, pool: &mut Pool, book: &mut PerpBook, raw: &mut &[u8]) -> Result<bool> {
    let mut key = [0u8; 32];
    take_mxe(raw, &mut pl.pos_nonce, &mut pl.pos)?;
    take_shared(raw, &mut key, &mut pl.opening_nonce, &mut pl.opening)?;
    take_shared(raw, &mut pl.keeper_key, &mut pl.keeper_nonce, &mut pl.keeper_copy)?;
    take_mxe(raw, &mut pool.flow_nonce, &mut pool.flow)?;
    take_mxe(raw, &mut book.book_nonce, &mut book.book)?;
    pl.commitment = AnchorDeserialize::deserialize(raw)?;
    let to_slot = AnchorDeserialize::deserialize(raw)?;
    pl.used = true;
    pl.epoch = pool.epoch + 1;
    Ok(to_slot)
}

/// Both balances and their commitments, as perp_v5 ends and collect_v5 returns: in pairs, quote then base,
/// unlike the hub's circuits, which finish one balance before the other.
#[inline(never)]
fn land_balances(quote: &mut Balance, base: &mut Balance, raw: &mut &[u8]) -> Result<()> {
    let mut key = [0u8; 32];
    for b in [&mut *quote, &mut *base] {
        take_mxe(raw, &mut b.bal_nonce, &mut b.bal)?;
    }
    for b in [&mut *quote, &mut *base] {
        take_shared(raw, &mut key, &mut b.opening_nonce, &mut b.opening)?;
    }
    for b in [&mut *quote, &mut *base] {
        take_shared(raw, &mut key, &mut b.agent_nonce, &mut b.agent_view)?;
        b.funded = true;
    }
    quote.commitment = AnchorDeserialize::deserialize(raw)?;
    base.commitment = AnchorDeserialize::deserialize(raw)?;
    Ok(())
}

/// A healthy check changes nothing but this: the same position, sealed to the current keeper's key. It is
/// how a new keeper gets to read positions opened before it took over.
fn land_keeper_copy(pl: &mut PerpLedger, raw: &[u8]) -> Result<()> {
    require!(raw.len() > KEEPER_COPY_AT, PoolError::AbortedComputation);
    take_shared(&mut &raw[KEEPER_COPY_AT..], &mut pl.keeper_key, &mut pl.keeper_nonce, &mut pl.keeper_copy)
}

// ---- handlers ------------------------------------------------------------------------------------

/// `perp`'s checks and argument list. The program can't see what the order does, so everything any order
/// might need is passed, and the circuit refuses what doesn't hold.
#[inline(never)]
pub fn start_perp(a: &mut Perp, order_nonce: u128, order_cts: &[[u8; 32]; 5]) -> Result<ArgumentList> {
    let now = Clock::get()?;
    // Humans first: the delegate can't trade perps.
    require_keys_eq!(a.payer.key(), a.holder.owner, PoolError::NotAuthorized);
    a.perp_ledger.require_no_payout()?;
    require!(now.unix_timestamp >= a.perp_book.starts_at, PoolError::PerpsNotStarted);
    let others = [settled_to(&a.unsettled_quote), settled_to(&a.unsettled_base)];
    let key = a.holder.x25519;
    let s = begin_order(&mut a.pool, &a.hub, &mut a.holder, &a.balance_quote, &a.balance_base, others, false, a.payer.key(), a.computation_account.key(), key, OrderKind::Perp)?;
    a.perp_ledger.to_slot = s.elsewhere;
    let (pool, b, pl) = (&a.pool, &mut a.perp_book, &a.perp_ledger);
    let (ask, bid) = b.quotes(pool, now.unix_timestamp)?;
    let (index_quote, index_base) = b.indexes(now.unix_timestamp);
    if !b.seeded {
        require!(b.seeding_since == 0, PoolError::Pending);
        b.seeding_since = now.slot;
    }

    let mut args = order_args(a.balance_quote.key(), a.balance_base.key(), None, key, order_nonce)
        .encrypted_u8(order_cts[0])
        .encrypted_u8(order_cts[1])
        .encrypted_bool(order_cts[2])
        .encrypted_u64(order_cts[3])
        .encrypted_u64(order_cts[4]);
    args = state_args(args, &a.holder, pool.key(), &s)
        .x25519_pubkey(b.keeper_x25519)
        .packed_account(pl.key(), ENC_OFFSET, POS_LEN)
        .packed_account(b.key(), ENC_OFFSET, BOOK_LEN)
        .plaintext_bool(!pl.used)
        .plaintext_bool(!b.seeded)
        .plaintext_bool(s.elsewhere);
    let m = &b.params.markets;
    for v in ask.into_iter().chain(bid).chain(m.iter().map(|m| m.max_leverage_x100 as u64)).chain(b.open_caps()) {
        args = args.plaintext_u64(v);
    }
    for v in [
        index_quote,
        index_base,
        a.reserve_quote.amount,
        a.reserve_base.amount,
        b.open_cap_quote,
        b.hold_quote,
        b.hold_base,
        b.params.open_close_fee_bps as u64,
        b.params.max_profit_x100 as u64,
        b.params.min_value,
    ] {
        args = args.plaintext_u64(v);
    }
    Ok(args.build())
}

/// `liquidate`'s checks and argument list.
///
/// Nothing the owner does can hold it up: it never touches their balances, and it doesn't wait for their
/// other request. That is safe because the cluster runs computations on the same accounts one at a time,
/// each reading what the last one wrote.
#[inline(never)]
pub fn start_liquidation(a: &mut Liquidate) -> Result<ArgumentList> {
    let now = Clock::get()?;
    let (pool, b, pl) = (&mut a.pool, &a.perp_book, &mut a.perp_ledger);
    require!(!a.hub.exit_mode && !pool.exit_mode, PoolError::ExitMode);
    // Not while a settle is in flight. While one is only waiting for orders to land, the keeper still may.
    require!(pool.settle_since == 0, PoolError::Settling);
    if a.payer.key() != b.keeper {
        // Each check holds up the settle until it lands, so a stranger gets one now and then, not a stream.
        require!(!pool.closing, PoolError::Settling);
        require!(now.slot >= pl.last_check_slot.saturating_add(b.params.liq_cooldown_slots), PoolError::LiquidationCooldown);
    }
    require!(pl.used && b.seeded, PoolError::NoPosition);
    pl.require_no_payout()?;
    require!(pl.liquidating_since == 0, PoolError::Pending);
    let mids = b.liquidation_mids(pool, now.unix_timestamp)?;
    let (index_quote, index_base) = b.indexes(now.unix_timestamp);
    pl.last_check_slot = now.slot;
    pl.liquidating_since = now.slot;
    // Counted as an order, so the epoch settles and the payout can be collected.
    pool.orders_in_epoch += 1;
    pool.swaps_pending += 1;

    let mut args = ArgBuilder::new()
        .packed_account(pl.key(), ENC_OFFSET, POS_LEN)
        .x25519_pubkey(a.holder.x25519)
        .x25519_pubkey(b.keeper_x25519)
        .packed_account(pool.key(), ENC_OFFSET, FLOW_LEN)
        .packed_account(b.key(), ENC_OFFSET, BOOK_LEN);
    for v in mids.into_iter().chain(b.params.markets.iter().map(|m| m.maint_margin_bps as u64)) {
        args = args.plaintext_u64(v);
    }
    for v in [index_quote, index_base, a.reserve_quote.amount, a.reserve_base.amount, b.params.liq_fee_bps as u64, b.params.max_profit_x100 as u64] {
        args = args.plaintext_u64(v);
    }
    Ok(args.build())
}

/// `collect`'s checks and argument list. It takes the holder's one request, naming no pool, as a deposit
/// does: so it works while the pool is in exit mode, and nothing it does is part of the pool's epoch.
#[inline(never)]
pub fn start_collect(a: &mut Collect) -> Result<ArgumentList> {
    let (pool, h) = (&a.pool, &mut a.holder);
    require!(a.payer.key() == h.owner || a.payer.key() == a.perp_book.keeper, PoolError::NotAuthorized);
    require!(!a.hub.exit_mode, PoolError::ExitMode);
    require!(h.pending_since == 0, PoolError::Pending);
    require!(a.perp_ledger.payout_settled(pool.epoch)?, PoolError::Unsettled);
    a.balance_quote.check(h.owner, pool.quote_mint)?;
    a.balance_base.check(h.owner, pool.base_mint)?;
    h.begin(Clock::get()?.slot, Pubkey::default(), a.computation_account.key());
    let mut args = ArgBuilder::new()
        .packed_account(a.balance_quote.key(), ENC_OFFSET, PACKED_ONE)
        .packed_account(a.balance_base.key(), ENC_OFFSET, PACKED_ONE)
        .packed_account(a.perp_ledger.key(), ENC_OFFSET, POS_LEN)
        .x25519_pubkey(h.x25519)
        .x25519_pubkey(h.agent_key());
    for (b, other) in [(&a.balance_quote, &a.unsettled_quote), (&a.balance_base, &a.unsettled_base)] {
        // As a deposit: a balance still unsettled keeps its owed amounts as they are.
        let reset = b.settled(&[Some((pool.key(), pool.epoch)), settled_to(other)]).unwrap_or(false);
        args = args.plaintext_bool(!b.funded).plaintext_bool(reset);
    }
    Ok(args.build())
}

/// The accounts the callbacks write are the ones the queue call named; check they belong together.
fn check_callback(pl: &Account<PerpLedger>, pool: &Account<Pool>, b: &Account<PerpBook>) -> Result<()> {
    require_keys_eq!(pl.pool, pool.key(), PoolError::WrongAccount);
    require_keys_eq!(b.pool, pool.key(), PoolError::WrongAccount);
    Ok(())
}

/// Land an order. `raw` is None when the computation failed: the order never happened, and everything
/// queueing it held is let go, the book's first order included.
#[inline(never)]
pub fn finish_perp(a: &mut PerpV5Callback, raw: Option<&[u8]>) -> Result<()> {
    check_callback(&a.perp_ledger, &a.pool, &a.perp_book)?;
    require_keys_eq!(a.perp_ledger.holder, a.holder.key(), PoolError::WrongAccount);
    a.balance_quote.check(a.holder.owner, a.pool.quote_mint)?;
    a.balance_base.check(a.holder.owner, a.pool.base_mint)?;
    if !request_answered(&mut a.hub, &a.holder, a.computation_account.key(), raw.is_some())? {
        return Ok(());
    }
    require_keys_eq!(a.holder.pending_pool, a.pool.key(), PoolError::WrongAccount);
    a.holder.clear_pending();
    if a.pool.exit_mode {
        return Ok(());
    }
    a.pool.swaps_pending = a.pool.swaps_pending.saturating_sub(1);
    a.perp_book.seeding_since = 0;
    let Some(mut raw) = raw else {
        emit!(RequestFailed { holder: a.holder.key() });
        return Ok(());
    };
    let raw = &mut raw;
    let paid_to_slot = land_position(&mut a.perp_ledger, &mut a.pool, &mut a.perp_book, raw)?;
    a.perp_book.seeded = true;
    let unsettled = a.pool.epoch + 1;
    if paid_to_slot {
        a.perp_ledger.hold_payout(a.pool.epoch);
    }
    // Otherwise the balances are another pool's until it settles, and the circuit left them alone.
    if !a.perp_ledger.to_slot {
        land_balances(&mut a.balance_quote, &mut a.balance_base, raw)?;
        for b in [&mut a.balance_quote, &mut a.balance_base] {
            b.unsettled_pool = a.pool.key();
            b.unsettled_epoch = unsettled;
        }
    }
    a.pool.last_callback_slot = Clock::get()?.slot;
    emit!(PerpUpdated { perp_ledger: a.perp_ledger.key(), commitment: a.perp_ledger.commitment });
    Ok(())
}

#[inline(never)]
pub fn finish_liquidation(a: &mut LiquidateV5Callback, raw: Option<&[u8]>) -> Result<()> {
    check_callback(&a.perp_ledger, &a.pool, &a.perp_book)?;
    if a.hub.exit_mode {
        return Ok(());
    }
    let slot = Clock::get()?.slot;
    if raw.is_some() {
        a.hub.succeeded(slot);
    }
    if a.pool.exit_mode || a.perp_ledger.liquidating_since == 0 {
        return Ok(());
    }
    a.perp_ledger.liquidating_since = 0;
    a.pool.swaps_pending = a.pool.swaps_pending.saturating_sub(1);
    let Some(mut raw) = raw else {
        emit!(LiquidationFailed { perp_ledger: a.perp_ledger.key() });
        return Ok(());
    };
    // The last output byte: whether it was underwater. If not, the position stays as it is.
    let liquidated = raw.last() == Some(&1);
    if liquidated {
        land_position(&mut a.perp_ledger, &mut a.pool, &mut a.perp_book, &mut raw)?;
        a.perp_ledger.hold_payout(a.pool.epoch);
    } else {
        land_keeper_copy(&mut a.perp_ledger, raw)?;
    }
    a.pool.last_callback_slot = slot;
    emit!(LiquidationChecked { perp_ledger: a.perp_ledger.key(), liquidated });
    Ok(())
}

#[inline(never)]
pub fn finish_collect(a: &mut CollectV5Callback, raw: Option<&[u8]>) -> Result<()> {
    require_keys_eq!(a.perp_ledger.holder, a.holder.key(), PoolError::WrongAccount);
    for b in [&a.balance_quote, &a.balance_base] {
        require_keys_eq!(b.owner, a.holder.owner, PoolError::WrongAccount);
    }
    if !request_answered(&mut a.hub, &a.holder, a.computation_account.key(), raw.is_some())? {
        return Ok(());
    }
    a.holder.clear_pending();
    let Some(mut raw) = raw else {
        emit!(RequestFailed { holder: a.holder.key() });
        return Ok(());
    };
    // The owner took it publicly while this was in flight (`exit_payout`): crediting it too would pay twice.
    if !a.perp_ledger.payout_pending || a.perp_ledger.exited {
        return Ok(());
    }
    land_balances(&mut a.balance_quote, &mut a.balance_base, &mut raw)?;
    a.perp_ledger.collected();
    emit!(PayoutCollected { perp_ledger: a.perp_ledger.key() });
    Ok(())
}

// ---- accounts ------------------------------------------------------------------------------------

#[derive(Accounts)]
pub struct InitPerps<'info> {
    #[account(mut)]
    pub lp_authority: Signer<'info>,
    #[account(mut, has_one = lp_authority @ PoolError::NotAuthorized)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(init, payer = lp_authority, space = 8 + PerpBook::INIT_SPACE, seeds = [PERP_BOOK_SEED, pool.key().as_ref()], bump)]
    pub perp_book: Box<Account<'info, PerpBook>>,
    #[account(address = pool.reserve_base @ PoolError::WrongAccount)]
    pub reserve_base: Box<Account<'info, TokenAccount>>,
    #[account(address = pool.reserve_quote @ PoolError::WrongAccount)]
    pub reserve_quote: Box<Account<'info, TokenAccount>>,
    pub system_program: Program<'info, System>,
}

/// No signer: permissionless, as `RefreshPrice`.
#[derive(Accounts)]
pub struct RefreshPerpPrice<'info> {
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool @ PoolError::WrongAccount)]
    pub perp_book: Box<Account<'info, PerpBook>>,
    /// CHECK: validated in `read_pyth_pull` (owner = Pyth receiver, pinned feed id, Full verification).
    pub price_update: UncheckedAccount<'info>,
}

#[cfg(feature = "localnet")]
#[derive(Accounts)]
pub struct SetPerpPrice<'info> {
    pub price_authority: Signer<'info>,
    #[account(has_one = price_authority @ PoolError::NotAuthorized)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool @ PoolError::WrongAccount)]
    pub perp_book: Box<Account<'info, PerpBook>>,
}

/// `set_keeper`, `set_perps_paused` and `set_perp_params`.
#[derive(Accounts)]
pub struct ManagePerps<'info> {
    pub lp_authority: Signer<'info>,
    #[account(has_one = lp_authority @ PoolError::NotAuthorized)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool @ PoolError::WrongAccount)]
    pub perp_book: Box<Account<'info, PerpBook>>,
}

#[derive(Accounts)]
pub struct ApplyKeeper<'info> {
    #[account(mut)]
    pub perp_book: Box<Account<'info, PerpBook>>,
}

#[derive(Accounts)]
pub struct ApplyPerpParams<'info> {
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool @ PoolError::WrongAccount)]
    pub perp_book: Box<Account<'info, PerpBook>>,
    #[account(address = pool.reserve_base @ PoolError::WrongAccount)]
    pub reserve_base: Box<Account<'info, TokenAccount>>,
    #[account(address = pool.reserve_quote @ PoolError::WrongAccount)]
    pub reserve_quote: Box<Account<'info, TokenAccount>>,
}

#[derive(Accounts)]
#[instruction(slot: u8)]
pub struct InitPerpLedger<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    pub pool: Box<Account<'info, Pool>>,
    #[account(seeds = [PERP_BOOK_SEED, pool.key().as_ref()], bump = perp_book.bump)]
    pub perp_book: Box<Account<'info, PerpBook>>,
    #[account(seeds = [HOLDER_SEED, owner.key().as_ref()], bump = holder.bump)]
    pub holder: Box<Account<'info, Holder>>,
    #[account(init, payer = owner, space = 8 + PerpLedger::INIT_SPACE, seeds = [PERP_LEDGER_SEED, pool.key().as_ref(), owner.key().as_ref(), &[slot]], bump)]
    pub perp_ledger: Box<Account<'info, PerpLedger>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ExitPerp<'info> {
    pub owner: Signer<'info>,
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool @ PoolError::WrongAccount)]
    pub perp_book: Box<Account<'info, PerpBook>>,
    #[account(mut, has_one = owner @ PoolError::NotAuthorized, has_one = pool @ PoolError::WrongAccount)]
    pub perp_ledger: Box<Account<'info, PerpLedger>>,
    pub balance_quote: Box<Account<'info, Balance>>,
    pub balance_base: Box<Account<'info, Balance>>,
    #[account(mut, address = pool.reserve_base @ PoolError::WrongAccount)]
    pub reserve_base: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = pool.reserve_quote @ PoolError::WrongAccount)]
    pub reserve_quote: Box<Account<'info, TokenAccount>>,
    #[account(mut, constraint = owner_base.owner == owner.key() && owner_base.mint == pool.base_mint @ PoolError::WrongAccount)]
    pub owner_base: Box<Account<'info, TokenAccount>>,
    #[account(mut, constraint = owner_quote.owner == owner.key() && owner_quote.mint == pool.quote_mint @ PoolError::WrongAccount)]
    pub owner_quote: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

/// Anything paid from a pool's reserve in exit mode waits until the owner's balances are settled there:
/// collateral from the epoch that never settled is still in the hub until `exit_settle_balance` moves it, and
/// paying it first would take the LPs' money.
fn require_settled_here(pool: &Account<Pool>, owner: Pubkey, quote: &Balance, base: &Balance) -> Result<()> {
    quote.check(owner, pool.quote_mint)?;
    base.check(owner, pool.base_mint)?;
    for b in [quote, base] {
        require!(b.settled(&[Some((pool.key(), pool.epoch))]) != Some(false), PoolError::Unsettled);
    }
    Ok(())
}

/// What the reserve can pay of (quote, base): quote it is short of is paid in base instead.
fn from_reserve(p: &Pool, quote: u64, base: u64, reserve_quote: u64, reserve_base: u64) -> Result<(u64, u64)> {
    let base = base.min(reserve_base);
    let (quote, more_base) = p.split_value(quote, false, reserve_quote, reserve_base - base)?;
    Ok((quote, base + more_base))
}

impl ExitPerp<'_> {
    /// Pay a position out of the reserve at the frozen prices, never from the hub, which backs balances.
    pub fn close(&mut self, pos: &Position, salt: u128) -> Result<()> {
        let p = &self.pool;
        require!(p.exit_mode, PoolError::NotExitMode);
        require!(!self.perp_ledger.exited, PoolError::AlreadyExited);
        require!(self.perp_ledger.used && !self.perp_ledger.payout_pending && pos.size > 0, PoolError::NoPosition);
        require!(position_commitment(pos, salt) == self.perp_ledger.commitment, PoolError::BadOpening);
        require_settled_here(p, self.owner.key(), &self.balance_quote, &self.balance_base)?;
        let (quote, base) = self.perp_book.exit_payout(pos, &self.perp_book.mids(p))?;
        let (quote, base) = from_reserve(p, quote, base, self.reserve_quote.amount, self.reserve_base.amount)?;
        self.perp_ledger.exited = true;
        if self.perp_ledger.epoch <= p.epoch {
            self.perp_book.remove(pos);
        }
        pool_transfer(&self.token_program, p, self.reserve_quote.to_account_info(), self.owner_quote.to_account_info(), quote)?;
        pool_transfer(&self.token_program, p, self.reserve_base.to_account_info(), self.owner_base.to_account_info(), base)?;
        emit!(PerpExited { perp_ledger: self.perp_ledger.key(), quote, base });
        Ok(())
    }
}

#[derive(Accounts)]
pub struct ExitPayout<'info> {
    pub owner: Signer<'info>,
    #[account(seeds = [HUB_SEED], bump = hub.bump)]
    pub hub: Box<Account<'info, Hub>>,
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = owner @ PoolError::NotAuthorized, has_one = pool @ PoolError::WrongAccount)]
    pub perp_ledger: Box<Account<'info, PerpLedger>>,
    pub balance_quote: Box<Account<'info, Balance>>,
    pub balance_base: Box<Account<'info, Balance>>,
    #[account(mut, seeds = [HUB_CUSTODY_SEED, pool.base_mint.as_ref()], bump)]
    pub custody_base: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [HUB_CUSTODY_SEED, pool.quote_mint.as_ref()], bump)]
    pub custody_quote: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = pool.reserve_base @ PoolError::WrongAccount)]
    pub reserve_base: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = pool.reserve_quote @ PoolError::WrongAccount)]
    pub reserve_quote: Box<Account<'info, TokenAccount>>,
    #[account(mut, constraint = owner_base.owner == owner.key() && owner_base.mint == pool.base_mint @ PoolError::WrongAccount)]
    pub owner_base: Box<Account<'info, TokenAccount>>,
    #[account(mut, constraint = owner_quote.owner == owner.key() && owner_quote.mint == pool.quote_mint @ PoolError::WrongAccount)]
    pub owner_quote: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

impl ExitPayout<'_> {
    /// Pay a payout nobody collected, from where its tokens are: the hub if its epoch settled, else still
    /// the reserve. The hub's side also works in hub exit mode, when `collect` no longer can.
    pub fn pay(&mut self, quote: u64, base: u64, salt: u128) -> Result<()> {
        let (p, pl) = (&self.pool, &self.perp_ledger);
        require!(p.exit_mode || self.hub.exit_mode, PoolError::NotExitMode);
        let settled = pl.payout_settled(p.epoch)?;
        let held = Position { market: 0, is_long: true, size: 0, entry_price: base, collateral: quote, borrow_index: 0 };
        require!(position_commitment(&held, salt) == pl.commitment, PoolError::BadOpening);
        let t = &self.token_program;
        let (to_quote, to_base) = (self.owner_quote.to_account_info(), self.owner_base.to_account_info());
        let (quote, base) = if settled {
            hub_transfer(t, &self.hub, self.custody_quote.to_account_info(), to_quote, quote)?;
            hub_transfer(t, &self.hub, self.custody_base.to_account_info(), to_base, base)?;
            (quote, base)
        } else {
            require!(p.exit_mode, PoolError::NotExitMode);
            require_settled_here(p, self.owner.key(), &self.balance_quote, &self.balance_base)?;
            let (quote, base) = from_reserve(p, quote, base, self.reserve_quote.amount, self.reserve_base.amount)?;
            pool_transfer(t, p, self.reserve_quote.to_account_info(), to_quote, quote)?;
            pool_transfer(t, p, self.reserve_base.to_account_info(), to_base, base)?;
            (quote, base)
        };
        self.perp_ledger.exited = true;
        self.perp_ledger.payout_pending = false;
        emit!(PerpExited { perp_ledger: self.perp_ledger.key(), quote, base });
        Ok(())
    }
}

comp_def_accounts!(InitPerpCompDef, "perp_v5");
comp_def_accounts!(InitLiquidateCompDef, "liquidate_v5");
comp_def_accounts!(InitCollectCompDef, "collect_v5");
comp_def_accounts!(InitSettlePerpEpochCompDef, "settle_epoch_v3");

queue_accounts!(Perp, "perp_v5", COMP_DEF_OFFSET_PERP, payer, {
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(seeds = [HUB_SEED], bump = hub.bump)]
    pub hub: Box<Account<'info, Hub>>,
    #[account(mut)]
    pub holder: Box<Account<'info, Holder>>,
    #[account(mut, has_one = holder @ PoolError::WrongAccount, has_one = pool @ PoolError::WrongAccount)]
    pub perp_ledger: Box<Account<'info, PerpLedger>>,
    #[account(mut, has_one = pool @ PoolError::WrongAccount)]
    pub perp_book: Box<Account<'info, PerpBook>>,
    pub balance_quote: Box<Account<'info, Balance>>,
    pub balance_base: Box<Account<'info, Balance>>,
    /// Each balance's unsettled pool, when it is another one, to show whether its epoch has settled.
    pub unsettled_quote: Option<Box<Account<'info, Pool>>>,
    pub unsettled_base: Option<Box<Account<'info, Pool>>>,
    #[account(address = pool.reserve_base @ PoolError::WrongAccount)]
    pub reserve_base: Box<Account<'info, TokenAccount>>,
    #[account(address = pool.reserve_quote @ PoolError::WrongAccount)]
    pub reserve_quote: Box<Account<'info, TokenAccount>>,
});
queue_accounts!(Liquidate, "liquidate_v5", COMP_DEF_OFFSET_LIQUIDATE, payer, {
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(seeds = [HUB_SEED], bump = hub.bump)]
    pub hub: Box<Account<'info, Hub>>,
    /// Only for the owner's key. Never written, so nothing the owner has in flight matters.
    pub holder: Box<Account<'info, Holder>>,
    #[account(mut, has_one = holder @ PoolError::WrongAccount, has_one = pool @ PoolError::WrongAccount)]
    pub perp_ledger: Box<Account<'info, PerpLedger>>,
    #[account(has_one = pool @ PoolError::WrongAccount)]
    pub perp_book: Box<Account<'info, PerpBook>>,
    #[account(address = pool.reserve_base @ PoolError::WrongAccount)]
    pub reserve_base: Box<Account<'info, TokenAccount>>,
    #[account(address = pool.reserve_quote @ PoolError::WrongAccount)]
    pub reserve_quote: Box<Account<'info, TokenAccount>>,
});
queue_accounts!(Collect, "collect_v5", COMP_DEF_OFFSET_COLLECT, payer, {
    pub pool: Box<Account<'info, Pool>>,
    #[account(seeds = [HUB_SEED], bump = hub.bump)]
    pub hub: Box<Account<'info, Hub>>,
    #[account(mut)]
    pub holder: Box<Account<'info, Holder>>,
    #[account(has_one = holder @ PoolError::WrongAccount, has_one = pool @ PoolError::WrongAccount)]
    pub perp_ledger: Box<Account<'info, PerpLedger>>,
    /// Names the keeper, the one other account that may collect.
    #[account(has_one = pool @ PoolError::WrongAccount)]
    pub perp_book: Box<Account<'info, PerpBook>>,
    pub balance_quote: Box<Account<'info, Balance>>,
    pub balance_base: Box<Account<'info, Balance>>,
    /// Each balance's unsettled pool, when it is another one, to show whether its epoch has settled.
    pub unsettled_quote: Option<Box<Account<'info, Pool>>>,
    pub unsettled_base: Option<Box<Account<'info, Pool>>>,
});
queue_accounts!(SettlePerpEpoch, "settle_epoch_v3", COMP_DEF_OFFSET_SETTLE_PERP_EPOCH, payer, {
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(has_one = pool @ PoolError::WrongAccount)]
    pub perp_book: Box<Account<'info, PerpBook>>,
});

callback_accounts!(PerpV5Callback, "perp_v5", COMP_DEF_OFFSET_PERP, {
    #[account(mut)]
    pub hub: Box<Account<'info, Hub>>,
    #[account(mut)]
    pub holder: Box<Account<'info, Holder>>,
    #[account(mut)]
    pub balance_quote: Box<Account<'info, Balance>>,
    #[account(mut)]
    pub balance_base: Box<Account<'info, Balance>>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut)]
    pub perp_ledger: Box<Account<'info, PerpLedger>>,
    #[account(mut)]
    pub perp_book: Box<Account<'info, PerpBook>>,
});
callback_accounts!(LiquidateV5Callback, "liquidate_v5", COMP_DEF_OFFSET_LIQUIDATE, {
    #[account(mut)]
    pub hub: Box<Account<'info, Hub>>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut)]
    pub perp_ledger: Box<Account<'info, PerpLedger>>,
    #[account(mut)]
    pub perp_book: Box<Account<'info, PerpBook>>,
});
callback_accounts!(CollectV5Callback, "collect_v5", COMP_DEF_OFFSET_COLLECT, {
    #[account(mut)]
    pub hub: Box<Account<'info, Hub>>,
    #[account(mut)]
    pub holder: Box<Account<'info, Holder>>,
    #[account(mut)]
    pub balance_quote: Box<Account<'info, Balance>>,
    #[account(mut)]
    pub balance_base: Box<Account<'info, Balance>>,
    #[account(mut)]
    pub perp_ledger: Box<Account<'info, PerpLedger>>,
});
callback_accounts!(SettleEpochV3Callback, "settle_epoch_v3", COMP_DEF_OFFSET_SETTLE_PERP_EPOCH, {
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut)]
    pub perp_book: Box<Account<'info, PerpBook>>,
    #[account(mut)]
    pub custody_base: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub custody_quote: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub reserve_base: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub reserve_quote: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    #[account(mut)]
    pub hub: Option<Box<Account<'info, Hub>>>,
});

// ---- events --------------------------------------------------------------------------------------

#[event]
pub struct PerpUpdated {
    pub perp_ledger: Pubkey,
    pub commitment: [u8; 32],
}

#[event]
pub struct LiquidationChecked {
    pub perp_ledger: Pubkey,
    pub liquidated: bool,
}

/// The computation failed: nothing changed, and it can be asked for again.
#[event]
pub struct LiquidationFailed {
    pub perp_ledger: Pubkey,
}

#[event]
pub struct PayoutCollected {
    pub perp_ledger: Pubkey,
}

#[event]
pub struct PerpExited {
    pub perp_ledger: Pubkey,
    pub quote: u64,
    pub base: u64,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// perps.ts `DEVNET_PERP_PARAMS`.
    fn params() -> PerpParams {
        let m = PerpMarketParams { feed_id: [1; 32], max_conf_bps: 50, spread_bps: 2, max_leverage_x100: 300, maint_margin_bps: 500, max_side_value: 1_000_000_000 };
        PerpParams {
            open_close_fee_bps: 6,
            liq_fee_bps: 50,
            max_utilization_bps: 8_000,
            add_buffer_bps: 500,
            borrow_base_bps_per_hour: 0,
            borrow_slope_bps_per_hour: 1,
            max_profit_x100: 100,
            k_conf_bps: 10_000,
            max_price_age_secs: 15,
            liq_cooldown_slots: 150,
            min_value: 30_000_000,
            markets: [m; MARKETS],
        }
    }
    fn book() -> PerpBook {
        PerpBook { params: params(), ..Default::default() }
    }

    /// The program cuts a result at the size Arcium's macro works out from the circuit. If that is wrong,
    /// every callback is refused as badly signed, which only a localnet would show.
    #[test]
    fn results_are_the_size_the_program_reads() {
        use arcium_anchor::HasSize;
        let bytes = |n: usize| (0..n).map(|i| (i / 16) as u8).collect::<Vec<u8>>();
        let at = |i: usize| (i / 16) as u8;

        let mut raw = bytes(<PerpV5Output as HasSize>::SIZE);
        let (mut pl, mut pool, mut book) = (PerpLedger::default(), Pool::default(), PerpBook::default());
        let (mut q, mut b) = (Balance::default(), Balance::default());
        // The flag's byte must be a valid bool.
        let flag = <LiquidateV5Output as HasSize>::SIZE - 1;
        raw[flag] = 1;
        let mut left = &raw[..];
        assert!(land_position(&mut pl, &mut pool, &mut book, &mut left).unwrap());
        assert_eq!(raw.len() - left.len(), flag + 1);
        land_balances(&mut q, &mut b, &mut left).unwrap();
        assert!(left.is_empty());

        let raw = bytes(<CollectV5Output as HasSize>::SIZE);
        left = &raw[..];
        land_balances(&mut q, &mut b, &mut left).unwrap();
        assert!(left.is_empty());
        // Balances, then openings, then the agent's views, then commitments; quote before base in each.
        assert_eq!([q.bal[0][0], b.bal[0][0]], [at(16), at(64)]);
        assert_eq!([q.opening[0][0], b.opening[0][0]], [at(144), at(256)]);
        assert_eq!([q.agent_view[0][0], b.agent_view[0][0]], [at(368), at(448)]);
        assert_eq!([q.commitment[0], b.commitment[0]], [at(480), at(512)]);
    }

    fn vectors(name: &str) -> Vec<Vec<String>> {
        include_str!("../../../tests/fixtures/perp-vectors.txt")
            .lines()
            .map(|l| l.split(' ').map(String::from).collect::<Vec<_>>())
            .filter(|l| l[0] == name)
            .map(|l| l[1..].to_vec())
            .collect()
    }
    fn n(v: &[String], i: usize) -> u64 {
        v[i].parse().unwrap()
    }

    #[test]
    fn exit_periods_are_raised_never_shortened() {
        let raised = |stall, exit| {
            let mut p = Pool { stall_slots: stall, lp_exit_delay_slots: exit, ..Default::default() };
            raise_exit_periods(&mut p);
            assert!(p.lp_exit_delay_slots >= p.stall_slots);
            (p.stall_slots, p.lp_exit_delay_slots)
        };
        const M: u64 = MIN_STALL_SLOTS;
        assert_eq!(M, if cfg!(feature = "localnet") { 20 } else { 216_000 });
        assert_eq!(raised(10, 10), (M, M));
        assert_eq!(raised(10, M + 5), (M, M + 5));
        assert_eq!(raised(M + 1, M + 2), (M + 1, M + 2));
    }

    #[test]
    fn limits_liability_and_exit_holds_match_the_spec() {
        let rows = vectors("book");
        assert_eq!(rows.len(), 60);
        for v in rows {
            let mut b = book();
            for (k, oi) in b.revealed.iter_mut().enumerate() {
                let f = |j| n(&v, 6 * k + j);
                *oi = OpenInterest { long_size: f(0), long_value: f(1), long_collateral: f(2), short_size: f(3), short_value: f(4), short_collateral: f(5) };
            }
            b.refresh(n(&v, 18), n(&v, 19), 0);
            let mids = [n(&v, 20), n(&v, 21), n(&v, 22)];
            let t = b.totals();
            assert_eq!((t.collateral, t.locked_quote, t.locked_base), (n(&v, 23) as u128, n(&v, 24) as u128, n(&v, 25) as u128));
            assert_eq!((b.open_cap_quote, b.hold_quote, b.hold_base), (n(&v, 26), n(&v, 27), n(&v, 28)));
            assert_eq!((b.util_quote_bps as u64, b.util_base_bps as u64), (n(&v, 29), n(&v, 30)));
            assert_eq!(b.owed(&mids), n(&v, 31));
            assert_eq!(b.owed_by_asset(&mids), (n(&v, 32), n(&v, 33)));
        }
    }

    #[test]
    fn quotes_and_borrow_indexes_match_the_spec() {
        for v in vectors("quote") {
            assert_eq!(params().quote(n(&v, 2) as usize, n(&v, 0), n(&v, 1) as u16).unwrap(), (n(&v, 3), n(&v, 4)));
        }
        for v in vectors("index") {
            let b = PerpBook { index_quote: n(&v, 0), util_quote_bps: n(&v, 2) as u16, accrued_at: 1_000, ..book() };
            assert_eq!(b.indexes(1_000 + n(&v, 1) as i64).0, n(&v, 3));
            assert_eq!(b.indexes(0).0, n(&v, 0), "a clock behind the last accrual charges nothing");
        }
    }

    #[test]
    fn exit_payouts_and_commitments_match_the_spec() {
        let rows = vectors("exit");
        assert_eq!(rows.len(), 80);
        for v in rows {
            let pos = Position { market: n(&v, 0) as u8, is_long: n(&v, 1) == 1, size: n(&v, 2), entry_price: n(&v, 3), collateral: n(&v, 4), borrow_index: n(&v, 5) };
            let b = PerpBook { index_quote: n(&v, 10), index_base: n(&v, 11), ..book() };
            assert_eq!(b.exit_payout(&pos, &[n(&v, 7), n(&v, 8), n(&v, 9)]).unwrap(), (n(&v, 12), n(&v, 13)));
            let c = position_commitment(&pos, v[6].parse().unwrap());
            assert_eq!(c.iter().map(|b| format!("{b:02x}")).collect::<String>(), v[14]);
        }
    }

    #[test]
    fn params_are_checked() {
        params().check().unwrap();
        let with = |f: fn(&mut PerpParams)| {
            let mut p = params();
            f(&mut p);
            p.check()
        };
        assert!(with(|p| p.max_utilization_bps = 9_800).is_err(), "utilization and buffer pass the reserve");
        assert!(with(|p| p.markets[1].max_leverage_x100 = 1_100).is_err(), "over 10x");
        assert!(with(|p| p.markets[1].max_leverage_x100 = 99).is_err());
        assert!(with(|p| p.markets[2].maint_margin_bps = 3_300).is_err(), "liquidatable as soon as it opens");
        assert!(with(|p| p.markets[0].max_side_value = 0).is_ok(), "a market can be closed to new positions");
        assert!(with(|p| p.min_value = 0).is_err());
        assert!(with(|p| p.markets[0].max_side_value = 1_030_000_000).is_err(), "room for 101 of the smallest positions");
        assert!(with(|p| p.max_price_age_secs = 0).is_err());
        assert!(with(|p| p.k_conf_bps = u16::MAX).is_ok(), "50 bps of confidence charged 6.5 times is still under 10%");
        assert!(with(|p| p.markets[0].spread_bps = 1_000).is_err());
    }

    #[test]
    fn a_pause_refuses_opens_through_the_caps() {
        let mut b = book();
        assert_eq!(b.open_caps(), [1_000_000_000; MARKETS]);
        b.paused = true;
        assert_eq!(b.open_caps(), [0; MARKETS]);
    }

    #[test]
    fn a_change_waits_charges_the_old_rate_until_then_and_keeps_what_positions_rely_on() {
        let p = params();
        let with = |f: fn(&mut PerpParams)| {
            let mut n = params();
            f(&mut n);
            p.check_change(&n)
        };
        assert!(with(|n| n.markets[1].max_side_value = 0).is_ok());
        assert!(with(|n| n.markets[1].maint_margin_bps = 900).is_ok());
        assert!(with(|n| n.max_profit_x100 = 200).is_err(), "more than was locked");
        assert!(with(|n| n.markets[1].feed_id = [2; 32]).is_err());
        assert!(with(|n| n.min_value = 1).is_err(), "still checked as a whole");

        let next = PerpParams { borrow_slope_bps_per_hour: 100, ..p };
        let mut b = PerpBook { util_quote_bps: 10_000, accrued_at: 1_000, next_params: next, next_params_at: 4_600, ..book() };
        assert!(b.apply_params(4_599).is_err());
        b.apply_params(4_600).unwrap();
        assert_eq!((b.index_quote, b.accrued_at, b.params.borrow_slope_bps_per_hour, b.next_params_at), (100_000, 4_600, 100, 0), "an hour at 1 bp");
        assert_eq!(b.indexes(8_200).0, 100_000 + 10_000_000);
        assert!(b.apply_params(9_000).is_err(), "nothing waits any more");
    }

    #[test]
    fn every_market_must_be_fresh_to_trade_and_only_open_ones_to_value_shares() {
        let mut b = book();
        let mut pool = Pool { price: 100_000_000, price_publish_time: 1_000, ..Default::default() };
        b.prices[1] = PerpPrice { price: 50_000_000_000, conf_bps: 5, publish_time: 1_000 };
        b.prices[2] = PerpPrice { price: 2_000_000_000, conf_bps: 5, publish_time: 990 };
        assert!(b.quotes(&pool, 1_005).is_ok());
        assert!(b.quotes(&pool, 1_006).is_err(), "ETH is 16 s old");
        b.prices[2].publish_time = 1_000;
        b.prices[2].conf_bps = 51;
        assert!(b.quotes(&pool, 1_005).is_err(), "too uncertain");
        b.prices[2].conf_bps = 5;
        pool.price = 0;
        assert!(b.liquidation_mids(&pool, 1_005).is_err(), "the pool's own price counts too");
    }

    #[test]
    fn a_paid_out_position_leaves_the_book() {
        let mut b = book();
        b.revealed[1] = OpenInterest { long_size: 10, long_value: 7, long_collateral: 5, short_size: 3, short_value: 2, short_collateral: 1 };
        b.remove(&Position { market: 1, is_long: true, size: 4, entry_price: 1_000_000_000, collateral: 5, borrow_index: 0 });
        assert_eq!((b.revealed[1].long_size, b.revealed[1].long_value, b.revealed[1].long_collateral, b.revealed[1].short_size), (6, 3, 0, 3));
    }

    #[test]
    fn a_payout_waits_for_its_epoch_and_blocks_the_slot_until_it_is_collected_or_paid() {
        let mut pl = PerpLedger { used: true, ..Default::default() };
        assert_eq!(pl.payout_settled(9).unwrap_err(), PoolError::NoPayout.into());
        pl.require_no_payout().unwrap();
        pl.hold_payout(4);
        assert_eq!(pl.require_no_payout().unwrap_err(), PoolError::PayoutPending.into());
        assert!(!pl.payout_settled(4).unwrap() && pl.payout_settled(5).unwrap());
        pl.exited = true;
        assert_eq!(pl.payout_settled(5).unwrap_err(), PoolError::NoPayout.into(), "paid in exit mode");
        pl.exited = false;
        pl.collected();
        pl.require_no_payout().unwrap();
        assert!(!pl.used, "the next order must ignore the stored payout");
    }

    #[test]
    fn a_reserve_short_of_quote_pays_the_rest_in_base() {
        let p = Pool { exit_price: 100_000_000, base_scale: 1_000_000_000, ..Default::default() };
        assert_eq!(from_reserve(&p, 50_000_000, 7, 80_000_000, 1_000_000_000).unwrap(), (50_000_000, 7));
        assert_eq!(from_reserve(&p, 50_000_000, 7, 20_000_000, 1_000_000_000).unwrap(), (20_000_000, 300_000_007));
        assert_eq!(from_reserve(&p, 50_000_000, 9, 0, 5).unwrap(), (0, 5), "never more than there is");
    }

    #[test]
    fn nothing_is_held_from_lps_before_perps_start() {
        let mut b = PerpBook { starts_at: 1_000, ..book() };
        b.refresh(1_000_000, 1_000_000, 999);
        assert_eq!((b.open_cap_quote, b.hold_quote, b.hold_base), (0, 0, 0));
        b.refresh(1_000_000, 1_000_000, 1_000);
        assert!(b.open_cap_quote > 0 && b.hold_quote > 0 && b.hold_base > 0);
    }

    #[test]
    fn liquidations_take_a_wider_confidence_but_never_an_old_price() {
        let age = params().max_price_age_secs as i64;
        let price = |conf_bps, publish_time| PerpPrice { price: 5, conf_bps, publish_time };
        let mut pool = Pool { price: 7, conf_bps: 1, price_publish_time: 1_000, ..Default::default() };
        let mut b = PerpBook { prices: [PerpPrice::default(), price(200, 1_000), price(1, 1_000)], ..book() };
        assert!(b.quotes(&pool, 1_000).is_err(), "too wide to trade on");
        assert_eq!(b.liquidation_mids(&pool, 1_000).unwrap(), [7, 5, 5]);
        assert!(b.all_fresh(&pool, 1_000 + age) && !b.all_fresh(&pool, 1_001 + age), "exit mode freezes only recent prices");
        assert!(b.liquidation_mids(&pool, 1_000 + age + 1).is_err());
        b.prices[1].conf_bps = 201;
        assert!(b.liquidation_mids(&pool, 1_000).is_err());
        b.prices[1].conf_bps = 1;
        // The pool refused a newer SOL price for its confidence: liquidations use it, trades don't.
        b.prices[0] = price(150, 1_001);
        assert_eq!(b.liquidation_mids(&pool, 1_001).unwrap()[0], 5);
        assert_eq!(b.mids(&pool)[0], 7);
        pool.price_publish_time = 1_002;
        assert_eq!(b.liquidation_mids(&pool, 1_002).unwrap()[0], 7);
    }
}
