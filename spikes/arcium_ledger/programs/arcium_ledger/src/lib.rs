// Spike program for docs/arcium-spike.md: an encrypted per-user ledger, batched swaps against a
// pool, and the commitment escape hatch (phase 1 decision 4 of the move to Solana, in ROADMAP.md).
//
// Simplifications, on purpose (this is not the production program):
//   - Custody is two public counters on the pool, not SPL token accounts. Token transfers are
//     standard and not what the spike is testing.
//   - Anyone can init the pool and settle an epoch; no authority, no timelock.
//   - The stall window is a pool parameter (in slots) so a test can trigger exit mode quickly.
use anchor_lang::prelude::*;
use arcium_anchor::prelude::*;
use arcium_client::idl::arcium::types::{CallbackAccount, CircuitSource, OffChainCircuitSource};
use arcium_macros::circuit_hash;
use sha3::{Digest, Sha3_256};

const COMP_DEF_OFFSET_DEPOSIT: u32 = comp_def_offset("deposit");
const COMP_DEF_OFFSET_SWAP: u32 = comp_def_offset("swap");
const COMP_DEF_OFFSET_SETTLE_EPOCH: u32 = comp_def_offset("settle_epoch");
const COMP_DEF_OFFSET_WITHDRAW: u32 = comp_def_offset("withdraw");

/// Byte offset of an Enc<Mxe> blob (nonce ‖ ciphertexts) inside an account: right after Anchor's
/// 8-byte discriminator. Read at execution time with packed_account, so a computation always sees
/// the state the previous callback wrote, never a nonce captured when it was queued.
const ENC_OFFSET: u32 = 8;
const BAL_LEN: u32 = 16 + 32 * 2;
const FLOW_LEN: u32 = 16 + 32 * 4;

/// Circuits are stored off chain, in a GitHub release of this repo; on chain they would lock about
/// 24.6 SOL of rent (docs/arcium-spike.md). ARX nodes fetch the file and refuse it unless its SHA-256
/// equals the hash compiled in here by `circuit_hash!` (from build/<name>.hash), so the host can
/// make a circuit unavailable but cannot change it. Rebuilding a circuit changes its hash: upload
/// the new files under a new tag and bump this URL.
const CIRCUIT_BASE_URL: &str = "https://github.com/s-singh18/shadegpt/releases/download/arcium-circuits-spike-v1";

fn off_chain(name: &str, hash: [u8; 32]) -> Option<CircuitSource> {
    Some(CircuitSource::OffChain(OffChainCircuitSource { source: format!("{CIRCUIT_BASE_URL}/{name}.arcis"), hash }))
}

declare_id!("8XRNa6AsrEGFptYaKZ8VjBKw8CkeKJ8YuWEte5ndS8xr");

#[arcium_program]
pub mod arcium_ledger {
    use super::*;

    // ---- computation definitions ---------------------------------------------------------------

