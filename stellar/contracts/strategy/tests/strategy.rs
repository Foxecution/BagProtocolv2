//! Runs strategies through BAG's own contracts and Blend's real, compiled pool.
//! Only Blend's backstop and price oracle are stand-ins.
use bag_composer::{Composer, ComposerClient};
use bag_demo_amm::{DemoAmm, DemoAmmClient};
use bag_demo_token::{DemoToken, DemoTokenClient};
use bag_registry::{Asset, Registry, RegistryClient};
use bag_strategy::{
    Arm, BlendPoolClient, Error, Exit, Request, ReserveConfig, Route, Strategies, StrategiesClient, Target,
};
use soroban_sdk::{
    contract, contractimpl, contracttype,
    testutils::{Address as _, AuthorizedFunction, AuthorizedInvocation, Ledger},
    vec, Address, Env, IntoVal, InvokeError, String, Symbol, Val, Vec,
};

const ONE: i128 = 10_000_000;
const NOW: u64 = 1_800_000_000;
const DEADLINE: u64 = NOW + 300;
const YEAR: u64 = 365 * 86_400;

#[contracttype]
pub struct PoolBackstopData {
    pub blnd: i128,
    pub q4w_pct: i128,
    pub shares: i128,
    pub token_spot_price: i128,
    pub tokens: i128,
    pub usdc: i128,
}
#[contract]
pub struct Backstop;
#[contractimpl]
impl Backstop {
    pub fn pool_data(_env: Env, _pool: Address) -> PoolBackstopData {
        let m = 1_000_000 * ONE;
        PoolBackstopData { blnd: m, q4w_pct: 0, shares: m, token_spot_price: ONE, tokens: m, usdc: m }
    }
}

#[contracttype]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}
#[contract]
pub struct Oracle;
#[contractimpl]
impl Oracle {
    pub fn decimals(_env: Env) -> u32 {
        7
    }
    pub fn lastprice(env: Env, _asset: Val) -> Option<PriceData> {
        Some(PriceData { price: ONE, timestamp: env.ledger().timestamp() })
    }
}

fn call(env: &Env, contract: &Address, function: &str, args: Vec<Val>) {
    let _: Val = env.invoke_contract(contract, &Symbol::new(env, function), args);
}

struct World<'a> {
    env: Env,
    admin: Address,
    user: Address,
    cash: DemoTokenClient<'a>,
    a: DemoTokenClient<'a>,
    b: DemoTokenClient<'a>,
    amm: Address,
    composer: ComposerClient<'a>,
    pool: BlendPoolClient<'a>,
    strategies: StrategiesClient<'a>,
}

/// A pool whose base token is lent out to 50%, so it earns interest.
fn blend(env: &Env, admin: &Address, cash: &DemoTokenClient) -> Address {
    let pool = env.register(
        include_bytes!("blend/pool.wasm").as_slice(),
        (
            admin,
            String::from_str(env, "Test"),
            env.register(Oracle, ()),
            0_1000000u32,
            4u32,
            0i128,
            env.register(Backstop, ()),
            Address::generate(env),
        ),
    );
    let config = ReserveConfig {
        c_factor: 0_9000000, decimals: 7, enabled: true, index: 0, l_factor: 0_9000000, max_util: 0_9500000,
        r_base: 0_0100000, r_one: 0_0500000, r_three: 1_5000000, r_two: 0_5000000, reactivity: 20,
        supply_cap: 1_000_000_000 * ONE, util: 0_7500000,
    };
    call(env, &pool, "queue_set_reserve", vec![env, cash.address.into_val(env), config.into_val(env)]);
    call(env, &pool, "set_reserve", vec![env, cash.address.into_val(env)]);
    call(env, &pool, "set_status", vec![env, 0u32.into_val(env)]);
    let request = |amount: i128, request_type: u32| Request { address: cash.address.clone(), amount, request_type };
    BlendPoolClient::new(env, &pool).submit(
        admin, admin, admin,
        &vec![env, request(100_000 * ONE, 2), request(50_000 * ONE, 4)], // supply collateral, borrow
    );
    pool
}

