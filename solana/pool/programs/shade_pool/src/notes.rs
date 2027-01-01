// Private transfers between hub balances (README.md § Private transfers).
//
//   Note   [b"note", mint, id]          Enc(amount, to, secret), its commitment, and a memo for the recipient
//   Spent  [b"spent", mint, owner, tag]  one per claim: tag = SHA3(id ‖ secret) of the note that was claimed
//
// A send debits the sender's balance and leaves a note. It names no recipient, and touches none of their
// accounts: whoever could write to those could hold up their one request in flight. The recipient claims
// from a group of eight, and the circuit credits the right one without showing which.
//
// A note is never changed or closed once it has landed, because that would show it had been claimed. The tag
// does the counting instead. Only the claimant can create a `Spent` at their own address, so nobody can take
// one first to block a claim.
//
// Landed notes not yet claimed are part of what hub custody holds.
use super::*;

pub const NOTE_SEED: &[u8] = b"note";
pub const SPENT_SEED: &[u8] = b"spent";
/// How many notes a claim names. The circuit's GROUP.
pub const GROUP: usize = 8;
const PACKED_NOTE: u32 = 16 + 32 * 3; // Enc<Mxe, Pack<Note>>

#[account]
#[derive(InitSpace, Default)]
pub struct Note {
    // Must stay first: ENC_OFFSET points at these two fields.
    pub nonce: u128,
    /// Enc<Mxe, Pack<Note>> (amount, to, secret).
    pub sealed: [[u8; 32]; 3],
    /// SHA3-256(amount ‖ to ‖ secret ‖ id).
    pub commitment: [u8; 32],
    /// A one-time x25519 key, and (secret, amount) encrypted from it to the recipient's. Written by the
    /// sender and checked by nobody here: the recipient compares it with the commitment.
    pub memo: [[u8; 32]; 2],
    pub mint: Pubkey,
    /// Who signed the send. Public anyway.
    pub from: Pubkey,
    pub id: u64,
    /// When it was sent, so that a claimant can pick decoys of a likely age.
    pub slot: u64,
    /// The computation wrote it: it holds tokens now, or was refused and is worth zero.
    pub landed: bool,
    pub bump: u8,
}

#[account]
#[derive(InitSpace, Default)]
pub struct Spent {
    /// The claim landed. Until then the same tag can be tried again.
    pub used: bool,
    pub bump: u8,
}

/// SHA3-256(amount_le8 ‖ to ‖ secret_le16 ‖ id_le8), as `send_v6` hashes it.
pub fn note_commitment(amount: u64, to: Pubkey, secret: u128, id: u64) -> [u8; 32] {
    let mut msg = [0u8; 64];
    msg[..8].copy_from_slice(&amount.to_le_bytes());
    msg[8..40].copy_from_slice(to.as_ref());
    msg[40..56].copy_from_slice(&secret.to_le_bytes());
    msg[56..].copy_from_slice(&id.to_le_bytes());
    Sha3_256::digest(msg).into()
}

/// SHA3-256(id_le8 ‖ secret_le16), as `claim_v6` hashes it.
pub fn note_tag(id: u64, secret: u128) -> [u8; 32] {
    hub::shares_commitment(id, secret)
}

/// A wallet as the circuits take it: two little-endian halves.
fn halves(key: Pubkey) -> (u128, u128) {
    let b = key.to_bytes();
    let half = |at: usize| u128::from_le_bytes(b[at..at + 16].try_into().unwrap());
    (half(0), half(16))
}

// ---- send ----------------------------------------------------------------------------------------

#[inline(never)]
pub fn start_send(a: &mut HubSend, id: u64, bump: u8, order_pubkey: [u8; 32], order_nonce: u128, cts: &[[u8; 32]; 5], memo: [[u8; 32]; 2]) -> Result<ArgumentList> {
    // Off unless the build turns it on: a mainnet build waits for counsel. Claims always work.
    require!(cfg!(feature = "transfers"), PoolError::TransfersDisabled);
    require!(!a.hub.exit_mode, PoolError::ExitMode);
    require!(a.holder.pending_since == 0, PoolError::Pending);
    require!(order_pubkey == a.holder.x25519, PoolError::WrongKey);
    require!(a.balance.funded, PoolError::NotFunded);
    // As a withdrawal: every token a note is worth must already be in the hub.
    require!(a.balance.settled(&[hub::settled_to(&a.unsettled)]) == Some(true), PoolError::Unsettled);
    let slot = Clock::get()?.slot;
    a.holder.begin(slot, Pubkey::default(), a.computation_account.key());
    a.note.set_inner(Note { memo, mint: a.balance.mint, from: a.payer.key(), id, slot, bump, ..Default::default() });
    Ok(ArgBuilder::new()
        .packed_account(a.balance.key(), ENC_OFFSET, hub::PACKED_ONE)
        .x25519_pubkey(order_pubkey)
        .plaintext_u128(order_nonce)
        .encrypted_u64(cts[0])
        .encrypted_u128(cts[1])
        .encrypted_u128(cts[2])
        .encrypted_u128(cts[3])
        .encrypted_u128(cts[4])
        .x25519_pubkey(a.holder.x25519)
        .x25519_pubkey(a.holder.agent_key())
        .plaintext_bool(false)
        .plaintext_bool(true)
        .plaintext_u64(id)
        .plaintext_u128(halves(a.payer.key()).0)
        .build())
}

