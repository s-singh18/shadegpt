// Throwaway localnet program for the perps M0 gate: queue deposit_v2, perp_v3, liquidate_v3 and
// settle_epoch_v3 (the circuits in solana/pool/encrypted-ixs, by hash) with the account lists the
// real shade_pool handlers will need, so latency, compute and transaction sizes are the real ones.
// It moves no tokens and checks no authority. NEVER deploy it.
use anchor_lang::prelude::*;
use arcium_anchor::prelude::*;
use arcium_client::idl::arcium::types::CallbackAccount;

const COMP_DEF_OFFSET_DEPOSIT: u32 = comp_def_offset("deposit_v2");
const COMP_DEF_OFFSET_PERP: u32 = comp_def_offset("perp_v3");
const COMP_DEF_OFFSET_LIQUIDATE: u32 = comp_def_offset("liquidate_v3");
const COMP_DEF_OFFSET_SETTLE: u32 = comp_def_offset("settle_epoch_v3");

/// Right after the discriminator: nonce ‖ ciphertexts, as in shade_pool.
const ENC_OFFSET: u32 = 8;
const BAL_LEN: u32 = 16 + 32 * 3;
const FLOW_LEN: u32 = 16 + 32 * 6;
const POS_CTS: usize = 2;
const BOOK_CTS: usize = 6;
const POS_LEN: u32 = 16 + 32 * POS_CTS as u32;
const BOOK_LEN: u32 = 16 + 32 * BOOK_CTS as u32;

declare_id!("8e86tUEm8EX1B1yi3pSiTdQMxcdGJcwzJp8j8hWF6fsk");

#[arcium_program]
pub mod perps_bench {
    use super::*;

