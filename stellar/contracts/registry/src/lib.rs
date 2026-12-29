//! BAG Registry: publish a basket with target weights, and let anyone buy it
//! from their own wallet in one transaction through the BAG Composer.
//!
//! A bag is immutable once created. The registry computes each asset's share of
//! the purchase itself; the caller only supplies the route and minimum output.
#![no_std]
use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    panic_with_error, token::TokenClient, Address, Env, String, Vec,
};

#[cfg(test)]
mod test;

pub const MAX_ASSETS: u32 = 8;
pub const TOTAL_BPS: u32 = 10_000;
const MAX_NAME: u32 = 48;
const TTL_THRESHOLD: u32 = 17_280 * 30;
const TTL_EXTEND: u32 = 17_280 * 60;

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct Leg {
    pub venue: Address,
    pub path: Vec<Address>,
    pub amount_in: i128,
    pub min_out: i128,
}

#[contractclient(name = "ComposerClient")]
pub trait ComposerInterface {
    fn compose(env: Env, user: Address, legs: Vec<Leg>, deadline: u64) -> Vec<i128>;
}

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct Asset {
    pub token: Address,
    pub weight_bps: u32,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct Bag {
    pub creator: Address,
    pub name: String,
    pub assets: Vec<Asset>,
    pub created_at: u64,
}

/// How to buy one asset. One route per asset, in the bag's order. If the asset
/// is the payment token itself, its share stays in the wallet and the route is
/// ignored.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct Route {
    pub venue: Address,
    pub path: Vec<Address>,
    pub min_out: i128,
}

#[contracttype]
enum DataKey {
    Composer,
    Count,
    Bag(u32),
    Buys(u32),
}

#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq)]
pub enum Error {
    BagNotFound = 1,
    BadAssetCount = 2,
    BadWeights = 3,
    DuplicateAsset = 4,
    BadName = 5,
    BadAmount = 6,
    RouteMismatch = 7,
}

#[contractevent]
pub struct BagCreated {
    #[topic]
    pub creator: Address,
    #[topic]
    pub bag_id: u32,
}

#[contractevent]
pub struct BagBought {
    #[topic]
    pub buyer: Address,
    #[topic]
    pub bag_id: u32,
    pub token_in: Address,
    pub amount_in: i128,
    pub received: Vec<i128>,
}

#[contract]
pub struct Registry;

#[contractimpl]
impl Registry {
    pub fn __constructor(env: Env, composer: Address) {
        env.storage().instance().set(&DataKey::Composer, &composer);
        env.storage().instance().set(&DataKey::Count, &0u32);
    }