/// The balance and the note land together or not at all.
pub fn finish_send(a: &mut SendV6Callback, raw: Option<&[u8]>) -> Result<()> {
    require!(a.balance.owner == a.holder.owner && a.note.from == a.holder.owner && a.note.mint == a.balance.mint, PoolError::WrongAccount);
    if !hub::request_answered(&mut a.hub, &a.holder, a.computation_account.key(), raw.is_some())? {
        return Ok(());
    }
    a.holder.clear_pending();
    let Some(raw) = raw else {
        emit!(hub::RequestFailed { holder: a.holder.key() });
        return Ok(());
    };
    land_send(&mut a.balance, &mut a.note, raw)?;
    emit!(hub::BalanceUpdated { balance: a.balance.key() });
    Ok(())
}

fn land_send(balance: &mut Balance, note: &mut Note, mut raw: &[u8]) -> Result<()> {
    let raw = &mut raw;
    balance.land(raw)?;
    perps::take_mxe(raw, &mut note.nonce, &mut note.sealed)?;
    balance.commitment = AnchorDeserialize::deserialize(raw)?;
    note.commitment = AnchorDeserialize::deserialize(raw)?;
    note.landed = true;
    Ok(())
}

/// A note whose computation failed holds nothing: its sender takes the rent back. With no request in flight
/// (or in exit mode, where no answer counts) it can't land any more.
pub fn close_unlanded(a: &CloseUnlandedNote) -> Result<()> {
    require!(!a.note.landed, PoolError::NoteLanded);
    require!(a.holder.pending_since == 0 || a.hub.exit_mode, PoolError::Pending);
    Ok(())
}

// ---- claim ---------------------------------------------------------------------------------------

/// The ids of the group. Repeats are allowed: a mint may have fewer than eight notes.
fn read_group(accounts: &[AccountInfo], mint: Pubkey) -> Result<[u64; GROUP]> {
    require!(accounts.len() == GROUP, PoolError::WrongAccount);
    let mut ids = [0u64; GROUP];
    for (id, ai) in ids.iter_mut().zip(accounts) {
        require_keys_eq!(*ai.owner, crate::ID, PoolError::WrongAccount);
        let d = ai.try_borrow_data()?;
        *id = group_id(&d, mint)?;
    }
    Ok(ids)
}

/// Its own frame: a decoded note is large.
#[inline(never)]
fn group_id(data: &[u8], mint: Pubkey) -> Result<u64> {
    let note = Box::new(Note::try_deserialize(&mut &data[..])?);
    require!(note.mint == mint && note.landed, PoolError::WrongAccount);
    Ok(note.id)
}

#[inline(never)]
pub fn start_claim(a: &mut HubClaimNote, group: &[AccountInfo], spent_bump: u8, tag: [u8; 32], order_pubkey: [u8; 32], order_nonce: u128, cts: &[[u8; 32]; 2]) -> Result<ArgumentList> {
    require!(!a.hub.exit_mode, PoolError::ExitMode);
    require!(a.holder.pending_since == 0, PoolError::Pending);
    require!(order_pubkey == a.holder.x25519, PoolError::WrongKey);
    require!(!a.spent.used, PoolError::NoteSpent);
    let ids = read_group(group, a.balance.mint)?;
    a.spent.bump = spent_bump;
    a.holder.begin(Clock::get()?.slot, Pubkey::default(), a.computation_account.key());
    // As a deposit: an unsettled balance keeps its owed amounts.
    let reset = a.balance.settled(&[hub::settled_to(&a.unsettled)]).unwrap_or(false);
    let (to_lo, to_hi) = halves(a.payer.key());
    let mut args = ArgBuilder::new()
        .packed_account(a.balance.key(), ENC_OFFSET, hub::PACKED_ONE)
        .x25519_pubkey(order_pubkey)
        .plaintext_u128(order_nonce)
        .encrypted_u8(cts[0])
        .encrypted_u128(cts[1])
        .x25519_pubkey(a.holder.x25519)
        .x25519_pubkey(a.holder.agent_key())
        .plaintext_bool(!a.balance.funded)
        .plaintext_bool(reset)
        .plaintext_u128(to_lo)
        .plaintext_u128(to_hi);
    for byte in tag {
        args = args.plaintext_u8(byte);
    }
    for id in ids {
        args = args.plaintext_u64(id);
    }
    for note in group {
        args = args.packed_account(note.key(), ENC_OFFSET, PACKED_NOTE);
    }
    Ok(args.build())
}

