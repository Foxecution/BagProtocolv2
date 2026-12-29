//! BAG Autopilot: automatic buying (DCA) and rebalancing of a bag, within limits
//! its owner signs once.
//!
//! The money stays in the owner's wallet. Creating a plan is one signature: it
//! stores the limits here and lets this contract take at most the plan's budget
//! from the owner (a SEP-41 allowance with an end date). Each run takes one
//! portion, trades it through the BAG Composer and sends everything back to the
//! owner in the same transaction, so nothing ever rests here.
//!
//! A run is started by the keeper named in the plan, or by the owner. The keeper
//! chooses the route and the moment; the amount, the price limits, the pace and
//! the receiver are fixed by the plan. There is no admin and no fee.
#![no_std]
use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    panic_with_error, symbol_short,
    token::TokenClient,
    vec, Address, Env, IntoVal, String, Symbol, Vec,
};

const BPS: i128 = 10_000;
/// Precision of the shares added up for a price condition.
const SHARE: i128 = 1_000_000;
pub const HOUR: u64 = 3_600;
/// An allowance cannot outlive the network's longest storage time (about 180 days).
pub const MAX_DURATION: u64 = 170 * 86_400;
/// Running plans one owner may have.
pub const MAX_PLANS: u32 = 16;
const TTL_THRESHOLD: u32 = 17_280 * 30;
const TTL_EXTEND: u32 = 17_280 * 60;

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
pub struct BagAsset {
    pub token: Address,
    pub weight_bps: u32,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct Bag {
    pub creator: Address,
    pub name: String,
    pub assets: Vec<BagAsset>,
    pub created_at: u64,
}

#[contractclient(name = "RegistryClient")]
pub trait RegistryInterface {
    fn composer(env: Env) -> Address;
    fn get_bag(env: Env, bag_id: u32) -> Bag;
    fn split(env: Env, bag_id: u32, amount_in: i128) -> Vec<i128>;
}

#[contractclient(name = "ComposerClient")]
pub trait ComposerInterface {
    fn compose(env: Env, user: Address, legs: Vec<Leg>, deadline: u64) -> Vec<i128>;
}

/// SEP-40, the price interface Stellar's oracles share.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[contractclient(name = "OracleClient")]
pub trait OracleInterface {
    fn lastprice(env: Env, asset: Asset) -> Option<PriceData>;
}

/// Buy the bag with `amount`, `runs` times, at most once per `period`.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct DcaTerms {
    pub bag_id: u32,
    pub token_in: Address,
    pub amount: i128,
    pub runs: u32,
    /// Seconds. A period in which nothing was bought is not made up for.
    pub period: u64,
    pub expires_at: u64,
    pub keeper: Address,
    /// What one purchase buys at signing, per asset in the bag's order.
    pub reference: Vec<i128>,
    /// No asset may cost more than this above its reference price.
    pub max_above_bps: u32,
    /// 0 buys by time. Otherwise a run happens only while the whole bag is at
    /// least this much cheaper than at signing, judged by what was received.
    pub drop_bps: u32,
}

/// Bring the bag back to its weights, only when that is worth its cost.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct RebalanceTerms {
    pub bag_id: u32,
    /// The token a rebalance passes through. May be one of the bag's assets.
    pub hub: Address,
    pub oracle: Address,
    pub keeper: Address,
    /// Per asset, what the wallet holds that is not part of this position. Never touched.
    pub reserves: Vec<i128>,
    /// Per asset, the most that may ever be sold.
    pub budgets: Vec<i128>,
    /// The most one run may sell, valued in the oracle's units.
    pub max_per_run: i128,
    pub max_runs: u32,
    pub cooldown: u64,
    pub expires_at: u64,
    /// A run needs an asset at least this far from its weight.
    pub min_drift_bps: u32,
    /// The value a run loses, as a share of the value it puts back in place.
    pub max_cost_bps: u32,
    /// Seconds a price may be old.
    pub max_age: u64,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub enum Terms {
    Dca(DcaTerms),
    Rebalance(RebalanceTerms),
}

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct Plan {
    pub id: u64,
    pub owner: Address,
    pub terms: Terms,
    pub created_at: u64,
    pub runs: u32,
    /// 0 before the first run.
    pub last_run_at: u64,
    /// Taken from the wallet so far: one entry for DCA, one per asset for a rebalance.
    pub used: Vec<i128>,
    pub cancelled: bool,
}