    pub fn composer(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Composer).unwrap()
    }

    /// Publishes a bag and returns its id. Weights must add up to 10,000.
    pub fn create_bag(env: Env, creator: Address, name: String, assets: Vec<Asset>) -> u32 {
        creator.require_auth();
        if name.is_empty() || name.len() > MAX_NAME {
            panic_with_error!(&env, Error::BadName);
        }
        if assets.len() < 2 || assets.len() > MAX_ASSETS {
            panic_with_error!(&env, Error::BadAssetCount);
        }
        let mut total: u32 = 0;
        for (i, asset) in assets.iter().enumerate() {
            if asset.weight_bps == 0 || asset.weight_bps > TOTAL_BPS {
                panic_with_error!(&env, Error::BadWeights);
            }
            total += asset.weight_bps;
            for other in assets.iter().skip(i + 1) {
                if other.token == asset.token {
                    panic_with_error!(&env, Error::DuplicateAsset);
                }
            }
            // Fails here, not at purchase, if this is not a token contract.
            TokenClient::new(&env, &asset.token).decimals();
        }
        if total != TOTAL_BPS {
            panic_with_error!(&env, Error::BadWeights);
        }

        let bag_id: u32 = env.storage().instance().get(&DataKey::Count).unwrap();
        env.storage().instance().set(&DataKey::Count, &(bag_id + 1));
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND);
        let bag = Bag { creator: creator.clone(), name, assets, created_at: env.ledger().timestamp() };
        let key = DataKey::Bag(bag_id);
        env.storage().persistent().set(&key, &bag);
        env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND);
        BagCreated { creator, bag_id }.publish(&env);
        bag_id
    }

    pub fn bag_count(env: Env) -> u32 {
        env.storage().instance().get(&DataKey::Count).unwrap()
    }

    pub fn get_bag(env: Env, bag_id: u32) -> Bag {
        load_bag(&env, bag_id)
    }

    /// Number of completed purchases of a bag.
    pub fn buys(env: Env, bag_id: u32) -> u32 {
        env.storage().persistent().get(&DataKey::Buys(bag_id)).unwrap_or(0)
    }

    /// How a payment is divided. Rounding dust goes to the last asset, so the
    /// parts always add up to `amount_in`.
    pub fn split(env: Env, bag_id: u32, amount_in: i128) -> Vec<i128> {
        split_amount(&env, &load_bag(&env, bag_id), amount_in)
    }

    /// Buys every asset of a bag at its target weight, or reverts entirely.
    /// Returns the amount of each asset the buyer now holds from this purchase.
    pub fn buy_bag(
        env: Env,
        buyer: Address,
        bag_id: u32,
        token_in: Address,
        amount_in: i128,
        routes: Vec<Route>,
        deadline: u64,
    ) -> Vec<i128> {
        buyer.require_auth();
        let bag = load_bag(&env, bag_id);
        if routes.len() != bag.assets.len() {
            panic_with_error!(&env, Error::RouteMismatch);
        }
        let parts = split_amount(&env, &bag, amount_in);

        let mut legs = Vec::new(&env);
        for (i, asset) in bag.assets.iter().enumerate() {
            if asset.token == token_in {
                continue;
            }
            let route = routes.get_unchecked(i as u32);
            if route.path.first() != Some(token_in.clone()) || route.path.last() != Some(asset.token) {
                panic_with_error!(&env, Error::RouteMismatch);
            }
            legs.push_back(Leg {
                venue: route.venue,
                path: route.path,
                amount_in: parts.get_unchecked(i as u32),
                min_out: route.min_out,
            });
        }

        let composer: Address = env.storage().instance().get(&DataKey::Composer).unwrap();
        let mut swapped = ComposerClient::new(&env, &composer).compose(&buyer, &legs, &deadline).iter();
        let mut received = Vec::new(&env);
        for (i, asset) in bag.assets.iter().enumerate() {
            received.push_back(if asset.token == token_in {
                parts.get_unchecked(i as u32)
            } else {
                swapped.next().unwrap()
            });
        }

        let key = DataKey::Buys(bag_id);
        let buys: u32 = env.storage().persistent().get(&key).unwrap_or(0);
        env.storage().persistent().set(&key, &(buys + 1));
        env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND);
        env.storage().persistent().extend_ttl(&DataKey::Bag(bag_id), TTL_THRESHOLD, TTL_EXTEND);
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND);
        BagBought { buyer, bag_id, token_in, amount_in, received: received.clone() }.publish(&env);
        received
    }
}

fn load_bag(env: &Env, bag_id: u32) -> Bag {
    match env.storage().persistent().get(&DataKey::Bag(bag_id)) {
        Some(bag) => bag,
        None => panic_with_error!(env, Error::BagNotFound),
    }
}

fn split_amount(env: &Env, bag: &Bag, amount_in: i128) -> Vec<i128> {
    // The upper bound keeps the multiplication below far from overflow.
    if amount_in <= 0 || amount_in > i128::MAX / 100_000 {
        panic_with_error!(env, Error::BadAmount);
    }
    let mut parts = Vec::new(env);
    let mut left = amount_in;
    let last = bag.assets.len() - 1;
    for (i, asset) in bag.assets.iter().enumerate() {
        let part = if i as u32 == last {
            left
        } else {
            amount_in * asset.weight_bps as i128 / TOTAL_BPS as i128
        };
        left -= part;
        parts.push_back(part);
    }
    parts
}