pub fn finish_claim(a: &mut ClaimV6Callback, raw: Option<&[u8]>) -> Result<()> {
    require_keys_eq!(a.balance.owner, a.holder.owner, PoolError::WrongAccount);
    if !hub::request_answered(&mut a.hub, &a.holder, a.computation_account.key(), raw.is_some())? {
        return Ok(());
    }
    a.holder.clear_pending();
    let Some(raw) = raw else {
        emit!(hub::RequestFailed { holder: a.holder.key() });
        return Ok(());
    };
    let ok = land_claim(&mut a.balance, raw)?;
    a.spent.used = ok;
    emit!(NoteClaimed { balance: a.balance.key(), ok });
    Ok(())
}

fn land_claim(balance: &mut Balance, mut raw: &[u8]) -> Result<bool> {
    let raw = &mut raw;
    balance.land(raw)?;
    balance.commitment = AnchorDeserialize::deserialize(raw)?;
    Ok(AnchorDeserialize::deserialize(raw)?)
}

// ---- exit mode -----------------------------------------------------------------------------------

/// Hub exit mode: the recipient opens a note they hadn't claimed and is paid. This shows which note it was.
pub fn exit(a: &mut ExitNote, spent_bump: u8, tag: [u8; 32], amount: u64, secret: u128) -> Result<()> {
    require!(a.hub.exit_mode, PoolError::NotExitMode);
    require!(!a.spent.used, PoolError::NoteSpent);
    let opens = note_commitment(amount, a.owner.key(), secret, a.note.id) == a.note.commitment;
    require!(a.note.landed && opens && tag == note_tag(a.note.id, secret), PoolError::BadOpening);
    a.spent.used = true;
    a.spent.bump = spent_bump;
    hub::hub_transfer(&a.token_program, &a.hub, a.custody.to_account_info(), a.destination.to_account_info(), amount)
}

// ---- accounts ------------------------------------------------------------------------------------

comp_def_accounts!(InitSendCompDef, "send_v6");
comp_def_accounts!(InitClaimNoteCompDef, "claim_v6");

queue_accounts!(HubSend, "send_v6", COMP_DEF_OFFSET_SEND, payer, [id: u64], {
    #[account(seeds = [HUB_SEED], bump = hub.bump)]
    pub hub: Box<Account<'info, Hub>>,
    /// `payer`'s own: an agent can't send.
    #[account(mut, seeds = [HOLDER_SEED, payer.key().as_ref()], bump = holder.bump)]
    pub holder: Box<Account<'info, Holder>>,
    #[account(seeds = [BALANCE_SEED, balance.mint.as_ref(), payer.key().as_ref()], bump = balance.bump)]
    pub balance: Box<Account<'info, Balance>>,
    /// `id` is random, picked by the sender: `init` makes it unique for the mint.
    #[account(init, payer = payer, space = 8 + Note::INIT_SPACE, seeds = [NOTE_SEED, balance.mint.as_ref(), &id.to_le_bytes()], bump)]
    pub note: Box<Account<'info, Note>>,
    /// The balance's unsettled pool, to show that its epoch has settled.
    pub unsettled: Option<Box<Account<'info, Pool>>>,
});

queue_accounts!(HubClaimNote, "claim_v6", COMP_DEF_OFFSET_CLAIM_NOTE, payer, [tag: [u8; 32]], {
    #[account(seeds = [HUB_SEED], bump = hub.bump)]
    pub hub: Box<Account<'info, Hub>>,
    #[account(mut, seeds = [HOLDER_SEED, payer.key().as_ref()], bump = holder.bump)]
    pub holder: Box<Account<'info, Holder>>,
    #[account(seeds = [BALANCE_SEED, balance.mint.as_ref(), payer.key().as_ref()], bump = balance.bump)]
    pub balance: Box<Account<'info, Balance>>,
    #[account(init_if_needed, payer = payer, space = 8 + Spent::INIT_SPACE, seeds = [SPENT_SEED, balance.mint.as_ref(), payer.key().as_ref(), &tag], bump)]
    pub spent: Box<Account<'info, Spent>>,
    /// The balance's unsettled pool. Optional: without it the owed amounts are simply kept.
    pub unsettled: Option<Box<Account<'info, Pool>>>,
    // The group's notes follow, as remaining accounts.
});

#[derive(Accounts)]
pub struct CloseUnlandedNote<'info> {
    #[account(mut)]
    pub from: Signer<'info>,
    #[account(seeds = [HUB_SEED], bump = hub.bump)]
    pub hub: Box<Account<'info, Hub>>,
    #[account(seeds = [HOLDER_SEED, from.key().as_ref()], bump = holder.bump)]
    pub holder: Box<Account<'info, Holder>>,
    #[account(mut, close = from, has_one = from @ PoolError::NotAuthorized)]
    pub note: Box<Account<'info, Note>>,
}