/// One trade of a rebalance. For a sale `amount` is in the asset's own units;
/// for a purchase it is a share of the proceeds in basis points, and all
/// purchases add up to 10,000. The route is ignored when the asset is the hub.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct Trade {
    pub asset: u32,
    pub amount: i128,
    pub route: Route,
}

#[contracttype]
enum DataKey {
    Registry,
    Count,
    Plan(u64),
    /// Ids of an owner's plans that may still run.
    Owned(Address),
    /// The ledger until which an owner's allowance for a token lasts.
    Until(Address, Address),
}

#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq)]
pub enum Error {
    PlanNotFound = 1,
    BadTerms = 2,
    BadDuration = 3,
    TooManyPlans = 4,
    /// Only the plan's keeper or its owner may start a run.
    NotAllowed = 5,
    Cancelled = 6,
    Expired = 7,
    /// All runs were used, or there is no budget left.
    Finished = 8,
    /// This period's purchase is done, or the wait between runs is not over.
    TooEarly = 9,
    BadTrade = 10,
    /// The bag is not yet as cheap as the owner asked.
    PriceNotReached = 11,
    PriceUnavailable = 12,
    OnTarget = 13,
    /// The run would cost more than the owner allows for what it corrects.
    NotWorthIt = 14,
    OverLimit = 15,
}

#[contractevent]
pub struct PlanCreated {
    #[topic]
    pub owner: Address,
    #[topic]
    pub id: u64,
    pub bag_id: u32,
}

#[contractevent]
pub struct PlanCancelled {
    #[topic]
    pub owner: Address,
    #[topic]
    pub id: u64,
}

#[contractevent]
pub struct Bought {
    #[topic]
    pub owner: Address,
    #[topic]
    pub id: u64,
    pub bag_id: u32,
    pub token_in: Address,
    pub amount_in: i128,
    pub received: Vec<i128>,
}

#[contractevent]
pub struct Rebalanced {
    #[topic]
    pub owner: Address,
    #[topic]
    pub id: u64,
    pub bag_id: u32,
    /// How each asset's balance changed, in the bag's order.
    pub changes: Vec<i128>,
    /// In the oracle's units.
    pub cost: i128,
    pub corrected: i128,
}

#[contract]
pub struct Autopilot;

#[contractimpl]
impl Autopilot {
    pub fn __constructor(env: Env, registry: Address) {
        env.storage().instance().set(&DataKey::Registry, &registry);
        env.storage().instance().set(&DataKey::Count, &0u64);
    }