    pub fn init_deposit_comp_def(ctx: Context<InitDepositCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, None)
    }
    pub fn init_perp_comp_def(ctx: Context<InitPerpCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, None)
    }
    pub fn init_liquidate_comp_def(ctx: Context<InitLiquidateCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, None)
    }
    pub fn init_settle_epoch_comp_def(ctx: Context<InitSettleCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, None)
    }

    pub fn init_pool(_ctx: Context<InitPool>, _id: u64) -> Result<()> {
        Ok(())
    }

    pub fn init_trader(ctx: Context<InitTrader>, x25519: [u8; 32], keeper: [u8; 32]) -> Result<()> {
        ctx.accounts.ledger.x25519 = x25519;
        ctx.accounts.perp_ledger.keeper = keeper;
        Ok(())
    }

    /// Public prices, limits and reserves. The real program derives these from Pyth and the reserve.
    pub fn set_public(ctx: Context<SetPublic>, public: Public) -> Result<()> {
        ctx.accounts.book.public = public;
        Ok(())
    }

    // ---- deposit (only to fund a ledger) -------------------------------------------------------

    pub fn deposit(ctx: Context<Deposit>, computation_offset: u64, is_base: bool, amount: u64) -> Result<()> {
        let l = &ctx.accounts.ledger;
        let (ledger_key, pool_key) = (l.key(), ctx.accounts.pool.key());
        let args = ArgBuilder::new()
            .packed_account(ledger_key, ENC_OFFSET, BAL_LEN)
            .x25519_pubkey(l.x25519)
            .x25519_pubkey(l.x25519)
            .plaintext_bool(!l.funded)
            .plaintext_bool(is_base)
            .plaintext_u64(amount)
            .build();
        ctx.accounts.sign_pda_account.bump = ctx.bumps.sign_pda_account;
        let cb = DepositV2Callback::callback_ix(computation_offset, &ctx.accounts.mxe_account, &[writable(ledger_key), writable(pool_key)])?;
        queue_computation(ctx.accounts, computation_offset, args, vec![cb], 1, 0, 0)
    }

    #[arcium_callback(encrypted_ix = "deposit_v2")]
    pub fn deposit_v2_callback(ctx: Context<DepositV2Callback>, output: SignedComputationOutputs<DepositV2Output>) -> Result<()> {
        let o = match output.verify_output(&ctx.accounts.cluster_account, &ctx.accounts.computation_account) {
            Ok(DepositV2Output { field_0 }) => field_0,
            Err(_) => return Err(BenchError::Aborted.into()),
        };
        let l = &mut ctx.accounts.ledger;
        l.store((o.field_0.nonce, &o.field_0.ciphertexts), (o.field_1.nonce, &o.field_1.ciphertexts), (o.field_2.nonce, &o.field_2.ciphertexts), o.field_3);
        l.funded = true;
        Ok(())
    }

    // ---- perp ----------------------------------------------------------------------------------

    pub fn perp(ctx: Context<Perp>, computation_offset: u64, order_pubkey: [u8; 32], order_nonce: u128, order_cts: [[u8; 32]; 5]) -> Result<()> {
        let (l, pl, b) = (&ctx.accounts.ledger, &ctx.accounts.perp_ledger, &ctx.accounts.book);
        let (ledger, perp_ledger, pool, book) = (l.key(), pl.key(), ctx.accounts.pool.key(), b.key());
        let p = &b.public;
        let mut args = ArgBuilder::new()
            .packed_account(ledger, ENC_OFFSET, BAL_LEN)
            .packed_account(perp_ledger, ENC_OFFSET, POS_LEN)
            .x25519_pubkey(order_pubkey)
            .plaintext_u128(order_nonce)
            .encrypted_u8(order_cts[0])
            .encrypted_u8(order_cts[1])
            .encrypted_bool(order_cts[2])
            .encrypted_u64(order_cts[3])
            .encrypted_u64(order_cts[4])
            .x25519_pubkey(l.x25519)
            .x25519_pubkey(l.x25519)
            .x25519_pubkey(pl.keeper)
            .packed_account(pool, ENC_OFFSET, FLOW_LEN)
            .packed_account(book, ENC_OFFSET, BOOK_LEN)
            .plaintext_bool(!pl.used)
            .plaintext_bool(!b.used)
            .plaintext_bool(false);
        for v in p.ask.iter().chain(&p.bid).chain(&p.max_leverage_x100).chain(&p.max_side_value) {
            args = args.plaintext_u64(*v);
        }
        for v in [p.index_quote, p.index_base, p.reserve_quote, p.reserve_base, p.open_cap_quote, p.hold_quote, p.hold_base, p.fee_bps, p.max_profit_x100] {
            args = args.plaintext_u64(v);
        }
        ctx.accounts.sign_pda_account.bump = ctx.bumps.sign_pda_account;
        let cb = PerpV3Callback::callback_ix(computation_offset, &ctx.accounts.mxe_account, &[writable(ledger), writable(perp_ledger), writable(pool), writable(book)])?;
        queue_computation(ctx.accounts, computation_offset, args.build(), vec![cb], 1, 0, 0)
    }

    #[arcium_callback(encrypted_ix = "perp_v3")]
    pub fn perp_v3_callback(ctx: Context<PerpV3Callback>, output: SignedComputationOutputs<PerpV3Output>) -> Result<()> {
        let raw = output.verify_output_raw(&ctx.accounts.cluster_account, &ctx.accounts.computation_account)?;
        ctx.accounts.land(&mut &raw[..])?;
        ctx.accounts.book.used = true;
        Ok(())
    }

    // ---- liquidate -----------------------------------------------------------------------------

    /// `cu_price_micro`: the priority the keeper pays, to see whether it jumps a queue of orders.
    pub fn liquidate(ctx: Context<Liquidate>, computation_offset: u64, cu_price_micro: u64) -> Result<()> {
        let (l, pl, b) = (&ctx.accounts.ledger, &ctx.accounts.perp_ledger, &ctx.accounts.book);
        let (ledger, perp_ledger, pool, book) = (l.key(), pl.key(), ctx.accounts.pool.key(), b.key());
        let p = &b.public;
        let mut args = ArgBuilder::new()
            .packed_account(ledger, ENC_OFFSET, BAL_LEN)
            .packed_account(perp_ledger, ENC_OFFSET, POS_LEN)
            .x25519_pubkey(l.x25519)
            .x25519_pubkey(l.x25519)
            .x25519_pubkey(pl.keeper)
            .packed_account(pool, ENC_OFFSET, FLOW_LEN)
            .packed_account(book, ENC_OFFSET, BOOK_LEN);
        for v in p.mid.iter().chain(&p.maint_margin_bps) {
            args = args.plaintext_u64(*v);
        }
        for v in [p.index_quote, p.index_base, p.reserve_quote, p.reserve_base, p.liq_fee_bps, p.max_profit_x100] {
            args = args.plaintext_u64(v);
        }
        ctx.accounts.sign_pda_account.bump = ctx.bumps.sign_pda_account;
        let cb = LiquidateV3Callback::callback_ix(computation_offset, &ctx.accounts.mxe_account, &[writable(ledger), writable(perp_ledger), writable(pool), writable(book)])?;
        queue_computation(ctx.accounts, computation_offset, args.build(), vec![cb], 1, cu_price_micro, 0)
    }

    #[arcium_callback(encrypted_ix = "liquidate_v3")]
    pub fn liquidate_v3_callback(ctx: Context<LiquidateV3Callback>, output: SignedComputationOutputs<LiquidateV3Output>) -> Result<()> {
        let raw = output.verify_output_raw(&ctx.accounts.cluster_account, &ctx.accounts.computation_account)?;
        // The last output byte: whether it was underwater. If not, nothing is written.
        if raw[raw.len() - 1] == 0 {
            ctx.accounts.perp_ledger.healthy_checks += 1;
            return Ok(());
        }
        ctx.accounts.perp_ledger.liquidations += 1;
        ctx.accounts.land(&mut &raw[..])?;
        Ok(())
    }

    // ---- settle --------------------------------------------------------------------------------

    pub fn settle_epoch(ctx: Context<SettleEpoch>, computation_offset: u64) -> Result<()> {
        let (pool, book) = (ctx.accounts.pool.key(), ctx.accounts.book.key());
        let args = ArgBuilder::new()
            .packed_account(pool, ENC_OFFSET, FLOW_LEN)
            .plaintext_bool(!ctx.accounts.pool.flow_seeded)
            .packed_account(book, ENC_OFFSET, BOOK_LEN)
            .plaintext_bool(!ctx.accounts.book.used)
            .build();
        ctx.accounts.sign_pda_account.bump = ctx.bumps.sign_pda_account;
        // Stand-ins for the four token accounts and the token program settle also touches.
        let extra = |i: u8| CallbackAccount { pubkey: Pubkey::new_from_array([i; 32]), is_writable: false };
        let cb = SettleEpochV3Callback::callback_ix(
            computation_offset,
            &ctx.accounts.mxe_account,
            &[writable(pool), writable(book), extra(201), extra(202), extra(203), extra(204), extra(205)],
        )?;
        queue_computation(ctx.accounts, computation_offset, args, vec![cb], 1, 0, 0)
    }

    #[arcium_callback(encrypted_ix = "settle_epoch_v3")]
    pub fn settle_epoch_v3_callback(ctx: Context<SettleEpochV3Callback>, output: SignedComputationOutputs<SettleEpochV3Output>) -> Result<()> {
        let o = match output.verify_output(&ctx.accounts.cluster_account, &ctx.accounts.computation_account) {
            Ok(SettleEpochV3Output { field_0 }) => field_0,
            Err(_) => return Err(BenchError::Aborted.into()),
        };
        let a = ctx.accounts;
        (a.pool.flow_nonce, a.pool.flow) = (o.field_0.nonce, o.field_0.ciphertexts);
        a.pool.flow_seeded = true;
        a.pool.settles += 1;
        a.pool.net = [o.field_1 as u64, o.field_2, o.field_3 as u64, o.field_4];
        a.book.revealed = o.field_7;
        Ok(())
    }
}