    pub fn init_deposit_comp_def(ctx: Context<InitDepositCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, off_chain("deposit", circuit_hash!("deposit")))?;
        Ok(())
    }
    pub fn init_swap_comp_def(ctx: Context<InitSwapCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, off_chain("swap", circuit_hash!("swap")))?;
        Ok(())
    }
    pub fn init_settle_epoch_comp_def(ctx: Context<InitSettleEpochCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, off_chain("settle_epoch", circuit_hash!("settle_epoch")))?;
        Ok(())
    }
    pub fn init_withdraw_comp_def(ctx: Context<InitWithdrawCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, off_chain("withdraw", circuit_hash!("withdraw")))?;
        Ok(())
    }

    // ---- setup ---------------------------------------------------------------------------------

    /// `lp_usdc`/`lp_sol`: the LPs' starting liquidity, the pool's side of every swap.
    pub fn init_pool(ctx: Context<InitPool>, stall_slots: u64, lp_usdc: u64, lp_sol: u64) -> Result<()> {
        let p = &mut ctx.accounts.pool;
        p.stall_slots = stall_slots;
        p.custody_usdc = lp_usdc;
        p.custody_sol = lp_sol;
        p.bump = ctx.bumps.pool;
        Ok(())
    }

    pub fn init_ledger(ctx: Context<InitLedger>, x25519: [u8; 32]) -> Result<()> {
        let l = &mut ctx.accounts.ledger;
        l.owner = ctx.accounts.owner.key();
        l.x25519 = x25519;
        l.bump = ctx.bumps.ledger;
        Ok(())
    }

    // ---- deposit -------------------------------------------------------------------------------

    pub fn deposit(ctx: Context<Deposit>, computation_offset: u64, is_sol: bool, amount: u64) -> Result<()> {
        let pool = &mut ctx.accounts.pool;
        let l = &mut ctx.accounts.ledger;
        require!(!pool.exit_mode, ErrorCode::ExitMode);
        require!(l.pending_since == 0, ErrorCode::Pending);
        // Custody moves now; the encrypted credit lands at the callback. Until then the amount is
        // held as a public pending deposit, which exit mode refunds if the callback never comes.
        if is_sol {
            pool.custody_sol += amount;
            l.pending_sol = amount;
        } else {
            pool.custody_usdc += amount;
            l.pending_usdc = amount;
        }
        l.pending_since = Clock::get()?.slot;
        let ledger_key = l.key();
        let args = ArgBuilder::new()
            .packed_account(ledger_key, ENC_OFFSET, BAL_LEN)
            .x25519_pubkey(l.x25519)
            .plaintext_bool(!l.funded)
            .plaintext_bool(is_sol)
            .plaintext_u64(amount)
            .build();
        ctx.accounts.sign_pda_account.bump = ctx.bumps.sign_pda_account;
        queue_computation(
            ctx.accounts,
            computation_offset,
            args,
            vec![DepositCallback::callback_ix(
                computation_offset,
                &ctx.accounts.mxe_account,
                &[writable(ledger_key), writable(ctx.accounts.pool.key())],
            )?],
            1,
            0,
            0,
        )?;
        Ok(())
    }

    #[arcium_callback(encrypted_ix = "deposit")]
    pub fn deposit_callback(ctx: Context<DepositCallback>, output: SignedComputationOutputs<DepositOutput>) -> Result<()> {
        let o = match output.verify_output(&ctx.accounts.cluster_account, &ctx.accounts.computation_account) {
            Ok(DepositOutput { field_0 }) => field_0,
            Err(_) => return Err(ErrorCode::AbortedComputation.into()),
        };
        let pool = &mut ctx.accounts.pool;
        // A callback that arrives after exit mode began changes nothing: the user is already being
        // paid out from the last commitment plus their public pending amounts.
        if pool.exit_mode {
            return Ok(());
        }
        pool.last_callback_slot = Clock::get()?.slot;
        let l = &mut ctx.accounts.ledger;
        l.store_balances(o.field_0.nonce, o.field_0.ciphertexts);
        l.store_opening(o.field_1.nonce, o.field_1.ciphertexts);
        l.commitment = o.field_2;
        l.funded = true;
        l.clear_pending();
        emit!(Updated { ledger: l.key(), commitment: l.commitment });
        Ok(())
    }

    // ---- swap ----------------------------------------------------------------------------------

    /// `order_pubkey`/`order_nonce`/`order_cts`: the user's Enc<Shared, Order> (buy_sol, amount).
    pub fn swap(
        ctx: Context<Swap>,
        computation_offset: u64,
        order_pubkey: [u8; 32],
        order_nonce: u128,
        order_cts: [[u8; 32]; 2],
        price: u64,
    ) -> Result<()> {
        let pool = &ctx.accounts.pool;
        let l = &mut ctx.accounts.ledger;
        require!(!pool.exit_mode, ErrorCode::ExitMode);
        require!(pool.flow_seeded, ErrorCode::NotSeeded);
        require!(l.funded, ErrorCode::NotFunded);
        require!(l.pending_since == 0, ErrorCode::Pending);
        // The opening goes back to the key the order was encrypted with; it must be the ledger's.
        require!(order_pubkey == l.x25519, ErrorCode::WrongKey);
        l.pending_since = Clock::get()?.slot;
        let ledger_key = l.key();
        let pool_key = pool.key();
        let args = ArgBuilder::new()
            .packed_account(ledger_key, ENC_OFFSET, BAL_LEN)
            .x25519_pubkey(order_pubkey)
            .plaintext_u128(order_nonce)
            .encrypted_bool(order_cts[0])
            .encrypted_u64(order_cts[1])
            .packed_account(pool_key, ENC_OFFSET, FLOW_LEN)
            .plaintext_u64(price)
            .build();
        ctx.accounts.sign_pda_account.bump = ctx.bumps.sign_pda_account;
        queue_computation(
            ctx.accounts,
            computation_offset,
            args,
            vec![SwapCallback::callback_ix(computation_offset, &ctx.accounts.mxe_account, &[writable(ledger_key), writable(pool_key)])?],
            1,
            0,
            0,
        )?;
        Ok(())
    }

    #[arcium_callback(encrypted_ix = "swap")]
    pub fn swap_callback(ctx: Context<SwapCallback>, output: SignedComputationOutputs<SwapOutput>) -> Result<()> {
        let o = match output.verify_output(&ctx.accounts.cluster_account, &ctx.accounts.computation_account) {
            Ok(SwapOutput { field_0 }) => field_0,
            Err(_) => return Err(ErrorCode::AbortedComputation.into()),
        };
        let pool = &mut ctx.accounts.pool;
        if pool.exit_mode {
            return Ok(());
        }
        pool.last_callback_slot = Clock::get()?.slot;
        pool.flow_nonce = o.field_2.nonce;
        pool.flow = o.field_2.ciphertexts;
        let l = &mut ctx.accounts.ledger;
        l.store_balances(o.field_0.nonce, o.field_0.ciphertexts);
        l.store_opening(o.field_1.nonce, o.field_1.ciphertexts);
        l.commitment = o.field_3;
        l.clear_pending();
        emit!(Updated { ledger: l.key(), commitment: l.commitment });
        Ok(())
    }

    // ---- settle --------------------------------------------------------------------------------

    pub fn settle_epoch(ctx: Context<SettleEpoch>, computation_offset: u64) -> Result<()> {
        let pool = &ctx.accounts.pool;
        require!(!pool.exit_mode, ErrorCode::ExitMode);
        let pool_key = pool.key();
        let args = ArgBuilder::new()
            .packed_account(pool_key, ENC_OFFSET, FLOW_LEN)
            .plaintext_bool(!pool.flow_seeded)
            .build();
        ctx.accounts.sign_pda_account.bump = ctx.bumps.sign_pda_account;
        queue_computation(
            ctx.accounts,
            computation_offset,
            args,
            vec![SettleEpochCallback::callback_ix(computation_offset, &ctx.accounts.mxe_account, &[writable(pool_key)])?],
            1,
            0,
            0,
        )?;
        Ok(())
    }

    #[arcium_callback(encrypted_ix = "settle_epoch")]
    pub fn settle_epoch_callback(ctx: Context<SettleEpochCallback>, output: SignedComputationOutputs<SettleEpochOutput>) -> Result<()> {
        let o = match output.verify_output(&ctx.accounts.cluster_account, &ctx.accounts.computation_account) {
            Ok(SettleEpochOutput { field_0 }) => field_0,
            Err(_) => return Err(ErrorCode::AbortedComputation.into()),
        };
        let pool = &mut ctx.accounts.pool;
        if pool.exit_mode {
            return Ok(());
        }
        pool.last_callback_slot = Clock::get()?.slot;
        pool.flow_nonce = o.field_0.nonce;
        pool.flow = o.field_0.ciphertexts;
        pool.flow_seeded = true;
        pool.epoch += 1;
        emit!(EpochSettled {
            epoch: pool.epoch,
            usdc_net_in: o.field_1,
            usdc_amount: o.field_2,
            sol_net_in: o.field_3,
            sol_amount: o.field_4,
        });
        Ok(())
    }

    // ---- withdraw ------------------------------------------------------------------------------

    pub fn withdraw(ctx: Context<Withdraw>, computation_offset: u64, is_sol: bool, amount: u64) -> Result<()> {
        let pool = &ctx.accounts.pool;
        let l = &mut ctx.accounts.ledger;
        require!(!pool.exit_mode, ErrorCode::ExitMode);
        require!(l.funded, ErrorCode::NotFunded);
        require!(l.pending_since == 0, ErrorCode::Pending);
        l.pending_since = Clock::get()?.slot;
        l.pending_withdraw_sol = is_sol;
        l.pending_withdraw = amount;
        let ledger_key = l.key();
        let args = ArgBuilder::new()
            .packed_account(ledger_key, ENC_OFFSET, BAL_LEN)
            .x25519_pubkey(l.x25519)
            .plaintext_bool(is_sol)
            .plaintext_u64(amount)
            .build();
        ctx.accounts.sign_pda_account.bump = ctx.bumps.sign_pda_account;
        queue_computation(
            ctx.accounts,
            computation_offset,
            args,
            vec![WithdrawCallback::callback_ix(
                computation_offset,
                &ctx.accounts.mxe_account,
                &[writable(ledger_key), writable(ctx.accounts.pool.key())],
            )?],
            1,
            0,
            0,
        )?;
        Ok(())
    }

    #[arcium_callback(encrypted_ix = "withdraw")]
    pub fn withdraw_callback(ctx: Context<WithdrawCallback>, output: SignedComputationOutputs<WithdrawOutput>) -> Result<()> {
        let o = match output.verify_output(&ctx.accounts.cluster_account, &ctx.accounts.computation_account) {
            Ok(WithdrawOutput { field_0 }) => field_0,
            Err(_) => return Err(ErrorCode::AbortedComputation.into()),
        };
        let pool = &mut ctx.accounts.pool;
        if pool.exit_mode {
            return Ok(());
        }
        pool.last_callback_slot = Clock::get()?.slot;
        let l = &mut ctx.accounts.ledger;
        let ok = o.field_3;
        if ok {
            // Spike custody: a counter. The real program transfers from the vault to the owner here.
            if l.pending_withdraw_sol {
                pool.custody_sol -= l.pending_withdraw;
            } else {
                pool.custody_usdc -= l.pending_withdraw;
            }
        }
        l.store_balances(o.field_0.nonce, o.field_0.ciphertexts);
        l.store_opening(o.field_1.nonce, o.field_1.ciphertexts);
        l.commitment = o.field_2;
        emit!(Withdrawn { ledger: l.key(), ok, is_sol: l.pending_withdraw_sol, amount: l.pending_withdraw });
        l.clear_pending();
        Ok(())
    }

    // ---- escape hatch --------------------------------------------------------------------------

    /// Anyone may call this once `ledger` has had a request pending for `stall_slots` with no
    /// callback of any kind landing since it was queued. One-way.
    pub fn enter_exit_mode(ctx: Context<EnterExitMode>) -> Result<()> {
        let pool = &mut ctx.accounts.pool;
        let l = &ctx.accounts.ledger;
        let now = Clock::get()?.slot;
        require!(!pool.exit_mode, ErrorCode::ExitMode);
        require!(l.pending_since != 0, ErrorCode::NothingPending);
        require!(now >= l.pending_since + pool.stall_slots, ErrorCode::NotStalled);
        require!(pool.last_callback_slot < l.pending_since, ErrorCode::NotStalled);
        pool.exit_mode = true;
        emit!(ExitModeEntered { slot: now, stalled_ledger: l.key() });
        Ok(())
    }

    /// The owner opens their last commitment and is paid it, plus any public pending deposit.
    pub fn exit_withdraw(ctx: Context<ExitWithdraw>, usdc: u64, sol: u64, salt: u128) -> Result<()> {
        let pool = &mut ctx.accounts.pool;
        let l = &mut ctx.accounts.ledger;
        require!(pool.exit_mode, ErrorCode::NotExitMode);
        require!(!l.exited, ErrorCode::AlreadyExited);
        let (pay_usdc, pay_sol) = if l.funded {
            require!(commitment(usdc, sol, salt) == l.commitment, ErrorCode::BadOpening);
            (usdc, sol)
        } else {
            (0, 0)
        };
        let pay_usdc = pay_usdc + l.pending_usdc;
        let pay_sol = pay_sol + l.pending_sol;
        pool.custody_usdc = pool.custody_usdc.checked_sub(pay_usdc).ok_or(ErrorCode::Insolvent)?;
        pool.custody_sol = pool.custody_sol.checked_sub(pay_sol).ok_or(ErrorCode::Insolvent)?;
        l.exited = true;
        emit!(Exited { ledger: l.key(), usdc: pay_usdc, sol: pay_sol });
        Ok(())
    }
}

