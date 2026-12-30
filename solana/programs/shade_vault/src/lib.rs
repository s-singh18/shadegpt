// ShadeGPT.AI per-user trading vault (phase 4 of the move to Solana; see solana/README.md).
//
// One vault per wallet, a PDA at ["vault", owner]. Its tokens sit in the vault PDA's own associated
// token accounts, so wallets, explorers and Jupiter's `destinationTokenAccount` all see them.
//
// Who can do what:
//   - The OWNER (the user's wallet) creates the vault, deposits (a plain token transfer into the
//     vault's ATA; no instruction here), withdraws to their own token account at any time, and
//     names or revokes the delegate. There is no admin key and no other way out.
//   - The DELEGATE (the enclave's per-user key, `solanaDelegateFor` in agent/src/enclave/keys.ts)
//     can only swap, inside caps the owner set: allowed mints, a maximum input per trade per mint,
//     and a number of trades per day. It can never withdraw.
//
// Swaps use the flash-fill pattern Jupiter recommends for programs (a CPI into Jupiter overflows
// the transaction's account and size limits):
//   begin_swap   lends `amount_in` from the vault to the delegate's token account
//   …            allowlisted instructions only (Jupiter, compute budget, ATA creation)
//   end_swap     requires the vault's output account to have grown by `min_out` or more, and
//                returns any input the route did not use
// all in one transaction, so if end_swap fails nothing happened. begin_swap reads the instructions
// sysvar to check the whole sandwich before it lends anything.
//
// What a compromised delegate key can lose: it can route through a bad pool, or set a tiny
// `min_out`, so the loss per day is bounded by Σ max_in × max_trades_per_day. An on-chain price
// floor (Pyth) in end_swap is the planned follow-up. These caps sit on top of the agent's own
// guardrails (packages/shared/src/guardrails.ts), never in place of them.
//
// Balances are public: this is the plain vault (mode 0). `mode` is reserved for the Arcium
// encrypted ledger, which replaces the per-user balance store later.
use anchor_lang::prelude::*;
use anchor_spl::associated_token::get_associated_token_address;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};
use solana_instructions_sysvar::{load_current_index_checked, load_instruction_at_checked};

// The localnet build (tests, mock_swap allowed) and the devnet/mainnet build have different ids:
// solana/keys holds the localnet keypair; the devnet keypair is kept out of git (.keys-devnet/).
#[cfg(feature = "localnet")]
declare_id!("CwM26Q7SXMuDoDzzoU8nW5qUuxZakr4VQTnbhHtBuo72");
#[cfg(not(feature = "localnet"))]
declare_id!("6quxXmGYgUsDYEPPa9rAARPyFXb8bDgRL2ifiFaWuNDQ");

/// The most mints one vault can trade.
pub const MAX_ASSETS: usize = 4;
pub const SECONDS_PER_DAY: i64 = 86_400;
pub const VAULT_SEED: &[u8] = b"vault";

/// Programs whose instructions may sit between begin_swap and end_swap.
const JUPITER_V6: Pubkey = pubkey!("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4");
const COMPUTE_BUDGET: Pubkey = pubkey!("ComputeBudget111111111111111111111111111111");
/// Test-only swap venue. Allowed only in a build with `--features localnet`: never deploy one.
#[cfg(feature = "localnet")]
const MOCK_SWAP: Pubkey = pubkey!("sRBWN8uvaJNH2WYARBGPhXWZoo7Hz6kHDwewpP8Cvak");

fn swap_program_allowed(program_id: &Pubkey) -> bool {
    if *program_id == JUPITER_V6 || *program_id == COMPUTE_BUDGET || *program_id == anchor_spl::associated_token::ID {
        return true;
    }
    #[cfg(feature = "localnet")]
    if *program_id == MOCK_SWAP {
        return true;
    }
    false
}

#[program]
pub mod shade_vault {
    use super::*;

    pub fn init_vault(ctx: Context<InitVault>) -> Result<()> {
        let v = &mut ctx.accounts.vault;
        v.owner = ctx.accounts.owner.key();
        v.delegate = None;
        v.caps = [AssetCap::default(); MAX_ASSETS];
        v.max_trades_per_day = 0;
        v.day = 0;
        v.trades_today = 0;
        v.swap = None;
        v.mode = 0;
        v.bump = ctx.bumps.vault;
        Ok(())
    }