/// The next value of a verified output. perp_v3 and liquidate_v3 return about 1.5 KB, and Arcium's
/// typed `verify_output` copies it past Solana's 4 KB stack frame, so read the bytes field by field.
#[inline(never)]
fn take<const N: usize>(raw: &mut &[u8], out: &mut [[u8; 32]; N]) -> Result<()> {
    for ct in out.iter_mut() {
        *ct = AnchorDeserialize::deserialize(raw)?;
    }
    Ok(())
}
/// Enc<Mxe, _>: nonce ‖ ciphertexts.
fn take_mxe<const N: usize>(raw: &mut &[u8], nonce: &mut u128, out: &mut [[u8; 32]; N]) -> Result<()> {
    *nonce = AnchorDeserialize::deserialize(raw)?;
    take(raw, out)
}
/// Enc<Shared, _>: the reader's key ‖ nonce ‖ ciphertexts.
fn take_shared<const N: usize>(raw: &mut &[u8], nonce: &mut u128, out: &mut [[u8; 32]; N]) -> Result<()> {
    let _key = <[u8; 32]>::deserialize(raw)?;
    take_mxe(raw, nonce, out)
}

/// perp_v3 and liquidate_v3 return the same ten values, in this order.
fn land_position(l: &mut Ledger, p: &mut PerpLedger, pool: &mut Pool, book: &mut Book, raw: &mut &[u8]) -> Result<()> {
    take_mxe(raw, &mut l.nonce, &mut l.cts)?;
    take_shared(raw, &mut l.opening_nonce, &mut l.opening)?;
    take_shared(raw, &mut l.agent_nonce, &mut l.agent_opening)?;
    take_mxe(raw, &mut p.nonce, &mut p.cts)?;
    take_shared(raw, &mut p.opening_nonce, &mut p.opening)?;
    take_shared(raw, &mut p.keeper_nonce, &mut p.keeper_copy)?;
    take_mxe(raw, &mut pool.flow_nonce, &mut pool.flow)?;
    take_mxe(raw, &mut book.nonce, &mut book.cts)?;
    l.commitment = AnchorDeserialize::deserialize(raw)?;
    p.commitment = AnchorDeserialize::deserialize(raw)?;
    p.used = true;
    Ok(())
}
impl PerpV3Callback<'_> {
    fn land(&mut self, raw: &mut &[u8]) -> Result<()> {
        land_position(&mut self.ledger, &mut self.perp_ledger, &mut self.pool, &mut self.book, raw)
    }
}
impl LiquidateV3Callback<'_> {
    fn land(&mut self, raw: &mut &[u8]) -> Result<()> {
        land_position(&mut self.ledger, &mut self.perp_ledger, &mut self.pool, &mut self.book, raw)
    }
}