fn world<'a>() -> World<'a> {
    let env = Env::default();
    env.mock_all_auths();
    env.cost_estimate().budget().reset_unlimited();
    env.ledger().set_timestamp(NOW);
    let admin = Address::generate(&env);
    let user = Address::generate(&env);
    let token = |symbol: &str| {
        let s = String::from_str(&env, symbol);
        DemoTokenClient::new(&env, &env.register(DemoToken, (&admin, &s, &s, 0i128)))
    };
    let (cash, a, b) = (token("CASH"), token("A"), token("B"));
    cash.mint(&admin, &(10_000_000 * ONE));
    cash.mint(&user, &(1_000 * ONE));
    let amm = env.register(DemoAmm, ());
    for (t, price) in [(&a, 100i128), (&b, 10)] {
        t.mint(&admin, &(1_000_000 * ONE / price));
        DemoAmmClient::new(&env, &amm).add_liquidity(
            &cash.address, &t.address, &(1_000_000 * ONE), &(1_000_000 * ONE / price), &0, &0, &admin, &DEADLINE,
        );
    }
    let composer = ComposerClient::new(&env, &env.register(Composer, (&admin, vec![&env, amm.clone()], 86_400u64)));
    let registry = RegistryClient::new(&env, &env.register(Registry, (&composer.address,)));
    registry.create_bag(&admin, &String::from_str(&env, "Two"), &vec![
        &env,
        Asset { token: a.address.clone(), weight_bps: 6_000 },
        Asset { token: b.address.clone(), weight_bps: 4_000 },
    ]);
    registry.create_bag(&admin, &String::from_str(&env, "Half cash"), &vec![
        &env,
        Asset { token: cash.address.clone(), weight_bps: 5_000 },
        Asset { token: a.address.clone(), weight_bps: 5_000 },
    ]);
    // Blend's constructor asks its admin to sign; everything after is held to normal rules.
    env.mock_all_auths_allowing_non_root_auth();
    let pool = BlendPoolClient::new(&env, &blend(&env, &admin, &cash));
    env.mock_all_auths();
    let pools = vec![&env, pool.address.clone()];
    let strategies = StrategiesClient::new(&env, &env.register(Strategies, (&registry.address, pools)));
    World { env, admin, user, cash, a, b, amm, composer, pool, strategies }
}

impl World<'_> {
    fn arms(&self, arms: &[(Target, u32)]) -> Vec<Arm> {
        let mut out = Vec::new(&self.env);
        for (target, weight_bps) in arms {
            out.push_back(Arm { target: target.clone(), weight_bps: *weight_bps });
        }
        out
    }
    fn lend(&self) -> Target {
        Target::Lend(self.pool.address.clone())
    }
    fn create(&self, arms: &[(Target, u32)]) -> u32 {
        self.strategies.create(&self.admin, &String::from_str(&self.env, "S"), &self.cash.address, &self.arms(arms))
    }
    fn route(&self, from: &Address, to: &Address, amount: i128) -> Route {
        let path = vec![&self.env, from.clone(), to.clone()];
        let quoted = if amount > 0 && from != to { self.composer.quote(&self.amm, &path, &amount) } else { 0 };
        Route { venue: self.amm.clone(), path, min_out: quoted * 99 / 100 }
    }
    /// Purchase routes for bag 0.
    fn buys(&self, amount: i128) -> Vec<Route> {
        let c = &self.cash.address;
        vec![&self.env, self.route(c, &self.a.address, amount * 6 / 10), self.route(c, &self.b.address, amount * 4 / 10)]
    }
    fn sells(&self, a: i128, b: i128) -> Vec<Route> {
        let c = &self.cash.address;
        vec![&self.env, self.route(&self.a.address, c, a), self.route(&self.b.address, c, b)]
    }
    fn none(&self) -> Vec<Route> {
        Vec::new(&self.env)
    }
    fn skip(&self) -> Exit {
        Exit { share_bps: 0, routes: self.none(), withdraw: 0 }
    }
    /// 60% bag 0, 40% lending, opened with 100.
    fn opened(&self) -> u32 {
        let id = self.create(&[(Target::Bag(0), 6_000), (self.lend(), 4_000)]);
        self.strategies.open(&self.user, &id, &(100 * ONE), &vec![&self.env, self.buys(60 * ONE), self.none()], &DEADLINE);
        id
    }
    fn lent_worth(&self, b_tokens: i128) -> i128 {
        b_tokens * self.pool.get_reserve(&self.cash.address).data.b_rate / 1_000_000_000_000
    }
}

