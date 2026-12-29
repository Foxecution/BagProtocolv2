#![cfg(test)]
extern crate std;
use super::*;
use bag_composer::{Composer, ComposerClient as RealComposer, Error as ComposerError, Leg as ComposerLeg};
use bag_demo_amm::{DemoAmm, DemoAmmClient};
use bag_demo_token::{DemoToken, DemoTokenClient};
use soroban_sdk::{
    contract, contractimpl,
    testutils::{Address as _, Ledger},
    vec, Error as SdkError, InvokeError,
};

const ONE: i128 = 10_000_000;
const NOW: u64 = 1_800_000_000;
const DAY: u64 = 86_400;

struct Setup {
    env: Env,
    composer: RealComposer<'static>,
    registry: RegistryClient<'static>,
    amm: Address,
    usd: DemoTokenClient<'static>,
    stocks: [DemoTokenClient<'static>; 3],
    buyer: Address,
}

fn setup() -> Setup {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(NOW);
    let admin = Address::generate(&env);
    let buyer = Address::generate(&env);
    let token = |symbol: &str, faucet: i128| {
        let s = String::from_str(&env, symbol);
        DemoTokenClient::new(&env, &env.register(DemoToken, (&admin, &s, &s, faucet)))
    };
    let usd = token("tUSD", 1_000 * ONE);
    let stocks = [token("tAAA", 0), token("tBBB", 0), token("tCCC", 0)];
    let amm = env.register(DemoAmm, ());
    let amm_client = DemoAmmClient::new(&env, &amm);
    usd.mint(&admin, &(3_000_000 * ONE));
    for (t, price) in stocks.iter().zip([200i128, 100, 50]) {
        let amount = 1_000_000 * ONE / price;
        t.mint(&admin, &amount);
        amm_client.add_liquidity(&usd.address, &t.address, &(1_000_000 * ONE), &amount, &0, &0, &admin, &NOW);
    }
    let composer_id = env.register(Composer, (&admin, vec![&env, amm.clone()], DAY));
    let composer = RealComposer::new(&env, &composer_id);
    let registry = RegistryClient::new(&env, &env.register(Registry, (&composer_id,)));
    usd.faucet(&buyer);
    Setup { env, composer, registry, amm, usd, stocks, buyer }
}

impl Setup {
    fn assets(&self, weights: [u32; 3]) -> Vec<Asset> {
        let mut out = Vec::new(&self.env);
        for (t, weight_bps) in self.stocks.iter().zip(weights) {
            out.push_back(Asset { token: t.address.clone(), weight_bps });
        }
        out
    }
    fn create(&self) -> u32 {
        self.registry.create_bag(&self.buyer, &String::from_str(&self.env, "Tech"), &self.assets([5_000, 3_000, 2_000]))
    }
    /// Routes with a minimum `slippage_bps` below the live quote.
    fn routes(&self, id: u32, amount: i128, slippage_bps: i128) -> Vec<Route> {
        let mut out = Vec::new(&self.env);
        for (t, part) in self.stocks.iter().zip(self.registry.split(&id, &amount).iter()) {
            let path = vec![&self.env, self.usd.address.clone(), t.address.clone()];
            let q = self.composer.quote(&self.amm, &path, &part);
            out.push_back(Route { venue: self.amm.clone(), path, min_out: q * (10_000 - slippage_bps) / 10_000 });
        }
        out
    }
}

fn code<T, E>(r: Result<Result<T, E>, Result<SdkError, InvokeError>>) -> SdkError {
    match r {
        Err(Ok(e)) => e,
        _ => panic!("expected a contract error"),
    }
}
fn err(e: u32) -> SdkError {
    SdkError::from_contract_error(e)
}

#[test]
fn buys_a_bag_and_keeps_nothing() {
    let s = setup();
    let id = s.create();
    let got = s.registry.buy_bag(&s.buyer, &id, &s.usd.address, &(100 * ONE), &s.routes(id, 100 * ONE, 50), &NOW);
    // $50 / $30 / $20 at prices 200 / 100 / 50, less 0.3% fee and small impact.
    for (out, ideal) in got.iter().zip([ONE / 4, 3 * ONE / 10, 4 * ONE / 10]) {
        assert!(out < ideal && out > ideal * 996 / 1000, "{out} vs {ideal}");
    }
    assert_eq!(s.usd.balance(&s.buyer), 900 * ONE);
    for (t, out) in s.stocks.iter().zip(got.iter()) {
        assert_eq!(t.balance(&s.buyer), out);
        assert_eq!(t.balance(&s.registry.address), 0);
        assert_eq!(t.balance(&s.composer.address), 0);
    }
    assert_eq!(s.usd.balance(&s.composer.address), 0);
    assert_eq!(s.registry.buys(&id), 1);
}

#[test]
fn one_failing_leg_reverts_everything() {
    let s = setup();
    let id = s.create();
    let mut routes = s.routes(id, 100 * ONE, 50);
    let mut last = routes.get_unchecked(2);
    last.min_out *= 2;
    routes.set(2, last);
    assert!(s.registry.try_buy_bag(&s.buyer, &id, &s.usd.address, &(100 * ONE), &routes, &NOW).is_err());
    assert_eq!(s.usd.balance(&s.buyer), 1_000 * ONE);
    assert!(s.stocks.iter().all(|t| t.balance(&s.buyer) == 0));
    assert_eq!(s.registry.buys(&id), 0);
}

#[test]
fn needs_the_buyers_authorization() {
    let s = setup();
    let id = s.create();
    let routes = s.routes(id, ONE, 50);
    s.env.set_auths(&[]);
    assert!(s.registry.try_buy_bag(&s.buyer, &id, &s.usd.address, &ONE, &routes, &NOW).is_err());
    let legs = vec![&s.env, ComposerLeg {
        venue: s.amm.clone(), path: routes.get_unchecked(0).path, amount_in: ONE, min_out: 1,
    }];
    assert!(s.composer.try_compose(&s.buyer, &legs, &NOW).is_err());
    assert!(s.composer.try_propose_venue(&s.buyer).is_err());
    assert!(s.composer.try_remove_venue(&s.amm).is_err());
}

#[test]
fn the_buyer_signs_one_tree_covering_every_transfer() {
    let s = setup();
    let id = s.create();
    s.registry.buy_bag(&s.buyer, &id, &s.usd.address, &(100 * ONE), &s.routes(id, 100 * ONE, 50), &NOW);
    let auths = s.env.auths();
    assert_eq!(auths.len(), 1);
    let (who, buy) = &auths[0];
    assert_eq!(who, &s.buyer);
    let compose = &buy.sub_invocations[0];
    assert_eq!(compose.sub_invocations.len(), 3); // one per swap
    assert!(compose.sub_invocations.iter().all(|swap| swap.sub_invocations.len() == 1)); // one transfer each
}

#[test]
fn payment_token_inside_the_bag_stays_in_the_wallet() {
    let s = setup();
    let assets = vec![
        &s.env,
        Asset { token: s.usd.address.clone(), weight_bps: 4_000 },
        Asset { token: s.stocks[0].address.clone(), weight_bps: 6_000 },
    ];
    let id = s.registry.create_bag(&s.buyer, &String::from_str(&s.env, "Half cash"), &assets);
    let path = vec![&s.env, s.usd.address.clone(), s.stocks[0].address.clone()];
    let route = Route { venue: s.amm.clone(), path, min_out: 1 };
    let got = s.registry.buy_bag(&s.buyer, &id, &s.usd.address, &(100 * ONE), &vec![&s.env, route.clone(), route], &NOW);
    assert_eq!(got.get_unchecked(0), 40 * ONE);
    assert_eq!(s.usd.balance(&s.buyer), 940 * ONE);
    assert_eq!(s.stocks[0].balance(&s.buyer), got.get_unchecked(1));
}

#[test]
fn routes_must_match_the_bag() {
    let s = setup();
    let id = s.create();
    let good = s.routes(id, ONE, 50);
    let mut swapped = good.clone();
    swapped.set(0, good.get_unchecked(1));
    let mut short = good.clone();
    short.pop_back();
    for bad in [swapped, short] {
        let r = s.registry.try_buy_bag(&s.buyer, &id, &s.usd.address, &ONE, &bad, &NOW);
        assert_eq!(code(r), err(Error::RouteMismatch as u32));
    }
}

#[test]
fn refuses_invalid_bags() {
    let s = setup();
    let name = String::from_str(&s.env, "Bad");
    let try_create = |a: &Vec<Asset>| code(s.registry.try_create_bag(&s.buyer, &name, a));
    assert_eq!(try_create(&s.assets([5_000, 3_000, 1_999])), err(Error::BadWeights as u32));
    assert_eq!(try_create(&s.assets([10_000, 0, 0])), err(Error::BadWeights as u32));
    let one = s.assets([5_000, 3_000, 2_000]).slice(0..1);
    assert_eq!(try_create(&one), err(Error::BadAssetCount as u32));
    let a = Asset { token: s.usd.address.clone(), weight_bps: 5_000 };
    assert_eq!(try_create(&vec![&s.env, a.clone(), a]), err(Error::DuplicateAsset as u32));
    let r = s.registry.try_create_bag(&s.buyer, &String::from_str(&s.env, ""), &s.assets([5_000, 3_000, 2_000]));
    assert_eq!(code(r), err(Error::BadName as u32));
    assert_eq!(code(s.registry.try_get_bag(&7)), err(Error::BagNotFound as u32));
}

#[test]
fn split_adds_up_exactly() {
    let s = setup();
    let id = s.registry.create_bag(&s.buyer, &String::from_str(&s.env, "Thirds"), &s.assets([3_333, 3_333, 3_334]));
    for amount in [1i128, 7, 9_999, 123_456_789] {
        assert_eq!(s.registry.split(&id, &amount).iter().sum::<i128>(), amount);
    }
    assert_eq!(code(s.registry.try_split(&id, &0)), err(Error::BadAmount as u32));
}

#[test]
fn composer_guards() {
    let s = setup();
    let path = vec![&s.env, s.usd.address.clone(), s.stocks[0].address.clone()];
    let leg = ComposerLeg { venue: s.amm.clone(), path: path.clone(), amount_in: ONE, min_out: 1 };
    let run = |l: ComposerLeg, deadline: u64| code(s.composer.try_compose(&s.buyer, &vec![&s.env, l], &deadline));
    assert_eq!(run(leg.clone(), NOW - 1), err(ComposerError::Expired as u32));
    assert_eq!(run(ComposerLeg { min_out: 0, ..leg.clone() }, NOW), err(ComposerError::NoMinimum as u32));
    assert_eq!(run(ComposerLeg { amount_in: -1, ..leg.clone() }, NOW), err(ComposerError::BadAmount as u32));
    let same = vec![&s.env, s.usd.address.clone(), s.usd.address.clone()];
    assert_eq!(run(ComposerLeg { path: same, ..leg.clone() }, NOW), err(ComposerError::BadPath as u32));
    let loop_path = vec![&s.env, s.usd.address.clone(), s.stocks[0].address.clone(), s.usd.address.clone()];
    assert_eq!(run(ComposerLeg { path: loop_path, ..leg.clone() }, NOW), err(ComposerError::BadPath as u32));
    s.composer.remove_venue(&s.amm);
    assert_eq!(run(leg, NOW), err(ComposerError::VenueNotAllowed as u32));
}

/// Claims success without paying out.
#[contract]
struct LyingVenue;
#[contractimpl]
impl LyingVenue {
    pub fn swap_exact_tokens_for_tokens(
        env: Env, amount_in: i128, _amount_out_min: i128, path: Vec<Address>, to: Address, _deadline: u64,
    ) -> Vec<i128> {
        TokenClient::new(&env, &path.first_unchecked()).transfer(&to, &env.current_contract_address(), &amount_in);
        vec![&env, amount_in, i128::MAX]
    }
}

/// Waits out the delay without moving the clock past the tests' deadline.
fn enable(s: &Setup, venue: &Address) {
    s.env.ledger().set_timestamp(NOW - DAY);
    s.composer.propose_venue(venue);
    s.env.ledger().set_timestamp(NOW);
    s.composer.activate_venue(venue);
}

/// Pays out, but takes one unit more than the leg allows.
#[contract]
struct GreedyVenue;
#[contractimpl]
impl GreedyVenue {
    pub fn swap_exact_tokens_for_tokens(
        env: Env, amount_in: i128, amount_out_min: i128, path: Vec<Address>, to: Address, _deadline: u64,
    ) -> Vec<i128> {
        let me = env.current_contract_address();
        TokenClient::new(&env, &path.first_unchecked()).transfer(&to, &me, &(amount_in + 1));
        TokenClient::new(&env, &path.last_unchecked()).transfer(&me, &to, &amount_out_min);
        vec![&env, amount_in, amount_out_min]
    }
}

#[test]
fn a_greedy_venue_is_reverted() {
    let s = setup();
    let venue = s.env.register(GreedyVenue, ());
    enable(&s, &venue);
    s.stocks[0].mint(&venue, &ONE);
    let path = vec![&s.env, s.usd.address.clone(), s.stocks[0].address.clone()];
    let legs = vec![&s.env, ComposerLeg { venue, path, amount_in: ONE, min_out: 1 }];
    assert_eq!(code(s.composer.try_compose(&s.buyer, &legs, &NOW)), err(ComposerError::WrongInputSpent as u32));
}

#[test]
fn new_venues_wait_out_the_delay() {
    let s = setup();
    let venue = s.env.register(LyingVenue, ());
    let fail = |r: Result<Result<(), soroban_sdk::ConversionError>, Result<SdkError, InvokeError>>| code(r);
    assert_eq!(fail(s.composer.try_activate_venue(&venue)), err(ComposerError::NotProposed as u32));
    assert_eq!(s.composer.propose_venue(&venue), NOW + DAY);
    assert_eq!(fail(s.composer.try_activate_venue(&venue)), err(ComposerError::TooEarly as u32));
    assert!(!s.composer.is_venue(&venue));
    s.env.ledger().set_timestamp(NOW + DAY);
    s.composer.activate_venue(&venue);
    assert!(s.composer.is_venue(&venue));
}

#[test]
fn a_lying_venue_cannot_keep_the_money() {
    let s = setup();
    let venue = s.env.register(LyingVenue, ());
    enable(&s, &venue);
    let path = vec![&s.env, s.usd.address.clone(), s.stocks[0].address.clone()];
    let legs = vec![&s.env, ComposerLeg { venue, path, amount_in: ONE, min_out: 1 }];
    assert_eq!(code(s.composer.try_compose(&s.buyer, &legs, &NOW)), err(ComposerError::InsufficientOutput as u32));
    assert_eq!(s.usd.balance(&s.buyer), 1_000 * ONE);
}

#[test]
fn composer_also_sells_and_routes_through_two_pools() {
    let s = setup();
    let id = s.create();
    let got = s.registry.buy_bag(&s.buyer, &id, &s.usd.address, &(100 * ONE), &s.routes(id, 100 * ONE, 50), &NOW);
    let a = s.stocks[0].address.clone();
    let hop = vec![&s.env, a, s.usd.address.clone(), s.stocks[1].address.clone()];
    let before = s.stocks[1].balance(&s.buyer);
    let out = s.composer.compose(
        &s.buyer,
        &vec![&s.env, ComposerLeg { venue: s.amm.clone(), path: hop, amount_in: got.get_unchecked(0), min_out: 1 }],
        &NOW,
    );
    assert_eq!(s.stocks[0].balance(&s.buyer), 0);
    assert_eq!(s.stocks[1].balance(&s.buyer), before + out.get_unchecked(0));
}