fn writable(pubkey: Pubkey) -> CallbackAccount {
    CallbackAccount { pubkey, is_writable: true }
}

// ---- state ---------------------------------------------------------------------------------------

#[account]
#[derive(InitSpace)]
pub struct Pool {
    pub flow_nonce: u128,
    pub flow: [[u8; 32]; 6],
    pub flow_seeded: bool,
    pub settles: u32,
    /// The last settle's (quote net in?, quote, base net in?, base).
    pub net: [u64; 4],
}

#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Default)]
pub struct Public {
    pub ask: [u64; 3],
    pub bid: [u64; 3],
    pub mid: [u64; 3],
    pub max_leverage_x100: [u64; 3],
    pub maint_margin_bps: [u64; 3],
    pub max_side_value: [u64; 3],
    pub index_quote: u64,
    pub index_base: u64,
    pub reserve_quote: u64,
    pub reserve_base: u64,
    pub open_cap_quote: u64,
    pub hold_quote: u64,
    pub hold_base: u64,
    pub fee_bps: u64,
    pub liq_fee_bps: u64,
    pub max_profit_x100: u64,
}

#[account]
#[derive(InitSpace)]
pub struct Book {
    pub nonce: u128,
    pub cts: [[u8; 32]; BOOK_CTS],
    pub used: bool,
    pub public: Public,
    /// What the last settle revealed: six per market (long size, value, collateral, short size, value, collateral).
    pub revealed: [u64; 18],
}

#[account]
#[derive(InitSpace)]
pub struct Ledger {
    pub nonce: u128,
    pub cts: [[u8; 32]; 3],
    pub x25519: [u8; 32],
    pub funded: bool,
    pub opening_nonce: u128,
    pub opening: [[u8; 32]; 5],
    pub agent_nonce: u128,
    pub agent_opening: [[u8; 32]; 5],
    pub commitment: [u8; 32],
}
impl Ledger {
    fn store(&mut self, bal: (u128, &[[u8; 32]; 3]), own: (u128, &[[u8; 32]; 5]), agent: (u128, &[[u8; 32]; 5]), commitment: [u8; 32]) {
        self.nonce = bal.0;
        self.cts = *bal.1;
        self.opening_nonce = own.0;
        self.opening = *own.1;
        self.agent_nonce = agent.0;
        self.agent_opening = *agent.1;
        self.commitment = commitment;
    }
}