    pub fn registry(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Registry).unwrap()
    }

    /// Number of plans ever created. Ids run from 0.
    pub fn count(env: Env) -> u64 {
        env.storage().instance().get(&DataKey::Count).unwrap()
    }

    /// The `until` to create a plan with. Counts a ledger every four seconds, which
    /// leaves room for faster ledgers and for the time a wallet takes to sign.
    pub fn allowance_end(env: Env, expires_at: u64) -> u32 {
        let ledgers = (seconds_left(&env, expires_at) / 4 + 1) as u32;
        (env.ledger().sequence() + ledgers).min(env.ledger().max_live_until_ledger())
    }

    pub fn get_plan(env: Env, id: u64) -> Plan {
        load(&env, id)
    }

    /// An owner's plans that may still run, and those that ended since the last one was created.
    pub fn plans_of(env: Env, owner: Address) -> Vec<Plan> {
        let mut plans = Vec::new(&env);
        for id in owned(&env, &owner).iter() {
            if let Some(plan) = env.storage().persistent().get::<_, Plan>(&DataKey::Plan(id)) {
                plans.push_back(plan);
            }
        }
        plans
    }

    /// Starts automatic buying. The owner's one signature also covers the
    /// allowance for the whole budget, and nothing more. `until` is the
    /// allowance's last ledger, from `allowance_end`. It is an argument because the
    /// owner signs it: worked out here, it would change while the wallet is open.
    pub fn create_dca(env: Env, owner: Address, terms: DcaTerms, until: u32) -> u64 {
        owner.require_auth();
        let bag = registry(&env).get_bag(&terms.bag_id);
        let positive = terms.amount > 0 && terms.amount <= i128::MAX / 100_000 / terms.runs.max(1) as i128;
        if !positive
            || terms.runs == 0
            || terms.period < HOUR
            || terms.max_above_bps as i128 > BPS
            || terms.drop_bps as i128 >= BPS
            || terms.reference.len() != bag.assets.len()
            || terms.reference.iter().any(|r| r <= 0)
        {
            panic_with_error!(&env, Error::BadTerms);
        }
        check_end(&env, terms.expires_at, until);
        // What the bag holds of the payment token itself never leaves the wallet.
        let budget = to_spend(&env, &terms, &bag) * terms.runs as i128;
        if budget == 0 {
            panic_with_error!(&env, Error::BadTerms);
        }
        add_allowance(&env, &owner, &terms.token_in, budget, until);
        let bag_id = terms.bag_id;
        create(&env, owner, bag_id, Terms::Dca(terms), 1)
    }

    /// Starts automatic rebalancing. The signature also covers one allowance per
    /// asset, for at most its budget.
    pub fn create_rebalance(env: Env, owner: Address, terms: RebalanceTerms, until: u32) -> u64 {
        owner.require_auth();
        let bag = registry(&env).get_bag(&terms.bag_id);
        let assets = bag.assets.len();
        if terms.max_per_run <= 0
            || terms.max_runs == 0
            || terms.cooldown < HOUR
            || terms.min_drift_bps == 0
            || terms.min_drift_bps as i128 >= BPS
            || terms.max_cost_bps as i128 > BPS
            || terms.max_age == 0
            || terms.reserves.len() != assets
            || terms.budgets.len() != assets
            || terms.reserves.iter().chain(terms.budgets.iter()).any(|x| x < 0)
        {
            panic_with_error!(&env, Error::BadTerms);
        }
        check_end(&env, terms.expires_at, until);
        // Fails here, not at the first run, if the oracle lacks one of the prices.
        prices(&env, &terms, &bag);
        for (asset, budget) in bag.assets.iter().zip(terms.budgets.iter()) {
            if budget > 0 {
                add_allowance(&env, &owner, &asset.token, budget, until);
            }
        }
        let bag_id = terms.bag_id;
        create(&env, owner, bag_id, Terms::Rebalance(terms), assets)
    }

    /// Ends a plan for good and takes back what is left of its allowance.
    pub fn cancel(env: Env, id: u64) {
        let mut plan = load(&env, id);
        plan.owner.require_auth();
        if plan.cancelled {
            panic_with_error!(&env, Error::Cancelled);
        }
        match &plan.terms {
            Terms::Dca(t) => {
                let bag = registry(&env).get_bag(&t.bag_id);
                let left = to_spend(&env, t, &bag) * t.runs as i128 - plan.used.get_unchecked(0);
                drop_allowance(&env, &plan.owner, &t.token_in, left);
            }
            Terms::Rebalance(t) => {
                let bag = registry(&env).get_bag(&t.bag_id);
                for (i, asset) in bag.assets.iter().enumerate() {
                    let left = t.budgets.get_unchecked(i as u32) - plan.used.get_unchecked(i as u32);
                    drop_allowance(&env, &plan.owner, &asset.token, left);
                }
            }
        }
        plan.cancelled = true;
        save(&env, &plan);
        let mut ids = owned(&env, &plan.owner);
        if let Some(i) = ids.first_index_of(id) {
            ids.remove(i);
            set_owned(&env, &plan.owner, &ids);
        }
        PlanCancelled { owner: plan.owner, id }.publish(&env);
    }

    /// Makes one purchase. One route per asset in the bag's order; the route of
    /// the payment token itself is ignored.
    ///
    /// `pools` names the pool that takes the input of each swap. It is only a
    /// hint: with a wrong one the run fails, because the transfer it would allow
    /// is not the one the exchange asks for.
    pub fn buy(
        env: Env,
        id: u64,
        caller: Address,
        routes: Vec<Route>,
        pools: Vec<Address>,
        deadline: u64,
    ) -> Vec<i128> {
        let mut plan = load(&env, id);
        let Terms::Dca(terms) = plan.terms.clone() else { panic_with_error!(&env, Error::BadTrade) };
        let now = start(&env, &plan, &caller, &terms.keeper, terms.expires_at, terms.runs);
        if plan.runs > 0 {
            let window = |t: u64| (t - plan.created_at) / terms.period;
            if window(now) <= window(plan.last_run_at) {
                panic_with_error!(&env, Error::TooEarly);
            }
        }
        let bag = registry(&env).get_bag(&terms.bag_id);
        if routes.len() != bag.assets.len() {
            panic_with_error!(&env, Error::BadTrade);
        }
        let parts = registry(&env).split(&terms.bag_id, &terms.amount);
        let spend = to_spend(&env, &terms, &bag);

        plan.runs += 1;
        plan.last_run_at = now;
        plan.used.set(0, plan.used.get_unchecked(0) + spend);
        save(&env, &plan);

        let mut legs = Vec::new(&env);
        for (i, asset) in bag.assets.iter().enumerate() {
            let i = i as u32;
            if asset.token == terms.token_in {
                continue;
            }
            // The dearest price the owner accepts, as an amount. The keeper can only ask for more.
            let floor = terms.reference.get_unchecked(i) * BPS / (BPS + terms.max_above_bps as i128);
            let route = routes.get_unchecked(i);
            let leg = Leg {
                venue: route.venue,
                path: route.path,
                amount_in: parts.get_unchecked(i),
                min_out: route.min_out.max(floor).max(1),
            };
            check_path(&env, &leg, &terms.token_in, &asset.token);
            legs.push_back(leg);
        }
        take(&env, &plan.owner, &terms.token_in, spend);
        let mut bought = trade(&env, &legs, &mut pools.iter(), deadline).iter();

        let mut received = Vec::new(&env);
        let mut share = 0i128;
        for (i, asset) in bag.assets.iter().enumerate() {
            let i = i as u32;
            let amount = if asset.token == terms.token_in {
                parts.get_unchecked(i)
            } else {
                let amount = bought.next().unwrap();
                give(&env, &asset.token, &plan.owner, amount);
                amount
            };
            share += asset.weight_bps as i128 * amount * SHARE / terms.reference.get_unchecked(i);
            received.push_back(amount);
        }
        // `share` is BPS * SHARE at the reference price, and grows as the bag gets cheaper.
        if terms.drop_bps > 0 && share / SHARE * (BPS - terms.drop_bps as i128) < BPS * BPS {
            panic_with_error!(&env, Error::PriceNotReached);
        }
        Bought {
            owner: plan.owner,
            id,
            bag_id: terms.bag_id,
            token_in: terms.token_in,
            amount_in: terms.amount,
            received: received.clone(),
        }
        .publish(&env);
        received
    }

    /// Makes one rebalance: sells what is above its weight into the hub and buys
    /// what is below it. `pools` works as in `buy`, sales first. Returns how each
    /// asset's balance changed.
    pub fn rebalance(
        env: Env,
        id: u64,
        caller: Address,
        sells: Vec<Trade>,
        buys: Vec<Trade>,
        pools: Vec<Address>,
        deadline: u64,
    ) -> Vec<i128> {
        let mut plan = load(&env, id);
        let Terms::Rebalance(terms) = plan.terms.clone() else { panic_with_error!(&env, Error::BadTrade) };
        let now = start(&env, &plan, &caller, &terms.keeper, terms.expires_at, terms.max_runs);
        if plan.runs > 0 && now < plan.last_run_at + terms.cooldown {
            panic_with_error!(&env, Error::TooEarly);
        }
        let bag = registry(&env).get_bag(&terms.bag_id);
        let prices = prices(&env, &terms, &bag);
        let before = position(&env, &plan.owner, &terms, &bag, &prices);
        if before.drift_bps < terms.min_drift_bps as i128 {
            panic_with_error!(&env, Error::OnTarget);
        }

        // Every sale is of something above its weight, within its budget and the run's limit.
        let mut value = 0i128;
        let mut done = Vec::new(&env);
        let mut legs = Vec::new(&env);
        let mut proceeds = 0i128;
        for sell in sells.iter() {
            check_trade(&env, &mut done, &sell, &before, true);
            let i = sell.asset;
            let token = bag.assets.get_unchecked(i).token;
            let used = plan.used.get_unchecked(i) + sell.amount;
            let held = before.held.get_unchecked(i);
            let sold = value_of(sell.amount, &prices.get_unchecked(i));
            value += sold;
            if used > terms.budgets.get_unchecked(i) || sell.amount > held || value > terms.max_per_run {
                panic_with_error!(&env, Error::OverLimit);
            }
            plan.used.set(i, used);
            take(&env, &plan.owner, &token, sell.amount);
            if token == terms.hub {
                proceeds += sell.amount;
            } else {
                let leg = leg_of(&sell.route, sell.amount);
                check_path(&env, &leg, &token, &terms.hub);
                legs.push_back(leg);
            }
        }
        plan.runs += 1;
        plan.last_run_at = now;
        save(&env, &plan);

        let mut pools = pools.iter();
        for out in trade(&env, &legs, &mut pools, deadline).iter() {
            proceeds += out;
        }

        let mut legs = Vec::new(&env);
        let mut left = proceeds;
        let mut shares = 0i128;
        for (n, buy) in buys.iter().enumerate() {
            check_trade(&env, &mut done, &buy, &before, false);
            let token = bag.assets.get_unchecked(buy.asset).token;
            shares += buy.amount;
            let spend = if n as u32 == buys.len() - 1 { left } else { proceeds * buy.amount / BPS };
            left -= spend;
            if token == terms.hub {
                give(&env, &token, &plan.owner, spend);
            } else {
                let leg = leg_of(&buy.route, spend);
                check_path(&env, &leg, &terms.hub, &token);
                legs.push_back(leg);
            }
        }
        if sells.is_empty() || shares != BPS {
            panic_with_error!(&env, Error::BadTrade);
        }
        let bought = trade(&env, &legs, &mut pools, deadline);
        for (leg, out) in legs.iter().zip(bought.iter()) {
            give(&env, &leg.path.last_unchecked(), &plan.owner, out);
        }

        let after = position(&env, &plan.owner, &terms, &bag, &prices);
        let cost = (before.total - after.total).max(0);
        let corrected = before.misplaced - after.misplaced;
        if corrected <= 0 || cost * BPS > corrected * terms.max_cost_bps as i128 {
            panic_with_error!(&env, Error::NotWorthIt);
        }
        let mut changes = Vec::new(&env);
        for (b, a) in before.held.iter().zip(after.held.iter()) {
            changes.push_back(a - b);
        }
        Rebalanced { owner: plan.owner, id, bag_id: terms.bag_id, changes: changes.clone(), cost, corrected }
            .publish(&env);
        changes
    }

    /// The position as `rebalance` judges it now: value per asset, total, value
    /// in the wrong place, and the largest drift in basis points.
    pub fn check(env: Env, id: u64) -> Position {
        let plan = load(&env, id);
        let Terms::Rebalance(terms) = &plan.terms else { panic_with_error!(&env, Error::BadTrade) };
        let bag = registry(&env).get_bag(&terms.bag_id);
        position(&env, &plan.owner, terms, &bag, &prices(&env, terms, &bag))
    }
}