    /// The owner takes `amount` of one mint back to a token account of their own. Always allowed.
    pub fn withdraw(ctx: Context<Withdraw>, amount: u64) -> Result<()> {
        require!(amount > 0, VaultError::ZeroAmount);
        let v = &ctx.accounts.vault;
        // Cannot be Some outside a swap transaction, and a swap transaction cannot reach this
        // instruction (begin_swap refuses our own program between it and end_swap).
        require!(v.swap.is_none(), VaultError::SwapOpen);
        let owner = v.owner;
        let seeds: &[&[u8]] = &[VAULT_SEED, owner.as_ref(), &[v.bump]];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.vault_token.to_account_info(),
                    to: ctx.accounts.owner_token.to_account_info(),
                    authority: ctx.accounts.vault.to_account_info(),
                },
                &[seeds],
            ),
            amount,
        )
    }

    /// Name the agent's key and its caps. Replaces any earlier delegate and caps.
    pub fn set_delegate(ctx: Context<OwnerOnly>, delegate: Pubkey, caps: Vec<AssetCap>, max_trades_per_day: u16) -> Result<()> {
        require!(!caps.is_empty() && caps.len() <= MAX_ASSETS, VaultError::BadCaps);
        require!(max_trades_per_day > 0, VaultError::BadCaps);
        require_keys_neq!(delegate, ctx.accounts.owner.key(), VaultError::BadDelegate);
        for (i, c) in caps.iter().enumerate() {
            require!(c.mint != Pubkey::default() && c.max_in > 0, VaultError::BadCaps);
            require!(caps[..i].iter().all(|d| d.mint != c.mint), VaultError::BadCaps);
        }
        let v = &mut ctx.accounts.vault;
        let mut stored = [AssetCap::default(); MAX_ASSETS];
        stored[..caps.len()].copy_from_slice(&caps);
        v.delegate = Some(delegate);
        v.caps = stored;
        v.max_trades_per_day = max_trades_per_day;
        Ok(())
    }

    pub fn revoke_delegate(ctx: Context<OwnerOnly>) -> Result<()> {
        ctx.accounts.vault.delegate = None;
        Ok(())
    }

    /// Lend `amount_in` to the delegate for one swap that must end in this transaction's end_swap.
    pub fn begin_swap(ctx: Context<BeginSwap>, amount_in: u64, min_out: u64) -> Result<()> {
        let vault_key = ctx.accounts.vault.key();
        let in_mint = ctx.accounts.in_mint.key();
        let out_mint = ctx.accounts.out_mint.key();
        {
            let v = &mut ctx.accounts.vault;
            require!(v.delegate == Some(ctx.accounts.delegate.key()), VaultError::NotDelegate);
            require!(v.swap.is_none(), VaultError::SwapOpen);
            require_keys_neq!(in_mint, out_mint, VaultError::SameMint);
            require!(amount_in > 0 && min_out > 0, VaultError::ZeroAmount);
            let cap_in = v.cap(&in_mint).ok_or(VaultError::MintNotAllowed)?;
            v.cap(&out_mint).ok_or(VaultError::MintNotAllowed)?;
            require!(amount_in <= cap_in.max_in, VaultError::OverTradeCap);
            let day = Clock::get()?.unix_timestamp.div_euclid(SECONDS_PER_DAY);
            if day != v.day {
                v.day = day;
                v.trades_today = 0;
            }
            require!(v.trades_today < v.max_trades_per_day, VaultError::DailyTradeCap);
        }

        check_sandwich(&ctx.accounts.instructions.to_account_info(), &vault_key)?;

        let v = &ctx.accounts.vault;
        let owner = v.owner;
        let seeds: &[&[u8]] = &[VAULT_SEED, owner.as_ref(), &[v.bump]];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.vault_in.to_account_info(),
                    to: ctx.accounts.delegate_in.to_account_info(),
                    authority: ctx.accounts.vault.to_account_info(),
                },
                &[seeds],
            ),
            amount_in,
        )?;
        let snapshot = OpenSwap {
            in_mint,
            out_mint,
            amount_in,
            min_out,
            out_before: ctx.accounts.vault_out.amount,
            // Before the loan: whatever the delegate already held is not the vault's to take back.
            delegate_in_before: ctx.accounts.delegate_in.amount,
        };
        ctx.accounts.vault.swap = Some(snapshot);
        Ok(())
    }

    /// Close the swap: the vault's output must have grown by min_out, and unused input comes back.
    pub fn end_swap(ctx: Context<EndSwap>) -> Result<()> {
        let vault_key = ctx.accounts.vault.key();
        let s = ctx.accounts.vault.swap.ok_or(VaultError::NoSwapOpen)?;
        require!(ctx.accounts.vault.delegate == Some(ctx.accounts.delegate.key()), VaultError::NotDelegate);
        require_keys_eq!(ctx.accounts.vault_in.key(), get_associated_token_address(&vault_key, &s.in_mint), VaultError::WrongAccount);
        require_keys_eq!(ctx.accounts.vault_out.key(), get_associated_token_address(&vault_key, &s.out_mint), VaultError::WrongAccount);
        require_keys_eq!(ctx.accounts.delegate_in.mint, s.in_mint, VaultError::WrongAccount);

        let gained = ctx.accounts.vault_out.amount.checked_sub(s.out_before).ok_or(VaultError::OutputShort)?;
        require!(gained >= s.min_out, VaultError::OutputShort);

        let leftover = ctx.accounts.delegate_in.amount.saturating_sub(s.delegate_in_before).min(s.amount_in);
        if leftover > 0 {
            token::transfer(
                CpiContext::new(
                    ctx.accounts.token_program.key(),
                    Transfer {
                        from: ctx.accounts.delegate_in.to_account_info(),
                        to: ctx.accounts.vault_in.to_account_info(),
                        authority: ctx.accounts.delegate.to_account_info(),
                    },
                ),
                leftover,
            )?;
        }
        let v = &mut ctx.accounts.vault;
        v.swap = None;
        v.trades_today = v.trades_today.saturating_add(1);
        emit!(SwapClosed { vault: vault_key, in_mint: s.in_mint, out_mint: s.out_mint, amount_in: s.amount_in - leftover, amount_out: gained });
        Ok(())
    }
}