#[account]
#[derive(InitSpace)]
pub struct PerpLedger {
    pub nonce: u128,
    pub cts: [[u8; 32]; POS_CTS],
    pub used: bool,
    pub keeper: [u8; 32],
    pub opening_nonce: u128,
    pub opening: [[u8; 32]; 8],
    pub keeper_nonce: u128,
    pub keeper_copy: [[u8; 32]; POS_CTS],
    pub commitment: [u8; 32],
    pub liquidations: u32,
    pub healthy_checks: u32,
}
#[derive(Accounts)]
#[instruction(id: u64)]
pub struct InitPool<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(init, payer = payer, space = 8 + Pool::INIT_SPACE, seeds = [b"pool", id.to_le_bytes().as_ref()], bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(init, payer = payer, space = 8 + Book::INIT_SPACE, seeds = [b"book", pool.key().as_ref()], bump)]
    pub book: Box<Account<'info, Book>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct InitTrader<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub pool: Box<Account<'info, Pool>>,
    #[account(init, payer = payer, space = 8 + Ledger::INIT_SPACE, seeds = [b"ledger", pool.key().as_ref(), payer.key().as_ref()], bump)]
    pub ledger: Box<Account<'info, Ledger>>,
    #[account(init, payer = payer, space = 8 + PerpLedger::INIT_SPACE, seeds = [b"perp", ledger.key().as_ref()], bump)]
    pub perp_ledger: Box<Account<'info, PerpLedger>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SetPublic<'info> {
    #[account(mut)]
    pub book: Box<Account<'info, Book>>,
}

// `$payer` is passed in (always `payer`) so the field and the call site's seeds share one
// hygiene context: an identifier declared inside a macro_rules body is invisible to tokens
// written at the call site.
macro_rules! queue_accounts {
    ($name:ident, $ix:literal, $offset:ident, $payer:ident, { $($extra:tt)* }) => {
        #[queue_computation_accounts($ix, $payer)]
        #[derive(Accounts)]
        #[instruction(computation_offset: u64)]
        pub struct $name<'info> {
            #[account(mut)]
            pub $payer: Signer<'info>,
            #[account(init_if_needed, space = 9, payer = $payer, seeds = [&SIGN_PDA_SEED], bump, address = derive_sign_pda!())]
            pub sign_pda_account: Account<'info, ArciumSignerAccount>,
            #[account(address = derive_mxe_pda!())]
            pub mxe_account: Box<Account<'info, MXEAccount>>,
            #[account(mut, address = derive_mempool_pda!(mxe_account))]
            /// CHECK: checked by the arcium program.
            pub mempool_account: UncheckedAccount<'info>,
            #[account(mut, address = derive_execpool_pda!(mxe_account))]
            /// CHECK: checked by the arcium program.
            pub executing_pool: UncheckedAccount<'info>,
            #[account(mut, address = derive_comp_pda!(computation_offset, mxe_account))]
            /// CHECK: checked by the arcium program.
            pub computation_account: UncheckedAccount<'info>,
            #[account(address = derive_comp_def_pda!($offset))]
            pub comp_def_account: Box<Account<'info, ComputationDefinitionAccount>>,
            #[account(mut, address = derive_cluster_pda!(mxe_account))]
            pub cluster_account: Box<Account<'info, Cluster>>,
            #[account(mut, address = ARCIUM_FEE_POOL_ACCOUNT_ADDRESS)]
            pub pool_account: Account<'info, FeePool>,
            #[account(mut, address = ARCIUM_CLOCK_ACCOUNT_ADDRESS)]
            pub clock_account: Account<'info, ClockAccount>,
            pub system_program: Program<'info, System>,
            pub arcium_program: Program<'info, Arcium>,
            $($extra)*
        }
    };
}

macro_rules! callback_accounts {
    ($name:ident, $ix:literal, $offset:ident, { $($extra:tt)* }) => {
        #[callback_accounts($ix)]
        #[derive(Accounts)]
        pub struct $name<'info> {
            pub arcium_program: Program<'info, Arcium>,
            #[account(address = derive_comp_def_pda!($offset))]
            pub comp_def_account: Account<'info, ComputationDefinitionAccount>,
            #[account(address = derive_mxe_pda!())]
            pub mxe_account: Account<'info, MXEAccount>,
            /// CHECK: validated by the Arcium program; verify_output reads slot data from it.
            pub computation_account: UncheckedAccount<'info>,
            #[account(address = derive_cluster_pda!(mxe_account))]
            pub cluster_account: Account<'info, Cluster>,
            #[account(address = ::arcium_anchor::solana_instructions_sysvar::ID)]
            /// CHECK: checked by the account constraint.
            pub instructions_sysvar: UncheckedAccount<'info>,
            $($extra)*
        }
    };
}

