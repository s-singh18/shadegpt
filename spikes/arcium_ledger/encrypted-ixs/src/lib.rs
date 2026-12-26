// Spike: an encrypted per-user ledger with batched swaps and a commitment escape hatch.
// See docs/arcium-spike.md. Throwaway code: it answers the phase 2 go/no-go questions, it is not
// the production ledger.
//
// State, all ciphertext on chain:
//   - per user: Enc<Mxe, Balances>, plus an Enc<Shared, Opening> copy only the user can read, plus
//     a revealed commitment c = SHA3-256(usdc ‖ sol ‖ salt), the escape-hatch anchor.
//   - per pool: Enc<Mxe, Flow>, the epoch's running buy/sell totals. Only settle_epoch reveals it,
//     and only as a net amount per asset.
use arcis::*;

#[encrypted]
mod circuits {
    use arcis::*;

    pub struct Balances {
        pub usdc: u64,
        pub sol: u64,
    }

    /// What the user gets back to open their commitment without the cluster.
    pub struct Opening {
        pub usdc: u64,
        pub sol: u64,
        pub salt: u128,
        /// false when the last request was refused (insufficient balance); balances are unchanged.
        pub ok: bool,
    }

    pub struct Order {
        /// true: spend USDC for SOL. false: spend SOL for USDC.
        pub buy_sol: bool,
        /// In the spent asset's base units.
        pub amount: u64,
    }

    pub struct Flow {
        pub usdc_in: u64,
        pub usdc_out: u64,
        pub sol_in: u64,
        pub sol_out: u64,
    }

    /// The commitment the program checks in exit mode, recomputed there with the same bytes.
    fn commit(b: &Balances, salt: u128) -> [u8; 32] {
        let mut msg = [0u8; 32];
        let u = b.usdc.to_le_bytes();
        let s = b.sol.to_le_bytes();
        let t = salt.to_le_bytes();
        for i in 0..8 {
            msg[i] = u[i];
            msg[8 + i] = s[i];
        }
        for i in 0..16 {
            msg[16 + i] = t[i];
        }
        SHA3_256::new().digest(&msg)
    }

    /// Credit a public deposit. `fresh` ignores the stored ciphertext (an account's first deposit).
    #[instruction]
    pub fn deposit(
        stored: Enc<Mxe, Balances>,
        user: ArcisX25519Pubkey,
        fresh: bool,
        is_sol: bool,
        amount: u64,
    ) -> (Enc<Mxe, Balances>, Enc<Shared, Opening>, [u8; 32]) {
        let old = stored.to_arcis();
        let mut b = Balances { usdc: 0, sol: 0 };
        if !fresh {
            b.usdc = old.usdc;
            b.sol = old.sol;
        }
        if is_sol {
            b.sol = b.sol + amount;
        } else {
            b.usdc = b.usdc + amount;
        }
        let salt = ArcisRNG::gen_uniform::<u128>();
        let c = commit(&b, salt);
        let opening = Opening { usdc: b.usdc, sol: b.sol, salt, ok: true };
        (Mxe::get().from_arcis(b), Shared::new(user).from_arcis(opening), c.reveal())
    }

    /// Swap at a public price against the pool. Nothing per swap is revealed except the new
    /// commitment; the pool learns the epoch's net flow only at settle_epoch.
    /// `price` is USDC base units (6 dp) per whole SOL.
    #[instruction]
    pub fn swap(
        stored: Enc<Mxe, Balances>,
        order: Enc<Shared, Order>,
        flow_in: Enc<Mxe, Flow>,
        price: u64,
    ) -> (Enc<Mxe, Balances>, Enc<Shared, Opening>, Enc<Mxe, Flow>, [u8; 32]) {
        let mut b = stored.to_arcis();
        let o = order.to_arcis();
        let mut f = flow_in.to_arcis();
        let amount = o.amount as u128;
        let p = price as u128;
        // u128 intermediates: amounts × price overflow u64.
        let sol_out = (amount * 1_000_000_000u128 / p) as u64;
        let usdc_out = (amount * p / 1_000_000_000u128) as u64;
        let ok = if o.buy_sol { o.amount <= b.usdc } else { o.amount <= b.sol };
        if ok {
            if o.buy_sol {
                b.usdc = b.usdc - o.amount;
                b.sol = b.sol + sol_out;
                f.usdc_in = f.usdc_in + o.amount;
                f.sol_out = f.sol_out + sol_out;
            } else {
                b.sol = b.sol - o.amount;
                b.usdc = b.usdc + usdc_out;
                f.sol_in = f.sol_in + o.amount;
                f.usdc_out = f.usdc_out + usdc_out;
            }
        }
        let salt = ArcisRNG::gen_uniform::<u128>();
        let c = commit(&b, salt);
        let opening = Opening { usdc: b.usdc, sol: b.sol, salt, ok };
        (
            stored.owner.from_arcis(b),
            order.owner.from_arcis(opening),
            flow_in.owner.from_arcis(f),
            c.reveal(),
        )
    }

    /// Reveal only the epoch's net flow per asset, and start a new epoch at zero.
    /// Returns (usdc_net_in, usdc_amount, sol_net_in, sol_amount): `*_net_in` true means the pool
    /// received that asset on net. `fresh` (the pool's first call) ignores the stored bytes, so the
    /// accumulator's first zero is made inside MPC rather than supplied by a client.
    #[instruction]
    pub fn settle_epoch(flow_in: Enc<Mxe, Flow>, fresh: bool) -> (Enc<Mxe, Flow>, bool, u64, bool, u64) {
        let stored = flow_in.to_arcis();
        let mut f = Flow { usdc_in: 0, usdc_out: 0, sol_in: 0, sol_out: 0 };
        if !fresh {
            f.usdc_in = stored.usdc_in;
            f.usdc_out = stored.usdc_out;
            f.sol_in = stored.sol_in;
            f.sol_out = stored.sol_out;
        }
        let usdc_net_in = f.usdc_in >= f.usdc_out;
        let usdc_amt = if usdc_net_in { f.usdc_in - f.usdc_out } else { f.usdc_out - f.usdc_in };
        let sol_net_in = f.sol_in >= f.sol_out;
        let sol_amt = if sol_net_in { f.sol_in - f.sol_out } else { f.sol_out - f.sol_in };
        let zero = Flow { usdc_in: 0, usdc_out: 0, sol_in: 0, sol_out: 0 };
        (
            Mxe::get().from_arcis(zero),
            usdc_net_in.reveal(),
            usdc_amt.reveal(),
            sol_net_in.reveal(),
            sol_amt.reveal(),
        )
    }

    /// A public withdrawal: only whether it was allowed is revealed.
    #[instruction]
    pub fn withdraw(
        stored: Enc<Mxe, Balances>,
        user: ArcisX25519Pubkey,
        is_sol: bool,
        amount: u64,
    ) -> (Enc<Mxe, Balances>, Enc<Shared, Opening>, [u8; 32], bool) {
        let mut b = stored.to_arcis();
        let ok = if is_sol { amount <= b.sol } else { amount <= b.usdc };
        if ok {
            if is_sol {
                b.sol = b.sol - amount;
            } else {
                b.usdc = b.usdc - amount;
            }
        }
        let salt = ArcisRNG::gen_uniform::<u128>();
        let c = commit(&b, salt);
        let opening = Opening { usdc: b.usdc, sol: b.sol, salt, ok };
        (stored.owner.from_arcis(b), Shared::new(user).from_arcis(opening), c.reveal(), ok.reveal())
    }
}
