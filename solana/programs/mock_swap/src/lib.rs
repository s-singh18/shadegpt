// Test-only swap venue for shade_vault's tests. NEVER deploy it outside localnet: shade_vault allows
// it between begin_swap and end_swap only when built with `--features localnet`.
//
// A reserve PDA at ["pool"] holds tokens of any mint. `swap` takes `amount_in` from the user's
// account and pays `amount_out` (chosen by the caller, so a test can under-pay on purpose) from the
// reserve to any destination account.
use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};

declare_id!("sRBWN8uvaJNH2WYARBGPhXWZoo7Hz6kHDwewpP8Cvak");

#[program]
pub mod mock_swap {
    use super::*;

    pub fn swap(ctx: Context<Swap>, amount_in: u64, amount_out: u64) -> Result<()> {
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.user_in.to_account_info(),
                    to: ctx.accounts.reserve_in.to_account_info(),
                    authority: ctx.accounts.user.to_account_info(),
                },
            ),
            amount_in,
        )?;
        let seeds: &[&[u8]] = &[b"pool", &[ctx.bumps.pool]];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.reserve_out.to_account_info(),
                    to: ctx.accounts.destination.to_account_info(),
                    authority: ctx.accounts.pool.to_account_info(),
                },
                &[seeds],
            ),
            amount_out,
        )
    }
}

#[derive(Accounts)]
pub struct Swap<'info> {
    pub user: Signer<'info>,
    /// CHECK: the reserve authority PDA; holds no data.
    #[account(seeds = [b"pool"], bump)]
    pub pool: UncheckedAccount<'info>,
    pub in_mint: Account<'info, Mint>,
    pub out_mint: Account<'info, Mint>,
    #[account(mut, token::mint = in_mint, token::authority = user)]
    pub user_in: Account<'info, TokenAccount>,
    #[account(mut, token::mint = in_mint, token::authority = pool)]
    pub reserve_in: Account<'info, TokenAccount>,
    #[account(mut, token::mint = out_mint, token::authority = pool)]
    pub reserve_out: Account<'info, TokenAccount>,
    #[account(mut, token::mint = out_mint)]
    pub destination: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}