#[derive(Accounts)]
#[instruction(tag: [u8; 32])]
pub struct ExitNote<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(seeds = [HUB_SEED], bump = hub.bump)]
    pub hub: Box<Account<'info, Hub>>,
    pub note: Box<Account<'info, Note>>,
    #[account(init_if_needed, payer = owner, space = 8 + Spent::INIT_SPACE, seeds = [SPENT_SEED, note.mint.as_ref(), owner.key().as_ref(), &tag], bump)]
    pub spent: Box<Account<'info, Spent>>,
    #[account(mut, seeds = [HUB_CUSTODY_SEED, note.mint.as_ref()], bump)]
    pub custody: Box<Account<'info, TokenAccount>>,
    #[account(mut, constraint = destination.owner == owner.key() && destination.mint == note.mint @ PoolError::WrongAccount)]
    pub destination: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

callback_accounts!(SendV6Callback, "send_v6", COMP_DEF_OFFSET_SEND, {
    #[account(mut)]
    pub hub: Box<Account<'info, Hub>>,
    #[account(mut)]
    pub holder: Box<Account<'info, Holder>>,
    #[account(mut)]
    pub balance: Box<Account<'info, Balance>>,
    #[account(mut)]
    pub note: Box<Account<'info, Note>>,
});
callback_accounts!(ClaimV6Callback, "claim_v6", COMP_DEF_OFFSET_CLAIM_NOTE, {
    #[account(mut)]
    pub hub: Box<Account<'info, Hub>>,
    #[account(mut)]
    pub holder: Box<Account<'info, Holder>>,
    #[account(mut)]
    pub balance: Box<Account<'info, Balance>>,
    #[account(mut)]
    pub spent: Box<Account<'info, Spent>>,
});

/// A claim landed. `ok` is false when the request didn't open any of its group, and nothing was credited.
#[event]
pub struct NoteClaimed {
    pub balance: Pubkey,
    pub ok: bool,
}

#[cfg(test)]
mod tests {
    use super::*;
    use arcium_anchor::HasSize;

    #[test]
    fn hashes_cover_every_field_in_the_circuits_order() {
        let to = Pubkey::new_from_array(std::array::from_fn(|i| i as u8));
        let mut msg = 9u64.to_le_bytes().to_vec();
        msg.extend(0u8..32);
        msg.extend(5u128.to_le_bytes());
        msg.extend(7u64.to_le_bytes());
        assert_eq!(note_commitment(9, to, 5, 7), <[u8; 32]>::from(Sha3_256::digest(&msg)));
        assert_ne!(note_tag(7, 5), note_tag(8, 5), "the same secret in two notes gives two tags");
        let (lo, hi) = halves(to);
        assert_eq!([lo.to_le_bytes(), hi.to_le_bytes()].concat(), to.to_bytes());
    }

    #[test]
    fn results_are_the_size_the_program_reads() {
        let at = |i: usize| (i / 16) as u8;
        let raw: Vec<u8> = (0..<SendV6Output as HasSize>::SIZE).map(at).collect();
        let (mut b, mut n) = (Balance::default(), Note::default());
        land_send(&mut b, &mut n, &raw).unwrap();
        // balance 48, opening 112, view 80, note 112, two commitments
        assert_eq!(raw.len(), 48 + 112 + 80 + 112 + 64);
        assert_eq!((n.sealed[0][0], b.commitment[0], n.commitment[0], n.landed), (at(256), at(352), at(384), true));

        let mut raw: Vec<u8> = (0..<ClaimV6Output as HasSize>::SIZE).map(at).collect();
        assert_eq!(raw.len(), 48 + 112 + 80 + 32 + 1);
        for ok in [0, 1] {
            *raw.last_mut().unwrap() = ok;
            assert_eq!(land_claim(&mut b, &raw).unwrap(), ok == 1);
        }
        assert_eq!(b.commitment[0], at(240));
    }

    #[test]
    fn a_group_is_only_landed_notes_of_the_mint() {
        let mint = Pubkey::new_from_array([3; 32]);
        let data = |n: Note| {
            let mut d = vec![];
            n.try_serialize(&mut d).unwrap();
            d
        };
        let n = Note { mint, id: 42, landed: true, ..Default::default() };
        assert_eq!(group_id(&data(n.clone()), mint).unwrap(), 42);
        assert!(group_id(&data(Note { landed: false, ..n.clone() }), mint).is_err());
        assert!(group_id(&data(n), Pubkey::default()).is_err());
        assert!(group_id(&[0; 400], mint).is_err());
    }
}