/// SHA3-256(usdc_le8 ‖ sol_le8 ‖ salt_le16): the same 32 bytes the circuit hashes.
pub fn commitment(usdc: u64, sol: u64, salt: u128) -> [u8; 32] {
    let mut msg = [0u8; 32];
    msg[..8].copy_from_slice(&usdc.to_le_bytes());
    msg[8..16].copy_from_slice(&sol.to_le_bytes());
    msg[16..].copy_from_slice(&salt.to_le_bytes());
    Sha3_256::digest(msg).into()
}

fn writable(pubkey: Pubkey) -> CallbackAccount {
    CallbackAccount { pubkey, is_writable: true }
}

// ---- state ---------------------------------------------------------------------------------------

#[account]
#[derive(InitSpace)]
pub struct Pool {
    // Must stay first: ENC_OFFSET points at these two fields.
    pub flow_nonce: u128,
    pub flow: [[u8; 32]; 4],
    pub flow_seeded: bool,
    pub custody_usdc: u64,
    pub custody_sol: u64,
    pub last_callback_slot: u64,
    pub stall_slots: u64,
    pub exit_mode: bool,
    pub epoch: u64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Ledger {
    // Must stay first: ENC_OFFSET points at these two fields.
    pub bal_nonce: u128,
    pub bal: [[u8; 32]; 2],
    pub opening_nonce: u128,
    /// Enc<Shared, Opening>: usdc, sol, salt, ok. Only the owner's x25519 key opens it.
    pub opening: [[u8; 32]; 4],
    pub commitment: [u8; 32],
    pub owner: Pubkey,
    pub x25519: [u8; 32],
    pub funded: bool,
    pub pending_since: u64,
    pub pending_usdc: u64,
    pub pending_sol: u64,
    pub pending_withdraw: u64,
    pub pending_withdraw_sol: bool,
    pub exited: bool,
    pub bump: u8,
}

impl Ledger {
    fn store_balances(&mut self, nonce: u128, cts: [[u8; 32]; 2]) {
        self.bal_nonce = nonce;
        self.bal = cts;
    }
    fn store_opening(&mut self, nonce: u128, cts: [[u8; 32]; 4]) {
        self.opening_nonce = nonce;
        self.opening = cts;
    }
    fn clear_pending(&mut self) {
        self.pending_since = 0;
        self.pending_usdc = 0;
        self.pending_sol = 0;
        self.pending_withdraw = 0;
        self.pending_withdraw_sol = false;
    }
}

// ---- accounts: setup -----------------------------------------------------------------------------

#[derive(Accounts)]
pub struct InitPool<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(init, payer = payer, space = 8 + Pool::INIT_SPACE, seeds = [b"pool"], bump)]
    pub pool: Account<'info, Pool>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct InitLedger<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(init, payer = owner, space = 8 + Ledger::INIT_SPACE, seeds = [b"ledger", owner.key().as_ref()], bump)]
    pub ledger: Account<'info, Ledger>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct EnterExitMode<'info> {
    pub caller: Signer<'info>,
    #[account(mut, seeds = [b"pool"], bump = pool.bump)]
    pub pool: Account<'info, Pool>,
    pub ledger: Account<'info, Ledger>,
}