/// A rebalanced position. Values are in the oracle's units.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct Position {
    /// Token units per asset, without its reserve.
    pub held: Vec<i128>,
    pub values: Vec<i128>,
    /// Value above (or below, if negative) the asset's weight.
    pub gaps: Vec<i128>,
    pub total: i128,
    pub misplaced: i128,
    pub drift_bps: i128,
}

/// A price and the size of one whole token.
type Price = (i128, i128);

fn prices(env: &Env, terms: &RebalanceTerms, bag: &Bag) -> Vec<Price> {
    let oracle = OracleClient::new(env, &terms.oracle);
    let now = env.ledger().timestamp();
    let mut prices = Vec::new(env);
    for asset in bag.assets.iter() {
        let fresh = oracle
            .lastprice(&Asset::Stellar(asset.token.clone()))
            .filter(|p| p.price > 0 && p.timestamp <= now && now - p.timestamp <= terms.max_age);
        let Some(p) = fresh else { panic_with_error!(env, Error::PriceUnavailable) };
        prices.push_back((p.price, 10i128.pow(TokenClient::new(env, &asset.token).decimals())));
    }
    prices
}

fn value_of(amount: i128, (price, unit): &Price) -> i128 {
    amount * price / unit
}

fn position(env: &Env, owner: &Address, terms: &RebalanceTerms, bag: &Bag, prices: &Vec<Price>) -> Position {
    let mut p = Position {
        held: Vec::new(env), values: Vec::new(env), gaps: Vec::new(env), total: 0, misplaced: 0, drift_bps: 0,
    };
    for ((asset, reserve), price) in bag.assets.iter().zip(terms.reserves.iter()).zip(prices.iter()) {
        let held = (TokenClient::new(env, &asset.token).balance(owner) - reserve).max(0);
        let value = value_of(held, &price);
        p.held.push_back(held);
        p.values.push_back(value);
        p.total += value;
    }
    if p.total <= 0 {
        return p;
    }
    for (asset, value) in bag.assets.iter().zip(p.values.iter()) {
        let gap = value - p.total * asset.weight_bps as i128 / BPS;
        p.gaps.push_back(gap);
        p.misplaced += gap.max(0);
        p.drift_bps = p.drift_bps.max(gap.abs() * BPS / p.total);
    }
    p
}