/// From the instruction after this one: only allowlisted programs, then exactly one end_swap for
/// this vault. Our own program may appear only as that end_swap, so nothing else can touch the
/// vault while the loan is out.
fn check_sandwich(ix_sysvar: &AccountInfo, vault: &Pubkey) -> Result<()> {
    let current = load_current_index_checked(ix_sysvar)? as usize;
    let mut i = current + 1;
    loop {
        let ix = match load_instruction_at_checked(i, ix_sysvar) {
            Ok(ix) => ix,
            Err(_) => return err!(VaultError::NoEndSwap),
        };
        if ix.program_id == crate::ID {
            require!(ix.data.len() >= 8 && ix.data[..8] == *instruction::EndSwap::DISCRIMINATOR, VaultError::BadSandwich);
            require!(ix.accounts.get(1).map(|a| a.pubkey) == Some(*vault), VaultError::BadSandwich);
            return Ok(());
        }
        require!(swap_program_allowed(&ix.program_id), VaultError::ProgramNotAllowed);
        i += 1;
    }
}

#[account]
#[derive(InitSpace)]
pub struct Vault {
    pub owner: Pubkey,
    pub delegate: Option<Pubkey>,
    /// Unused slots have the default (all-zero) mint.
    pub caps: [AssetCap; MAX_ASSETS],
    pub max_trades_per_day: u16,
    /// Unix day of `trades_today`.
    pub day: i64,
    pub trades_today: u16,
    /// Some only between begin_swap and end_swap, inside one transaction.
    pub swap: Option<OpenSwap>,
    /// 0 = plain (public balances). Reserved for the Arcium encrypted ledger.
    pub mode: u8,
    pub bump: u8,
}

impl Vault {
    fn cap(&self, mint: &Pubkey) -> Option<AssetCap> {
        self.caps.iter().copied().find(|c| c.mint == *mint && c.mint != Pubkey::default())
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, InitSpace, Debug, PartialEq)]
pub struct AssetCap {
    pub mint: Pubkey,
    /// Most the delegate may swap out of this mint in one trade, in base units.
    pub max_in: u64,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, InitSpace, Debug)]