#[derive(Accounts)]
pub struct ExitWithdraw<'info> {
    pub owner: Signer<'info>,
    #[account(mut, seeds = [b"pool"], bump = pool.bump)]
    pub pool: Account<'info, Pool>,
    #[account(mut, seeds = [b"ledger", owner.key().as_ref()], bump = ledger.bump, has_one = owner)]
    pub ledger: Account<'info, Ledger>,
}

// ---- accounts: queue / callback / comp def, one set per circuit --------------------------------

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

comp_def_accounts!(InitDepositCompDef, "deposit");
comp_def_accounts!(InitSwapCompDef, "swap");
comp_def_accounts!(InitSettleEpochCompDef, "settle_epoch");
comp_def_accounts!(InitWithdrawCompDef, "withdraw");

queue_accounts!(Deposit, "deposit", COMP_DEF_OFFSET_DEPOSIT, payer, {
    #[account(mut, seeds = [b"pool"], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, seeds = [b"ledger", payer.key().as_ref()], bump = ledger.bump, constraint = ledger.owner == payer.key())]
    pub ledger: Box<Account<'info, Ledger>>,
});
queue_accounts!(Swap, "swap", COMP_DEF_OFFSET_SWAP, payer, {
    #[account(seeds = [b"pool"], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, seeds = [b"ledger", payer.key().as_ref()], bump = ledger.bump, constraint = ledger.owner == payer.key())]
    pub ledger: Box<Account<'info, Ledger>>,
});
queue_accounts!(SettleEpoch, "settle_epoch", COMP_DEF_OFFSET_SETTLE_EPOCH, payer, {
    #[account(seeds = [b"pool"], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
});
queue_accounts!(Withdraw, "withdraw", COMP_DEF_OFFSET_WITHDRAW, payer, {
    #[account(seeds = [b"pool"], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, seeds = [b"ledger", payer.key().as_ref()], bump = ledger.bump, constraint = ledger.owner == payer.key())]
    pub ledger: Box<Account<'info, Ledger>>,
});