fn err<T: std::fmt::Debug, E: std::fmt::Debug>(got: Result<Result<T, E>, Result<soroban_sdk::Error, InvokeError>>) -> soroban_sdk::Error {
    got.unwrap_err().unwrap()
}

#[test]
fn opens_every_arm_with_one_signature() {
    let w = world();
    let id = w.create(&[(Target::Bag(0), 6_000), (w.lend(), 4_000)]);
    let got = w.strategies.open(&w.user, &id, &(100 * ONE), &vec![&w.env, w.buys(60 * ONE), w.none()], &DEADLINE);

    // One authorization by the user, whose only transfers are the exact amounts.
    let auths = w.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, w.user);
    fn transfers(node: &AuthorizedInvocation, env: &Env, found: &mut std::vec::Vec<i128>) {
        if let AuthorizedFunction::Contract((_, name, args)) = &node.function {
            if *name == Symbol::new(env, "transfer") {
                found.push(args.get_unchecked(2).into_val(env));
            }
            assert_ne!(*name, Symbol::new(env, "approve"));
        }
        node.sub_invocations.iter().for_each(|n| transfers(n, env, found));
    }
    let mut found = std::vec::Vec::new();
    transfers(&auths[0].1, &w.env, &mut found);
    assert_eq!(found, [36 * ONE, 24 * ONE, 40 * ONE]);

    assert_eq!(w.cash.balance(&w.user), 900 * ONE);
    let bag = got.get_unchecked(0);
    assert_eq!((w.a.balance(&w.user), w.b.balance(&w.user)), (bag.get_unchecked(0), bag.get_unchecked(1)));
    // The lending position is the user's own, and is not collateral.
    let blend = w.pool.get_positions(&w.user);
    assert_eq!(blend.supply.get(0), got.get_unchecked(1).get(0));
    assert!(blend.collateral.is_empty() && blend.liabilities.is_empty());
    for t in [&w.cash, &w.a, &w.b] {
        assert_eq!(t.balance(&w.strategies.address), 0);
    }
    let p = w.strategies.position(&w.user, &id).unwrap();
    assert_eq!((p.deposited, p.withdrawn, p.holdings), (100 * ONE, 0, got));
}

#[test]
fn closes_everything_with_interest() {
    let w = world();
    let id = w.opened();
    let held = w.strategies.position(&w.user, &id).unwrap().holdings;
    let (a, b, lent) = (held.get_unchecked(0).get_unchecked(0), held.get_unchecked(0).get_unchecked(1), held.get_unchecked(1).get_unchecked(0));
    w.env.ledger().set_timestamp(NOW + YEAR);
    let worth = w.lent_worth(lent);
    assert!(worth > 40 * ONE + ONE / 2, "a year of lending should earn over 1%, got {worth}");

    let exits = vec![
        &w.env,
        Exit { share_bps: 10_000, routes: w.sells(a, b), withdraw: 0 },
        Exit { share_bps: 10_000, routes: w.none(), withdraw: worth },
    ];
    let out = w.strategies.close(&w.user, &id, &exits, &(NOW + YEAR + 300));
    assert_eq!(w.cash.balance(&w.user), 900 * ONE + out);
    assert!(out > 100 * ONE); // interest beats two rounds of swap fees
    assert_eq!((w.a.balance(&w.user), w.b.balance(&w.user)), (0, 0));
    assert!(w.pool.get_positions(&w.user).supply.get(0).unwrap_or(0) <= 1);
    let p = w.strategies.position(&w.user, &id).unwrap();
    assert_eq!((p.deposited, p.withdrawn), (100 * ONE, out));
    assert!(p.holdings.iter().flatten().all(|left| left == 0));
}