/// Each asset is traded at most once, in the direction of its weight.
fn check_trade(env: &Env, done: &mut Vec<u32>, trade: &Trade, before: &Position, sell: bool) {
    let gap = before.gaps.get(trade.asset).unwrap_or(0);
    let right_way = if sell { gap > 0 } else { gap < 0 };
    if !right_way || trade.amount <= 0 || done.contains(trade.asset) {
        panic_with_error!(env, Error::BadTrade);
    }
    done.push_back(trade.asset);
}

fn check_path(env: &Env, leg: &Leg, from: &Address, to: &Address) {
    if leg.path.first().as_ref() != Some(from) || leg.path.last().as_ref() != Some(to) {
        panic_with_error!(env, Error::BadTrade);
    }
}

fn leg_of(route: &Route, amount_in: i128) -> Leg {
    Leg { venue: route.venue.clone(), path: route.path.clone(), amount_in, min_out: route.min_out }
}

/// Swaps what this contract just received. It cannot sign, so it states in
/// advance the exact calls it allows: one swap per leg > one transfer of that
/// leg's input to its pool.
fn trade(env: &Env, legs: &Vec<Leg>, pools: &mut impl Iterator<Item = Address>, deadline: u64) -> Vec<i128> {
    if legs.is_empty() {
        return Vec::new(env);
    }
    let me = env.current_contract_address();
    let mut allowed = Vec::new(env);
    for leg in legs.iter() {
        let Some(pool) = pools.next() else { panic_with_error!(env, Error::BadTrade) };
        let transfer = allow(
            &leg.path.first_unchecked(),
            symbol_short!("transfer"),
            (me.clone(), pool, leg.amount_in).into_val(env),
            Vec::new(env),
        );
        allowed.push_back(allow(
            &leg.venue,
            Symbol::new(env, "swap_exact_tokens_for_tokens"),
            (leg.amount_in, leg.min_out, leg.path.clone(), me.clone(), deadline).into_val(env),
            vec![env, transfer],
        ));
    }
    let composer = registry(env).composer();
    env.authorize_as_current_contract(allowed);
    ComposerClient::new(env, &composer).compose(&me, legs, &deadline)
}

