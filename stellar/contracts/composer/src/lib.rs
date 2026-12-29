//! BAG Composer: runs several swaps as one atomic transaction.
//!
//! The composer never holds funds. Every venue is called with the user as both
//! payer and recipient, under the authorization the user signed for this exact
//! call tree. After each leg the composer compares the user's own balance with
//! what it was before, so a venue's return value is never trusted.
#![no_std]
use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    panic_with_error, token::TokenClient, Address, Env, Vec,
};

pub const MAX_LEGS: u32 = 8;
const TTL_THRESHOLD: u32 = 17_280 * 30;
const TTL_EXTEND: u32 = 17_280 * 60;

/// The part of a DEX router the composer needs. Matches Soroswap's router, so
/// its deployed contract is a venue as is; another DEX needs a small adapter.
#[contractclient(name = "VenueClient")]
pub trait Venue {
    fn router_get_amounts_out(env: Env, amount_in: i128, path: Vec<Address>) -> Vec<i128>;
    fn swap_exact_tokens_for_tokens(
        env: Env,
        amount_in: i128,
        amount_out_min: i128,
        path: Vec<Address>,
        to: Address,
        deadline: u64,
    ) -> Vec<i128>;
}

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct Leg {
    /// Allowlisted DEX router that executes this leg.
    pub venue: Address,
    /// Token route: first is sold, last is bought.
    pub path: Vec<Address>,
    pub amount_in: i128,
    /// The whole transaction reverts if the user receives less than this.
    pub min_out: i128,
}

#[contracttype]
enum DataKey {
    Admin,
    /// Seconds a new venue has to wait in public before it can be used.
    Delay,
    Venue(Address),
    /// Time from which a proposed venue may be activated.
    Pending(Address),
}

#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq)]
pub enum Error {
    Expired = 1,
    BadLegCount = 2,
    VenueNotAllowed = 3,
    BadPath = 4,
    BadAmount = 5,
    /// `min_out` must be positive: unprotected swaps are refused.
    NoMinimum = 6,
    InsufficientOutput = 7,
    /// The venue took a different amount than the leg declared.
    WrongInputSpent = 8,
    NotProposed = 9,
    TooEarly = 10,
}

#[contractevent]
pub struct Composed {
    #[topic]
    pub user: Address,
    pub legs: u32,
    pub received: Vec<i128>,
}

#[contractevent]
pub struct VenueProposed {
    #[topic]
    pub venue: Address,
    pub usable_from: u64,
}

#[contractevent]
pub struct VenueSet {
    #[topic]
    pub venue: Address,
    pub allowed: bool,
}

#[contract]
pub struct Composer;

#[contractimpl]
impl Composer {
    pub fn __constructor(env: Env, admin: Address, venues: Vec<Address>, delay: u64) {
        let store = env.storage().instance();
        store.set(&DataKey::Admin, &admin);
        store.set(&DataKey::Delay, &delay);
        for venue in venues.iter() {
            store.set(&DataKey::Venue(venue.clone()), &true);
            VenueSet { venue, allowed: true }.publish(&env);
        }
    }

    /// Admin only. Announces a venue; it stays unusable until the delay passes.
    /// The admin chooses venues but can never move user funds.
    pub fn propose_venue(env: Env, venue: Address) -> u64 {
        require_admin(&env);
        let delay: u64 = env.storage().instance().get(&DataKey::Delay).unwrap();
        let usable_from = env.ledger().timestamp() + delay;
        env.storage().instance().set(&DataKey::Pending(venue.clone()), &usable_from);
        VenueProposed { venue, usable_from }.publish(&env);
        usable_from
    }

    /// Admin only. Enables a proposed venue once its delay has passed.
    pub fn activate_venue(env: Env, venue: Address) {
        require_admin(&env);
        let key = DataKey::Pending(venue.clone());
        let usable_from: u64 = match env.storage().instance().get(&key) {
            Some(t) => t,
            None => panic_with_error!(&env, Error::NotProposed),
        };
        if env.ledger().timestamp() < usable_from {
            panic_with_error!(&env, Error::TooEarly);
        }
        env.storage().instance().remove(&key);
        env.storage().instance().set(&DataKey::Venue(venue.clone()), &true);
        VenueSet { venue, allowed: true }.publish(&env);
    }

    /// Admin only. Disables a venue, or cancels its proposal, immediately.
    pub fn remove_venue(env: Env, venue: Address) {
        require_admin(&env);
        env.storage().instance().remove(&DataKey::Pending(venue.clone()));
        env.storage().instance().remove(&DataKey::Venue(venue.clone()));
        VenueSet { venue, allowed: false }.publish(&env);
    }

    pub fn is_venue(env: Env, venue: Address) -> bool {
        env.storage().instance().has(&DataKey::Venue(venue))
    }

    /// Expected output of one route, read from the venue.
    pub fn quote(env: Env, venue: Address, path: Vec<Address>, amount_in: i128) -> i128 {
        check_route(&env, &venue, &path);
        if amount_in <= 0 {
            panic_with_error!(&env, Error::BadAmount);
        }
        VenueClient::new(&env, &venue)
            .router_get_amounts_out(&amount_in, &path)
            .last()
            .unwrap_or(0)
    }

    /// Executes every leg or none. Returns what the user received per leg.
    pub fn compose(env: Env, user: Address, legs: Vec<Leg>, deadline: u64) -> Vec<i128> {
        user.require_auth();
        if env.ledger().timestamp() > deadline {
            panic_with_error!(&env, Error::Expired);
        }
        if legs.is_empty() || legs.len() > MAX_LEGS {
            panic_with_error!(&env, Error::BadLegCount);
        }
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND);

        let mut received = Vec::new(&env);
        for leg in legs.iter() {
            check_route(&env, &leg.venue, &leg.path);
            if leg.amount_in <= 0 {
                panic_with_error!(&env, Error::BadAmount);
            }
            if leg.min_out <= 0 {
                panic_with_error!(&env, Error::NoMinimum);
            }
            let sold = TokenClient::new(&env, &leg.path.first_unchecked());
            let bought = TokenClient::new(&env, &leg.path.last_unchecked());
            let sold_before = sold.balance(&user);
            let bought_before = bought.balance(&user);

            VenueClient::new(&env, &leg.venue).swap_exact_tokens_for_tokens(
                &leg.amount_in,
                &leg.min_out,
                &leg.path,
                &user,
                &deadline,
            );

            if sold_before - sold.balance(&user) != leg.amount_in {
                panic_with_error!(&env, Error::WrongInputSpent);
            }
            let out = bought.balance(&user) - bought_before;
            if out < leg.min_out {
                panic_with_error!(&env, Error::InsufficientOutput);
            }
            received.push_back(out);
        }
        Composed { user, legs: legs.len(), received: received.clone() }.publish(&env);
        received
    }
}

fn check_route(env: &Env, venue: &Address, path: &Vec<Address>) {
    if !env.storage().instance().has(&DataKey::Venue(venue.clone())) {
        panic_with_error!(env, Error::VenueNotAllowed);
    }
    if path.len() < 2 || path.len() > 4 {
        panic_with_error!(env, Error::BadPath);
    }
    // No token may appear twice: pools have been drained by A -> A swaps.
    for (i, token) in path.iter().enumerate() {
        if path.iter().skip(i + 1).any(|other| other == token) {
            panic_with_error!(env, Error::BadPath);
        }
    }
}

fn require_admin(env: &Env) {
    let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
    admin.require_auth();
}
