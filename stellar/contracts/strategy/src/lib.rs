//! BAG Strategy: one payment, one signature, several places at once.
//!
//! A strategy is a published plan with arms. Each arm takes a share of the
//! payment and either buys a bag or lends the money in a Blend pool. Opening one
//! fills every arm or nothing; closing pulls any part of any arm back the same way.
//!
//! This contract never holds funds. Bag assets go to the user's wallet and the
//! lending position is opened in the user's own name, so both can be managed
//! without BAG. What is stored here is only the record: how much a user put in
//! and took out, and what each arm acquired.
#![no_std]
use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    panic_with_error, token::TokenClient, vec, Address, Env, Map, String, Vec,
};

pub const MAX_ARMS: u32 = 5;
pub const TOTAL_BPS: u32 = 10_000;
const MAX_NAME: u32 = 48;
const TTL_THRESHOLD: u32 = 17_280 * 30;
const TTL_EXTEND: u32 = 17_280 * 60;

// ---- BAG Registry and Composer ----

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct Route {
    pub venue: Address,
    pub path: Vec<Address>,
    pub min_out: i128,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct Leg {
    pub venue: Address,
    pub path: Vec<Address>,
    pub amount_in: i128,
    pub min_out: i128,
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

#[contractclient(name = "RegistryClient")]
pub trait RegistryInterface {
    fn composer(env: Env) -> Address;
    fn get_bag(env: Env, bag_id: u32) -> Bag;
    fn buy_bag(
        env: Env,
        buyer: Address,
        bag_id: u32,
        token_in: Address,
        amount_in: i128,
        routes: Vec<Route>,
        deadline: u64,
    ) -> Vec<i128>;
}

#[contractclient(name = "ComposerClient")]
pub trait ComposerInterface {
    fn compose(env: Env, user: Address, legs: Vec<Leg>, deadline: u64) -> Vec<i128>;
}

// ---- Blend v2 lending pool ----

/// Plain supply. It is never used as collateral, so it cannot be liquidated.
const BLEND_SUPPLY: u32 = 0;
const BLEND_WITHDRAW: u32 = 1;
/// Blend v2 stores the value of one bToken with 12 decimals.
const BLEND_RATE_ONE: i128 = 1_000_000_000_000;

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct Request {
    pub address: Address,
    pub amount: i128,
    pub request_type: u32,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct Positions {
    pub collateral: Map<u32, i128>,
    pub liabilities: Map<u32, i128>,
    pub supply: Map<u32, i128>,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct ReserveConfig {
    pub c_factor: u32,
    pub decimals: u32,
    pub enabled: bool,
    pub index: u32,
    pub l_factor: u32,
    pub max_util: u32,
    pub r_base: u32,
    pub r_one: u32,
    pub r_three: u32,
    pub r_two: u32,
    pub reactivity: u32,
    pub supply_cap: i128,
    pub util: u32,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct ReserveData {
    pub b_rate: i128,
    pub b_supply: i128,
    pub backstop_credit: i128,
    pub d_rate: i128,
    pub d_supply: i128,
    pub ir_mod: i128,
    pub last_time: u64,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct Reserve {
    pub asset: Address,
    pub config: ReserveConfig,
    pub data: ReserveData,
    pub scalar: i128,
}

#[contractclient(name = "BlendPoolClient")]
pub trait BlendPoolInterface {
    fn get_reserve(env: Env, asset: Address) -> Reserve;
    fn get_positions(env: Env, address: Address) -> Positions;
    fn submit(env: Env, from: Address, spender: Address, to: Address, requests: Vec<Request>) -> Positions;
}

// ---- Strategies ----

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub enum Target {
    /// Buy this bag from the BAG Registry.
    Bag(u32),
    /// Lend the base token in this Blend pool.
    Lend(Address),
}

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct Arm {
    pub target: Target,
    pub weight_bps: u32,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct Strategy {
    pub creator: Address,
    pub name: String,
    /// Paid in when opening and paid out when closing.
    pub base: Address,
    pub arms: Vec<Arm>,
    pub created_at: u64,
}

/// What a user has in a strategy. Profit is `withdrawn` plus today's value of
/// `holdings`, minus `deposited`, all in the base token.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct Position {
    pub deposited: i128,
    pub withdrawn: i128,
    /// Per arm: the amount of each bag asset, or one entry with the bTokens.
    pub holdings: Vec<Vec<i128>>,
}

/// How to take money back from one arm.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct Exit {
    /// Part of this arm to close. 0 leaves it untouched.
    pub share_bps: u32,
    /// Bag arm: how to sell each asset, in the bag's order. Ignored for an asset
    /// that is the base token itself.
    pub routes: Vec<Route>,
    /// Lending arm: base tokens to withdraw. Named by the caller because interest
    /// accrues every ledger, while a signature has to cover an exact amount.
    pub withdraw: i128,
}

#[contracttype]
enum DataKey {
    Registry,
    Composer,
    /// Lending pools a strategy may use. Fixed at deployment: there is no admin.
    Pools,
    Count,
    Strategy(u32),
    Position(Address, u32),
}

#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq)]
pub enum Error {
    StrategyNotFound = 1,
    BadArmCount = 2,
    BadWeights = 3,
    BadName = 4,
    PoolNotAllowed = 5,
    /// The number of inputs does not match the arms or the bag's assets.
    InputMismatch = 6,
    BadAmount = 7,
    Expired = 8,
    /// The pool took a different amount, or gave nothing for it.
    LendFailed = 9,
    NoPosition = 10,
    BadShare = 11,
    /// More than this arm's share of the lending position is worth.
    WithdrawTooLarge = 12,
    /// The same bag or pool appears in two arms.
    DuplicateArm = 13,
}

#[contractevent]
pub struct StrategyCreated {
    #[topic]
    pub creator: Address,
    #[topic]
    pub strategy_id: u32,
}

#[contractevent]
pub struct StrategyOpened {
    #[topic]
    pub user: Address,
    #[topic]
    pub strategy_id: u32,
    pub amount_in: i128,
    pub acquired: Vec<Vec<i128>>,
}

#[contractevent]
pub struct StrategyClosed {
    #[topic]
    pub user: Address,
    #[topic]
    pub strategy_id: u32,
    pub amount_out: i128,
}

#[contract]
pub struct Strategies;

#[contractimpl]
impl Strategies {
    pub fn __constructor(env: Env, registry: Address, pools: Vec<Address>) {
        let store = env.storage().instance();
        store.set(&DataKey::Composer, &RegistryClient::new(&env, &registry).composer());
        store.set(&DataKey::Registry, &registry);
        store.set(&DataKey::Pools, &pools);
        store.set(&DataKey::Count, &0u32);
    }

    pub fn registry(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Registry).unwrap()
    }

    pub fn pools(env: Env) -> Vec<Address> {
        env.storage().instance().get(&DataKey::Pools).unwrap()
    }

    /// Publishes a strategy and returns its id. It cannot be changed afterwards.
    pub fn create(env: Env, creator: Address, name: String, base: Address, arms: Vec<Arm>) -> u32 {
        creator.require_auth();
        if name.is_empty() || name.len() > MAX_NAME {
            panic_with_error!(&env, Error::BadName);
        }
        if arms.is_empty() || arms.len() > MAX_ARMS {
            panic_with_error!(&env, Error::BadArmCount);
        }
        let pools = Self::pools(env.clone());
        let registry = RegistryClient::new(&env, &Self::registry(env.clone()));
        let mut total: u32 = 0;
        for (i, arm) in arms.iter().enumerate() {
            if arm.weight_bps == 0 || arm.weight_bps > TOTAL_BPS {
                panic_with_error!(&env, Error::BadWeights);
            }
            total += arm.weight_bps;
            if arms.iter().skip(i + 1).any(|other| other.target == arm.target) {
                panic_with_error!(&env, Error::DuplicateArm);
            }
            match arm.target {
                // Fails if the bag does not exist.
                Target::Bag(bag_id) => {
                    registry.get_bag(&bag_id);
                }
                Target::Lend(pool) => {
                    if !pools.contains(&pool) {
                        panic_with_error!(&env, Error::PoolNotAllowed);
                    }
                    // Fails if the pool has no market for the base token.
                    BlendPoolClient::new(&env, &pool).get_reserve(&base);
                }
            }
        }
        if total != TOTAL_BPS {
            panic_with_error!(&env, Error::BadWeights);
        }

        let store = env.storage();
        let id: u32 = store.instance().get(&DataKey::Count).unwrap();
        store.instance().set(&DataKey::Count, &(id + 1));
        store.instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND);
        let key = DataKey::Strategy(id);
        let strategy = Strategy { creator: creator.clone(), name, base, arms, created_at: env.ledger().timestamp() };
        store.persistent().set(&key, &strategy);
        store.persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND);
        StrategyCreated { creator, strategy_id: id }.publish(&env);
        id
    }

    pub fn count(env: Env) -> u32 {
        env.storage().instance().get(&DataKey::Count).unwrap()
    }

    pub fn get(env: Env, strategy_id: u32) -> Strategy {
        load(&env, strategy_id)
    }

    pub fn position(env: Env, user: Address, strategy_id: u32) -> Option<Position> {
        env.storage().persistent().get(&DataKey::Position(user, strategy_id))
    }

    /// How a payment is divided over the arms. The last arm gets the rounding dust.
    pub fn split(env: Env, strategy_id: u32, amount_in: i128) -> Vec<i128> {
        split_amount(&env, &load(&env, strategy_id).arms, amount_in)
    }

    /// Fills every arm from one payment, or reverts entirely. `routes` has one
    /// entry per arm: the bag's purchase routes, or an empty list for lending.
    /// Returns what each arm acquired. Opening again adds to the position.
    pub fn open(
        env: Env,
        user: Address,
        strategy_id: u32,
        amount_in: i128,
        routes: Vec<Vec<Route>>,
        deadline: u64,
    ) -> Vec<Vec<i128>> {
        user.require_auth();
        check_deadline(&env, deadline);
        let strategy = load(&env, strategy_id);
        if routes.len() != strategy.arms.len() {
            panic_with_error!(&env, Error::InputMismatch);
        }
        let parts = split_amount(&env, &strategy.arms, amount_in);
        let registry = RegistryClient::new(&env, &Self::registry(env.clone()));

        let mut acquired = Vec::new(&env);
        for ((arm, part), routes) in strategy.arms.iter().zip(parts.iter()).zip(routes.iter()) {
            acquired.push_back(match arm.target {
                Target::Bag(bag_id) => registry.buy_bag(&user, &bag_id, &strategy.base, &part, &routes, &deadline),
                Target::Lend(pool) => vec![&env, lend(&env, &user, &pool, &strategy.base, part)],
            });
        }

        let key = DataKey::Position(user.clone(), strategy_id);
        let position = match env.storage().persistent().get::<_, Position>(&key) {
            None => Position { deposited: amount_in, withdrawn: 0, holdings: acquired.clone() },
            Some(old) => Position {
                deposited: old.deposited + amount_in,
                withdrawn: old.withdrawn,
                holdings: combine(&env, &old.holdings, &acquired, |a, b| a + b),
            },
        };
        save(&env, &key, &position, strategy_id);
        StrategyOpened { user, strategy_id, amount_in, acquired: acquired.clone() }.publish(&env);
        acquired
    }

    /// Takes back any part of any arm in the base token, or reverts entirely.
    /// `exits` has one entry per arm. Returns the base tokens freed.
    pub fn close(env: Env, user: Address, strategy_id: u32, exits: Vec<Exit>, deadline: u64) -> i128 {
        user.require_auth();
        check_deadline(&env, deadline);
        let strategy = load(&env, strategy_id);
        let key = DataKey::Position(user.clone(), strategy_id);
        let old: Position = match env.storage().persistent().get(&key) {
            Some(position) => position,
            None => panic_with_error!(&env, Error::NoPosition),
        };
        if exits.len() != strategy.arms.len() {
            panic_with_error!(&env, Error::InputMismatch);
        }
        if exits.iter().all(|exit| exit.share_bps == 0) {
            panic_with_error!(&env, Error::BadShare);
        }

        let mut amount_out = 0i128;
        let mut released = Vec::new(&env);
        for ((arm, held), exit) in strategy.arms.iter().zip(old.holdings.iter()).zip(exits.iter()) {
            if exit.share_bps > TOTAL_BPS {
                panic_with_error!(&env, Error::BadShare);
            }
            let mut share = Vec::new(&env);
            for amount in held.iter() {
                share.push_back(amount * exit.share_bps as i128 / TOTAL_BPS as i128);
            }
            if exit.share_bps > 0 {
                amount_out += match arm.target {
                    Target::Bag(bag_id) => sell(&env, &user, bag_id, &strategy.base, &share, &exit.routes, deadline),
                    Target::Lend(pool) => {
                        withdraw(&env, &user, &pool, &strategy.base, share.first_unchecked(), exit.withdraw)
                    }
                };
            }
            released.push_back(share);
        }

        let position = Position {
            deposited: old.deposited,
            withdrawn: old.withdrawn + amount_out,
            holdings: combine(&env, &old.holdings, &released, |a, b| a - b),
        };
        save(&env, &key, &position, strategy_id);
        StrategyClosed { user, strategy_id, amount_out }.publish(&env);
        amount_out
    }
}

/// Lends `amount` in the user's own name. Returns the bTokens gained.
fn lend(env: &Env, user: &Address, pool: &Address, base: &Address, amount: i128) -> i128 {
    let token = TokenClient::new(env, base);
    let blend = BlendPoolClient::new(env, pool);
    let index = blend.get_reserve(base).config.index;
    let supplied = blend.get_positions(user).supply.get(index).unwrap_or(0);
    let balance = token.balance(user);
    let request = Request { address: base.clone(), amount, request_type: BLEND_SUPPLY };
    let after = blend.submit(user, user, user, &vec![env, request]);
    let gained = after.supply.get(index).unwrap_or(0) - supplied;
    if gained <= 0 || balance - token.balance(user) != amount {
        panic_with_error!(env, Error::LendFailed);
    }
    gained
}

/// Withdraws `amount`, which may not be worth more than `b_tokens`.
fn withdraw(env: &Env, user: &Address, pool: &Address, base: &Address, b_tokens: i128, amount: i128) -> i128 {
    if amount <= 0 {
        panic_with_error!(env, Error::BadAmount);
    }
    let blend = BlendPoolClient::new(env, pool);
    if amount > b_tokens * blend.get_reserve(base).data.b_rate / BLEND_RATE_ONE {
        panic_with_error!(env, Error::WithdrawTooLarge);
    }
    let token = TokenClient::new(env, base);
    let before = token.balance(user);
    let request = Request { address: base.clone(), amount, request_type: BLEND_WITHDRAW };
    blend.submit(user, user, user, &vec![env, request]);
    token.balance(user) - before
}

/// Sells bag assets for the base token. An asset the user has since moved away is
/// sold only as far as the wallet still holds it, so it cannot block the rest.
fn sell(
    env: &Env,
    user: &Address,
    bag_id: u32,
    base: &Address,
    amounts: &Vec<i128>,
    routes: &Vec<Route>,
    deadline: u64,
) -> i128 {
    let registry: Address = env.storage().instance().get(&DataKey::Registry).unwrap();
    let assets = RegistryClient::new(env, &registry).get_bag(&bag_id).assets;
    if routes.len() != assets.len() {
        panic_with_error!(env, Error::InputMismatch);
    }
    let mut out = 0i128;
    let mut legs = Vec::new(env);
    for ((asset, amount), route) in assets.iter().zip(amounts.iter()).zip(routes.iter()) {
        if asset.token == *base {
            out += amount; // Already the base token, and already in the wallet.
            continue;
        }
        if route.path.first() != Some(asset.token.clone()) || route.path.last() != Some(base.clone()) {
            panic_with_error!(env, Error::InputMismatch);
        }
        let amount_in = amount.min(TokenClient::new(env, &asset.token).balance(user));
        if amount_in > 0 {
            legs.push_back(Leg { venue: route.venue, path: route.path, amount_in, min_out: route.min_out });
        }
    }
    if !legs.is_empty() {
        let composer: Address = env.storage().instance().get(&DataKey::Composer).unwrap();
        out += ComposerClient::new(env, &composer).compose(user, &legs, &deadline).iter().sum::<i128>();
    }
    out
}

fn load(env: &Env, id: u32) -> Strategy {
    match env.storage().persistent().get(&DataKey::Strategy(id)) {
        Some(strategy) => strategy,
        None => panic_with_error!(env, Error::StrategyNotFound),
    }
}

fn save(env: &Env, key: &DataKey, position: &Position, id: u32) {
    let store = env.storage();
    store.persistent().set(key, position);
    store.persistent().extend_ttl(key, TTL_THRESHOLD, TTL_EXTEND);
    store.persistent().extend_ttl(&DataKey::Strategy(id), TTL_THRESHOLD, TTL_EXTEND);
    store.instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND);
}

fn combine(env: &Env, a: &Vec<Vec<i128>>, b: &Vec<Vec<i128>>, f: fn(i128, i128) -> i128) -> Vec<Vec<i128>> {
    let mut out = Vec::new(env);
    for (x, y) in a.iter().zip(b.iter()) {
        let mut row = Vec::new(env);
        for (p, q) in x.iter().zip(y.iter()) {
            row.push_back(f(p, q));
        }
        out.push_back(row);
    }
    out
}

fn check_deadline(env: &Env, deadline: u64) {
    if env.ledger().timestamp() > deadline {
        panic_with_error!(env, Error::Expired);
    }
}

fn split_amount(env: &Env, arms: &Vec<Arm>, amount_in: i128) -> Vec<i128> {
    // The upper bound keeps the multiplication below far from overflow.
    if amount_in <= 0 || amount_in > i128::MAX / 100_000 {
        panic_with_error!(env, Error::BadAmount);
    }
    let mut parts = Vec::new(env);
    let mut left = amount_in;
    let last = arms.len() - 1;
    for (i, arm) in arms.iter().enumerate() {
        let part = if i as u32 == last { left } else { amount_in * arm.weight_bps as i128 / TOTAL_BPS as i128 };
        left -= part;
        parts.push_back(part);
    }
    parts
}