fn allow(
    contract: &Address,
    fn_name: Symbol,
    args: Vec<soroban_sdk::Val>,
    sub_invocations: Vec<InvokerContractAuthEntry>,
) -> InvokerContractAuthEntry {
    InvokerContractAuthEntry::Contract(SubContractInvocation {
        context: ContractContext { contract: contract.clone(), fn_name, args },
        sub_invocations,
    })
}

fn take(env: &Env, owner: &Address, token: &Address, amount: i128) {
    let me = env.current_contract_address();
    TokenClient::new(env, token).transfer_from(&me, owner, &me, &amount);
}

fn give(env: &Env, token: &Address, owner: &Address, amount: i128) {
    if amount > 0 {
        TokenClient::new(env, token).transfer(&env.current_contract_address(), owner, &amount);
    }
}

/// What one purchase takes from the wallet: the amount without the payment token's own share.
fn to_spend(env: &Env, terms: &DcaTerms, bag: &Bag) -> i128 {
    let parts = registry(env).split(&terms.bag_id, &terms.amount);
    let own = bag.assets.iter().zip(parts.iter()).find(|(a, _)| a.token == terms.token_in);
    terms.amount - own.map_or(0, |(_, part)| part)
}

/// The checks every run shares. Returns the time.
fn start(env: &Env, plan: &Plan, caller: &Address, keeper: &Address, expires_at: u64, runs: u32) -> u64 {
    if caller != keeper && *caller != plan.owner {
        panic_with_error!(env, Error::NotAllowed);
    }
    caller.require_auth();
    let now = env.ledger().timestamp();
    if plan.cancelled {
        panic_with_error!(env, Error::Cancelled);
    }
    if now >= expires_at {
        panic_with_error!(env, Error::Expired);
    }
    if plan.runs >= runs {
        panic_with_error!(env, Error::Finished);
    }
    now
}