callback_accounts!(DepositCallback, "deposit", COMP_DEF_OFFSET_DEPOSIT, {
    #[account(mut)]
    pub ledger: Box<Account<'info, Ledger>>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
});
callback_accounts!(SwapCallback, "swap", COMP_DEF_OFFSET_SWAP, {
    #[account(mut)]
    pub ledger: Box<Account<'info, Ledger>>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
});
callback_accounts!(SettleEpochCallback, "settle_epoch", COMP_DEF_OFFSET_SETTLE_EPOCH, {
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
});
callback_accounts!(WithdrawCallback, "withdraw", COMP_DEF_OFFSET_WITHDRAW, {
    #[account(mut)]
    pub ledger: Box<Account<'info, Ledger>>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
});

// ---- events / errors -----------------------------------------------------------------------------

#[event]
pub struct Updated {
    pub ledger: Pubkey,
    pub commitment: [u8; 32],
}

#[event]
pub struct EpochSettled {
    pub epoch: u64,
    pub usdc_net_in: bool,
    pub usdc_amount: u64,
    pub sol_net_in: bool,
    pub sol_amount: u64,
}

#[event]
pub struct Withdrawn {
    pub ledger: Pubkey,
    pub ok: bool,
    pub is_sol: bool,
    pub amount: u64,
}

#[event]
pub struct ExitModeEntered {
    pub slot: u64,
    pub stalled_ledger: Pubkey,
}

#[event]
pub struct Exited {
    pub ledger: Pubkey,
    pub usdc: u64,
    pub sol: u64,
}

#[error_code]
pub enum ErrorCode {
    #[msg("The computation was aborted")]
    AbortedComputation,
    #[msg("The pool is in exit mode")]
    ExitMode,
    #[msg("The pool is not in exit mode")]
    NotExitMode,
    #[msg("A request is already pending for this ledger")]
    Pending,
    #[msg("Nothing is pending for this ledger")]
    NothingPending,
    #[msg("The cluster has not stalled long enough")]
    NotStalled,
    #[msg("The opening does not match the stored commitment")]
    BadOpening,
    #[msg("Already exited")]
    AlreadyExited,
    #[msg("Custody cannot cover this exit")]
    Insolvent,
    #[msg("The ledger has no balance yet")]
    NotFunded,
    #[msg("The order was encrypted to a different key than the ledger's")]
    WrongKey,
    #[msg("The pool's flow accumulator is not seeded: settle an epoch first")]
    NotSeeded,
}