#[test]
fn closes_part_of_one_arm() {
    let w = world();
    let id = w.opened();
    let before = w.strategies.position(&w.user, &id).unwrap().holdings;
    let half = w.lent_worth(before.get_unchecked(1).get_unchecked(0) / 2);
    let out = w.strategies.close(
        &w.user, &id,
        &vec![&w.env, w.skip(), Exit { share_bps: 5_000, routes: w.none(), withdraw: half }],
        &DEADLINE,
    );
    assert_eq!(out, half);
    let after = w.strategies.position(&w.user, &id).unwrap().holdings;
    assert_eq!(after.get(0), before.get(0));
    let lent = before.get_unchecked(1).get_unchecked(0);
    assert_eq!(after.get_unchecked(1).get_unchecked(0), lent - lent / 2);
}

#[test]
fn opening_twice_adds_up() {
    let w = world();
    let id = w.opened();
    let once = w.strategies.position(&w.user, &id).unwrap();
    let more = w.strategies.open(&w.user, &id, &(50 * ONE), &vec![&w.env, w.buys(30 * ONE), w.none()], &DEADLINE);
    let twice = w.strategies.position(&w.user, &id).unwrap();
    assert_eq!(twice.deposited, 150 * ONE);
    for ((x, y), z) in once.holdings.iter().flatten().zip(more.iter().flatten()).zip(twice.holdings.iter().flatten()) {
        assert_eq!(x + y, z);
    }
}

#[test]
fn a_bag_holding_the_base_token_works_both_ways() {
    let w = world();
    let id = w.create(&[(Target::Bag(1), 10_000)]);
    let c = &w.cash.address;
    let routes = vec![&w.env, w.route(c, c, 0), w.route(c, &w.a.address, 50 * ONE)];
    let got = w.strategies.open(&w.user, &id, &(100 * ONE), &vec![&w.env, routes], &DEADLINE).get_unchecked(0);
    assert_eq!(got.get_unchecked(0), 50 * ONE);
    let sell = vec![&w.env, w.route(c, c, 0), w.route(&w.a.address, c, got.get_unchecked(1))];
    let out = w.strategies.close(&w.user, &id, &vec![&w.env, Exit { share_bps: 10_000, routes: sell, withdraw: 0 }], &DEADLINE);
    assert_eq!(w.cash.balance(&w.user), 900 * ONE + out);
}

#[test]
fn an_asset_moved_away_does_not_block_the_exit() {
    let w = world();
    let id = w.opened();
    w.a.transfer(&w.user, &w.admin, &w.a.balance(&w.user));
    let b = w.b.balance(&w.user);
    let exits = vec![&w.env, Exit { share_bps: 10_000, routes: w.sells(0, b), withdraw: 0 }, w.skip()];
    assert!(w.strategies.close(&w.user, &id, &exits, &DEADLINE) > 0);
    assert_eq!(w.b.balance(&w.user), 0);
}