fn create(env: &Env, owner: Address, bag_id: u32, terms: Terms, counters: u32) -> u64 {
    let id = Autopilot::count(env.clone());
    env.storage().instance().set(&DataKey::Count, &(id + 1));
    env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND);

    let mut ids = Vec::new(env);
    for other in owned(env, &owner).iter() {
        let plan: Option<Plan> = env.storage().persistent().get(&DataKey::Plan(other));
        if plan.is_some_and(|p| !ended(env, &p)) {
            ids.push_back(other);
        }
    }
    if ids.len() >= MAX_PLANS {
        panic_with_error!(env, Error::TooManyPlans);
    }
    ids.push_back(id);
    set_owned(env, &owner, &ids);

    let mut used = Vec::new(env);
    for _ in 0..counters {
        used.push_back(0i128);
    }
    let created_at = env.ledger().timestamp();
    save(env, &Plan { id, owner: owner.clone(), terms, created_at, runs: 0, last_run_at: 0, used, cancelled: false });
    PlanCreated { owner, id, bag_id }.publish(env);
    id
}

fn ended(env: &Env, plan: &Plan) -> bool {
    let (expires_at, runs) = match &plan.terms {
        Terms::Dca(t) => (t.expires_at, t.runs),
        Terms::Rebalance(t) => (t.expires_at, t.max_runs),
    };
    plan.cancelled || plan.runs >= runs || env.ledger().timestamp() >= expires_at
}

fn seconds_left(env: &Env, expires_at: u64) -> u64 {
    let now = env.ledger().timestamp();
    if expires_at <= now || expires_at - now > MAX_DURATION {
        panic_with_error!(env, Error::BadDuration);
    }
    expires_at - now
}

/// The allowance must outlast the plan at a ledger every five seconds. The token
/// itself refuses one that is longer than the network allows.
fn check_end(env: &Env, expires_at: u64, until: u32) {
    let ledgers = (seconds_left(env, expires_at) / 5) as u32;
    if until < env.ledger().sequence() + ledgers {
        panic_with_error!(env, Error::BadDuration);
    }
}

/// One allowance serves all plans of an owner that spend the same token.
fn add_allowance(env: &Env, owner: &Address, token: &Address, amount: i128, until: u32) {
    let me = env.current_contract_address();
    let client = TokenClient::new(env, token);
    let key = DataKey::Until(owner.clone(), token.clone());
    let until = until.max(env.storage().persistent().get(&key).unwrap_or(0));
    client.approve(owner, &me, &(client.allowance(owner, &me) + amount), &until);
    env.storage().persistent().set(&key, &until);
    keep(env, &key);
}

fn drop_allowance(env: &Env, owner: &Address, token: &Address, amount: i128) {
    let me = env.current_contract_address();
    let client = TokenClient::new(env, token);
    let now = client.allowance(owner, &me);
    if amount > 0 && now > 0 {
        let until: u32 = env.storage().persistent().get(&DataKey::Until(owner.clone(), token.clone())).unwrap_or(0);
        client.approve(owner, &me, &(now - amount).max(0), &until.max(env.ledger().sequence()));
    }
}

fn registry(env: &Env) -> RegistryClient<'_> {
    RegistryClient::new(env, &Autopilot::registry(env.clone()))
}

fn load(env: &Env, id: u64) -> Plan {
    match env.storage().persistent().get(&DataKey::Plan(id)) {
        Some(plan) => plan,
        None => panic_with_error!(env, Error::PlanNotFound),
    }
}

fn save(env: &Env, plan: &Plan) {
    let key = DataKey::Plan(plan.id);
    env.storage().persistent().set(&key, plan);
    keep(env, &key);
    env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND);
}

fn owned(env: &Env, owner: &Address) -> Vec<u64> {
    env.storage().persistent().get(&DataKey::Owned(owner.clone())).unwrap_or(Vec::new(env))
}

fn set_owned(env: &Env, owner: &Address, ids: &Vec<u64>) {
    let key = DataKey::Owned(owner.clone());
    env.storage().persistent().set(&key, ids);
    keep(env, &key);
}

/// Stored for as long as the network allows, which is longer than any plan.
fn keep(env: &Env, key: &DataKey) {
    let max = env.storage().max_ttl();
    env.storage().persistent().extend_ttl(key, max, max);
}