pub struct OpenSwap {
    pub in_mint: Pubkey,
    pub out_mint: Pubkey,
    pub amount_in: u64,
    pub min_out: u64,
    pub out_before: u64,
    pub delegate_in_before: u64,
}

#[event]
pub struct SwapClosed {
    pub vault: Pubkey,
    pub in_mint: Pubkey,
    pub out_mint: Pubkey,
    pub amount_in: u64,
    pub amount_out: u64,
}

#[derive(Accounts)]
pub struct InitVault<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(init, payer = owner, space = 8 + Vault::INIT_SPACE, seeds = [VAULT_SEED, owner.key().as_ref()], bump)]
    pub vault: Account<'info, Vault>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct OwnerOnly<'info> {
    pub owner: Signer<'info>,
    #[account(mut, seeds = [VAULT_SEED, owner.key().as_ref()], bump = vault.bump, has_one = owner)]
    pub vault: Account<'info, Vault>,
}

#[derive(Accounts)]
pub struct Withdraw<'info> {
    pub owner: Signer<'info>,
    #[account(seeds = [VAULT_SEED, owner.key().as_ref()], bump = vault.bump, has_one = owner)]
    pub vault: Account<'info, Vault>,
    pub mint: Account<'info, Mint>,
    #[account(mut, associated_token::mint = mint, associated_token::authority = vault)]
    pub vault_token: Account<'info, TokenAccount>,
    /// Any token account the owner controls: the destination is always the owner.
    #[account(mut, token::mint = mint, token::authority = owner)]
    pub owner_token: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct BeginSwap<'info> {
    pub delegate: Signer<'info>,
    #[account(mut, seeds = [VAULT_SEED, vault.owner.as_ref()], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    pub in_mint: Account<'info, Mint>,
    pub out_mint: Account<'info, Mint>,
    #[account(mut, associated_token::mint = in_mint, associated_token::authority = vault)]
    pub vault_in: Account<'info, TokenAccount>,
    #[account(associated_token::mint = out_mint, associated_token::authority = vault)]
    pub vault_out: Account<'info, TokenAccount>,
    #[account(mut, token::mint = in_mint, token::authority = delegate)]
    pub delegate_in: Account<'info, TokenAccount>,
    /// CHECK: the instructions sysvar, checked by address.
    #[account(address = solana_instructions_sysvar::ID)]
    pub instructions: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct EndSwap<'info> {
    pub delegate: Signer<'info>,
    // Index 1: check_sandwich reads the vault from this position.
    #[account(mut, seeds = [VAULT_SEED, vault.owner.as_ref()], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, token::authority = vault)]
    pub vault_in: Account<'info, TokenAccount>,
    #[account(token::authority = vault)]
    pub vault_out: Account<'info, TokenAccount>,
    #[account(mut, token::authority = delegate)]
    pub delegate_in: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[error_code]
pub enum VaultError {
    #[msg("Amount must be above zero")]
    ZeroAmount,
    #[msg("A swap is open")]
    SwapOpen,
    #[msg("No swap is open")]
    NoSwapOpen,
    #[msg("Caps must name 1 to 4 distinct mints, each with a max above zero, and at least one trade a day")]
    BadCaps,
    #[msg("The delegate cannot be the owner")]
    BadDelegate,
    #[msg("Signer is not this vault's delegate")]
    NotDelegate,
    #[msg("Input and output mint are the same")]
    SameMint,
    #[msg("Mint is not allowed by the vault's caps")]
    MintNotAllowed,
    #[msg("Amount is over the per-trade cap")]
    OverTradeCap,
    #[msg("Daily trade cap reached")]
    DailyTradeCap,
    #[msg("begin_swap must be followed by end_swap for this vault in the same transaction")]
    NoEndSwap,
    #[msg("Only end_swap for this vault may follow begin_swap from this program")]
    BadSandwich,
    #[msg("A program between begin_swap and end_swap is not on the allowlist")]
    ProgramNotAllowed,
    #[msg("Output is below min_out")]
    OutputShort,
    #[msg("Account does not match the open swap")]
    WrongAccount,
}