#[test]
fn one_failing_arm_reverts_all() {
    let w = world();
    let id = w.create(&[(w.lend(), 4_000), (Target::Bag(0), 6_000)]);
    let mut routes = w.buys(60 * ONE);
    let mut last = routes.get_unchecked(1);
    last.min_out *= 2;
    routes.set(1, last);
    assert!(w.strategies.try_open(&w.user, &id, &(100 * ONE), &vec![&w.env, w.none(), routes], &DEADLINE).is_err());
    assert_eq!(w.cash.balance(&w.user), 1_000 * ONE);
    assert!(w.pool.get_positions(&w.user).supply.is_empty());
    assert!(w.strategies.position(&w.user, &id).is_none());
}

#[test]
fn refuses_bad_exits() {
    let w = world();
    let id = w.opened();
    let lent = w.strategies.position(&w.user, &id).unwrap().holdings.get_unchecked(1).get_unchecked(0);
    let close = |user: &Address, exits: Vec<Exit>, deadline: u64| err(w.strategies.try_close(user, &id, &exits, &deadline));
    let exit = |share_bps: u32, withdraw: i128| vec![&w.env, w.skip(), Exit { share_bps, routes: w.none(), withdraw }];
    // Half the position must not release more than half the money.
    assert_eq!(close(&w.user, exit(5_000, w.lent_worth(lent / 2) + 1), DEADLINE), Error::WithdrawTooLarge.into());
    assert_eq!(close(&w.user, exit(5_000, 0), DEADLINE), Error::BadAmount.into());
    assert_eq!(close(&w.user, exit(10_001, ONE), DEADLINE), Error::BadShare.into());
    assert_eq!(close(&w.user, exit(0, ONE), DEADLINE), Error::BadShare.into());
    assert_eq!(close(&w.user, vec![&w.env, w.skip()], DEADLINE), Error::InputMismatch.into());
    assert_eq!(close(&w.user, exit(5_000, ONE), NOW - 1), Error::Expired.into());
    assert_eq!(close(&w.admin, exit(5_000, ONE), DEADLINE), Error::NoPosition.into());
    // Routes that end in another token cannot redirect the proceeds.
    let swapped = vec![&w.env, w.route(&w.a.address, &w.cash.address, ONE / 100), w.route(&w.b.address, &w.b.address, 0)];
    let redirected = vec![&w.env, Exit { share_bps: 5_000, routes: swapped, withdraw: 0 }, w.skip()];
    assert_eq!(close(&w.user, redirected, DEADLINE), Error::InputMismatch.into());
}

#[test]
fn refuses_bad_strategies() {
    let w = world();
    let make = |arms: &[(Target, u32)]| {
        w.strategies.try_create(&w.admin, &String::from_str(&w.env, "S"), &w.cash.address, &w.arms(arms))
    };
    assert_eq!(err(make(&[])), Error::BadArmCount.into());
    assert_eq!(err(make(&[(Target::Bag(0), 9_999)])), Error::BadWeights.into());
    assert_eq!(err(make(&[(Target::Bag(0), 5_000), (Target::Bag(0), 5_000)])), Error::DuplicateArm.into());
    assert_eq!(err(make(&[(Target::Lend(w.amm.clone()), 10_000)])), Error::PoolNotAllowed.into());
    assert!(make(&[(Target::Bag(99), 10_000)]).is_err());
    // The pool has no market for token A.
    let base_a = w.strategies.try_create(&w.admin, &String::from_str(&w.env, "S"), &w.a.address, &w.arms(&[(w.lend(), 10_000)]));
    assert!(base_a.is_err());
}

#[test]
fn needs_the_users_own_signature() {
    let w = world();
    let id = w.opened();
    w.env.set_auths(&[]);
    assert!(w.strategies.try_open(&w.user, &id, &ONE, &vec![&w.env, w.none(), w.none()], &DEADLINE).is_err());
    let exits = vec![&w.env, w.skip(), Exit { share_bps: 10_000, routes: w.none(), withdraw: ONE }];
    assert!(w.strategies.try_close(&w.user, &id, &exits, &DEADLINE).is_err());
}