macro_rules! comp_def_accounts {
    ($name:ident, $ix:literal) => {
        #[init_computation_definition_accounts($ix, payer)]
        #[derive(Accounts)]
        pub struct $name<'info> {
            #[account(mut)]
            pub payer: Signer<'info>,
            #[account(mut, address = derive_mxe_pda!())]
            pub mxe_account: Box<Account<'info, MXEAccount>>,
            #[account(mut)]
            /// CHECK: checked by the arcium program; not initialized yet.
            pub comp_def_account: UncheckedAccount<'info>,
            #[account(mut, address = derive_mxe_lut_pda!(mxe_account.lut_offset_slot))]
            /// CHECK: checked by the arcium program.
            pub address_lookup_table: UncheckedAccount<'info>,
            #[account(address = LUT_PROGRAM_ID)]
            /// CHECK: the Address Lookup Table program.
            pub lut_program: UncheckedAccount<'info>,
            pub arcium_program: Program<'info, Arcium>,
            pub system_program: Program<'info, System>,
        }
    };
}

comp_def_accounts!(InitDepositCompDef, "deposit_v2");
comp_def_accounts!(InitPerpCompDef, "perp_v3");
comp_def_accounts!(InitLiquidateCompDef, "liquidate_v3");
comp_def_accounts!(InitSettleCompDef, "settle_epoch_v3");

queue_accounts!(Deposit, "deposit_v2", COMP_DEF_OFFSET_DEPOSIT, payer, {
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut)]
    pub ledger: Box<Account<'info, Ledger>>,
});
// The two reserves are what the real handler reads for its limits.
queue_accounts!(Perp, "perp_v3", COMP_DEF_OFFSET_PERP, payer, {
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut)]
    pub ledger: Box<Account<'info, Ledger>>,
    #[account(mut)]
    pub perp_ledger: Box<Account<'info, PerpLedger>>,
    #[account(mut)]
    pub book: Box<Account<'info, Book>>,
    /// CHECK: a stand-in for size.
    pub reserve_base: UncheckedAccount<'info>,
    /// CHECK: a stand-in for size.
    pub reserve_quote: UncheckedAccount<'info>,
});
queue_accounts!(Liquidate, "liquidate_v3", COMP_DEF_OFFSET_LIQUIDATE, payer, {
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut)]
    pub ledger: Box<Account<'info, Ledger>>,
    #[account(mut)]
    pub perp_ledger: Box<Account<'info, PerpLedger>>,
    #[account(mut)]
    pub book: Box<Account<'info, Book>>,
    /// CHECK: a stand-in for size.
    pub reserve_base: UncheckedAccount<'info>,
    /// CHECK: a stand-in for size.
    pub reserve_quote: UncheckedAccount<'info>,
});
queue_accounts!(SettleEpoch, "settle_epoch_v3", COMP_DEF_OFFSET_SETTLE, payer, {
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut)]
    pub book: Box<Account<'info, Book>>,
});

callback_accounts!(DepositV2Callback, "deposit_v2", COMP_DEF_OFFSET_DEPOSIT, {
    #[account(mut)]
    pub ledger: Box<Account<'info, Ledger>>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
});
callback_accounts!(PerpV3Callback, "perp_v3", COMP_DEF_OFFSET_PERP, {
    #[account(mut)]
    pub ledger: Box<Account<'info, Ledger>>,
    #[account(mut)]
    pub perp_ledger: Box<Account<'info, PerpLedger>>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut)]
    pub book: Box<Account<'info, Book>>,
});
callback_accounts!(LiquidateV3Callback, "liquidate_v3", COMP_DEF_OFFSET_LIQUIDATE, {
    #[account(mut)]
    pub ledger: Box<Account<'info, Ledger>>,
    #[account(mut)]
    pub perp_ledger: Box<Account<'info, PerpLedger>>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut)]
    pub book: Box<Account<'info, Book>>,
});
callback_accounts!(SettleEpochV3Callback, "settle_epoch_v3", COMP_DEF_OFFSET_SETTLE, {
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut)]
    pub book: Box<Account<'info, Book>>,
    /// CHECK: a stand-in for size.
    pub custody_base: UncheckedAccount<'info>,
    /// CHECK: a stand-in for size.
    pub custody_quote: UncheckedAccount<'info>,
    /// CHECK: a stand-in for size.
    pub reserve_base: UncheckedAccount<'info>,
    /// CHECK: a stand-in for size.
    pub reserve_quote: UncheckedAccount<'info>,
    /// CHECK: a stand-in for size.
    pub token_program: UncheckedAccount<'info>,
});

#[error_code]
pub enum BenchError {
    #[msg("the cluster aborted the computation")]
    Aborted,
}
