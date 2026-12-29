//! Automatic buying and rebalancing through BAG's own registry and composer, with
//! real token allowances. Authorizations are not mocked while a plan runs.
use bag_autopilot::{Autopilot, AutopilotClient, DcaTerms, Error, RebalanceTerms, Route, Terms, Trade, HOUR};
use bag_composer::Composer;
use bag_demo_amm::{DemoAmm, DemoAmmClient};
use bag_demo_oracle::DemoOracle;
use bag_demo_token::{DemoToken, DemoTokenClient};
use bag_registry::{Asset, Registry, RegistryClient};
use soroban_sdk::{
    testutils::{Address as _, Ledger, MockAuth, MockAuthInvoke},
    vec, Address, Env, IntoVal, InvokeError, String, Vec,
};

const ONE: i128 = 10_000_000;
const NOW: u64 = 1_800_000_000;
const DAY: u64 = 86_400;

struct World<'a> {
    env: Env,
    admin: Address,
    user: Address,
    keeper: Address,
    cash: DemoTokenClient<'a>,
    a: DemoTokenClient<'a>,
    b: DemoTokenClient<'a>,
    amm: DemoAmmClient<'a>,
    oracle: Address,
    pilot: AutopilotClient<'a>,
}

/// Bag 0 is 60% A at $100 and 40% B at $10. Bag 1 is half A, half cash.
fn world<'a>() -> World<'a> {
    let env = Env::default();
    env.mock_all_auths();
    env.cost_estimate().budget().reset_unlimited();
    env.ledger().with_mut(|l| {
        l.timestamp = NOW;
        l.sequence_number = 1_000;
        l.max_entry_ttl = 3_110_400;
    });
    let admin = Address::generate(&env);
    let user = Address::generate(&env);
    let keeper = Address::generate(&env);
    let token = |symbol: &str| {
        let s = String::from_str(&env, symbol);
        DemoTokenClient::new(&env, &env.register(DemoToken, (&admin, &s, &s, 0i128)))
    };
    let (cash, a, b) = (token("CASH"), token("A"), token("B"));
    cash.mint(&admin, &(10_000_000 * ONE));
    cash.mint(&user, &(1_000 * ONE));
    let amm = DemoAmmClient::new(&env, &env.register(DemoAmm, ()));
    for (t, price) in [(&a, 100i128), (&b, 10)] {
        t.mint(&admin, &(2_000_000 * ONE / price));
        amm.add_liquidity(
            &cash.address, &t.address, &(1_000_000 * ONE), &(1_000_000 * ONE / price), &0, &0, &admin, &(NOW + 300),
        );
    }
    let composer = env.register(Composer, (&admin, vec![&env, amm.address.clone()], DAY));
    let registry = RegistryClient::new(&env, &env.register(Registry, (&composer,)));
    let bag = |x: &DemoTokenClient, wx: u32, y: &DemoTokenClient, wy: u32| {
        registry.create_bag(&admin, &String::from_str(&env, "Bag"), &vec![
            &env,
            Asset { token: x.address.clone(), weight_bps: wx },
            Asset { token: y.address.clone(), weight_bps: wy },
        ]);
    };
    bag(&a, 6_000, &b, 4_000);
    bag(&a, 5_000, &cash, 5_000);
    let oracle = env.register(DemoOracle, (&amm.address, &cash.address));
    let pilot = AutopilotClient::new(&env, &env.register(Autopilot, (&registry.address,)));
    World { env, admin, user, keeper, cash, a, b, amm, oracle, pilot }
}

impl World<'_> {
    fn create_dca(&self, owner: &Address, terms: &DcaTerms) -> u64 {
        self.pilot.create_dca(owner, terms, &self.pilot.allowance_end(&terms.expires_at))
    }
    fn create_rebalance(&self, owner: &Address, terms: &RebalanceTerms) -> u64 {
        self.pilot.create_rebalance(owner, terms, &self.pilot.allowance_end(&terms.expires_at))
    }
    fn pass(&self, seconds: u64) {
        self.env.ledger().with_mut(|l| {
            l.timestamp += seconds;
            l.sequence_number += (seconds / 5) as u32;
        });
    }
    fn route(&self, from: &Address, to: &Address, min_out: i128) -> Route {
        Route { venue: self.amm.address.clone(), path: vec![&self.env, from.clone(), to.clone()], min_out }
    }
    fn quote(&self, from: &Address, to: &Address, amount: i128) -> i128 {
        self.amm.router_get_amounts_out(&amount, &vec![&self.env, from.clone(), to.clone()]).last_unchecked()
    }
    /// $10 a day for ten days.
    fn terms(&self, bag_id: u32, drop_bps: u32) -> DcaTerms {
        let second = if bag_id == 0 { self.quote(&self.cash.address, &self.b.address, 4 * ONE) } else { 5 * ONE };
        let first = self.quote(&self.cash.address, &self.a.address, if bag_id == 0 { 6 * ONE } else { 5 * ONE });
        DcaTerms {
            bag_id,
            token_in: self.cash.address.clone(),
            amount: 10 * ONE,
            runs: 10,
            period: DAY,
            expires_at: NOW + 10 * DAY,
            keeper: self.keeper.clone(),
            reference: vec![&self.env, first, second],
            max_above_bps: 1_000,
            drop_bps,
        }
    }
    fn routes(&self) -> Vec<Route> {
        let to = |t: &DemoTokenClient| self.route(&self.cash.address, &t.address, 1);
        vec![&self.env, to(&self.a), to(&self.b)]
    }
    fn pools(&self, n: u32) -> Vec<Address> {
        let mut pools = Vec::new(&self.env);
        for _ in 0..n {
            pools.push_back(self.amm.address.clone());
        }
        pools
    }
    /// A purchase in which only the keeper signs, and only for starting the run.
    fn buy(&self, id: u64) -> Result<Vec<i128>, Error> {
        self.buy_as(id, &self.keeper, self.routes(), self.pools(2))
    }
    fn buy_as(&self, id: u64, who: &Address, routes: Vec<Route>, pools: Vec<Address>) -> Result<Vec<i128>, Error> {
        let deadline = self.env.ledger().timestamp() + 300;
        let args = (id, who.clone(), routes.clone(), pools.clone(), deadline).into_val(&self.env);
        let invoke = MockAuthInvoke { contract: &self.pilot.address, fn_name: "buy", args, sub_invokes: &[] };
        let result = self
            .pilot
            .mock_auths(&[MockAuth { address: who, invoke: &invoke }])
            .try_buy(&id, who, &routes, &pools, &deadline);
        self.env.mock_all_auths();
        unwrap(result)
    }
    /// The market moves: someone sells `token` for cash, or cash for `token`.
    fn swap(&self, from: &DemoTokenClient, to: &DemoTokenClient, amount: i128) {
        let deadline = self.env.ledger().timestamp() + 300;
        self.amm.swap_exact_tokens_for_tokens(
            &amount, &1, &vec![&self.env, from.address.clone(), to.address.clone()], &self.admin, &deadline,
        );
    }
    fn empty(&self) {
        for t in [&self.cash, &self.a, &self.b] {
            assert_eq!(t.balance(&self.pilot.address), 0, "the contract kept something");
        }
    }
    fn holds(&self, a: i128, b: i128) {
        self.a.mint(&self.user, &a);
        self.b.mint(&self.user, &b);
    }
    fn balance_terms(&self) -> RebalanceTerms {
        RebalanceTerms {
            bag_id: 0,
            hub: self.cash.address.clone(),
            oracle: self.oracle.clone(),
            keeper: self.keeper.clone(),
            reserves: vec![&self.env, 0, 0],
            budgets: vec![&self.env, 2 * ONE, 20 * ONE],
            max_per_run: 100 * ONE,
            max_runs: 5,
            cooldown: DAY,
            expires_at: NOW + 30 * DAY,
            min_drift_bps: 500,
            max_cost_bps: 200,
            max_age: HOUR,
        }
    }
    fn sell_a_for_b(&self, id: u64, amount: i128) -> Result<Vec<i128>, Error> {
        let sells = vec![&self.env, Trade { asset: 0, amount, route: self.route(&self.a.address, &self.cash.address, 1) }];
        let buys = vec![&self.env, Trade { asset: 1, amount: 10_000, route: self.route(&self.cash.address, &self.b.address, 1) }];
        self.rebalance(id, &self.keeper, sells, buys)
    }
    fn rebalance(&self, id: u64, who: &Address, sells: Vec<Trade>, buys: Vec<Trade>) -> Result<Vec<i128>, Error> {
        let deadline = self.env.ledger().timestamp() + 300;
        let pools = self.pools(4);
        let args = (id, who.clone(), sells.clone(), buys.clone(), pools.clone(), deadline).into_val(&self.env);
        let invoke = MockAuthInvoke { contract: &self.pilot.address, fn_name: "rebalance", args, sub_invokes: &[] };
        let result = self
            .pilot
            .mock_auths(&[MockAuth { address: who, invoke: &invoke }])
            .try_rebalance(&id, who, &sells, &buys, &pools, &deadline);
        self.env.mock_all_auths();
        unwrap(result)
    }
}

/// `Err(Error)` for a refusal. A code from a token, pool or the composer would
/// read as one of ours, so tests of those only ask whether the run failed.
fn unwrap<T>(
    result: Result<Result<T, soroban_sdk::ConversionError>, Result<soroban_sdk::Error, InvokeError>>,
) -> Result<T, Error> {
    match result {
        Ok(value) => Ok(value.unwrap()),
        Err(Ok(e)) => Err((1..=15)
            .filter_map(|n| (e == soroban_sdk::Error::from_contract_error(n)).then(|| of(n)))
            .next()
            .unwrap_or_else(|| panic!("unexpected {e:?}"))),
        Err(Err(e)) => panic!("unexpected {e:?}"),
    }
}

fn of(n: u32) -> Error {
    use Error::*;
    [
        PlanNotFound, BadTerms, BadDuration, TooManyPlans, NotAllowed, Cancelled, Expired, Finished, TooEarly, BadTrade,
        PriceNotReached, PriceUnavailable, OnTarget, NotWorthIt, OverLimit,
    ][n as usize - 1]
}

fn code(e: Error) -> soroban_sdk::Error {
    soroban_sdk::Error::from_contract_error(e as u32)
}

#[test]
fn buys_once_a_day_and_never_more_than_was_signed() {
    let w = world();
    let id = w.create_dca(&w.user, &w.terms(0, 0));
    assert_eq!(w.cash.allowance(&w.user, &w.pilot.address), 100 * ONE);
    assert_eq!(w.cash.balance(&w.user), 1_000 * ONE); // the money stays in the wallet

    let received = w.buy(id).unwrap();
    assert_eq!(w.cash.balance(&w.user), 990 * ONE);
    assert_eq!((w.a.balance(&w.user), w.b.balance(&w.user)), (received.get(0).unwrap(), received.get(1).unwrap()));
    w.empty();
    assert_eq!(w.buy(id), Err(Error::TooEarly));
    w.pass(DAY - 1);
    assert_eq!(w.buy(id), Err(Error::TooEarly));
    w.pass(1);
    w.buy(id).unwrap();

    // Three days without a run are not made up for.
    w.pass(3 * DAY);
    w.buy(id).unwrap();
    assert_eq!(w.buy(id), Err(Error::TooEarly));
    let plan = w.pilot.get_plan(&id);
    assert_eq!((plan.runs, plan.used), (3, vec![&w.env, 30 * ONE]));
    w.pass(6 * DAY);
    assert_eq!(w.buy(id), Err(Error::Expired));
    assert_eq!(w.cash.balance(&w.user), 970 * ONE);
}

#[test]
fn stops_after_the_last_run() {
    let w = world();
    let mut terms = w.terms(0, 0);
    terms.runs = 1;
    let id = w.create_dca(&w.user, &terms);
    w.buy(id).unwrap();
    w.pass(DAY);
    assert_eq!(w.buy(id), Err(Error::Finished));
    assert_eq!(w.cash.allowance(&w.user, &w.pilot.address), 0);
}

#[test]
fn only_the_keeper_or_the_owner_starts_a_run() {
    let w = world();
    let id = w.create_dca(&w.user, &w.terms(0, 0));
    assert_eq!(w.buy_as(id, &w.admin, w.routes(), w.pools(2)), Err(Error::NotAllowed));
    // Naming the keeper without its signature does not help.
    w.env.set_auths(&[]);
    assert!(w.pilot.try_buy(&id, &w.keeper, &w.routes(), &w.pools(2), &(NOW + 300)).is_err());
    w.env.mock_all_auths();
    w.buy_as(id, &w.user, w.routes(), w.pools(2)).unwrap();
}

#[test]
fn the_keeper_cannot_buy_above_the_limit_or_something_else() {
    let w = world();
    let id = w.create_dca(&w.user, &w.terms(0, 0));
    // The path ends in another token, or starts from one.
    let mut routes = w.routes();
    routes.set(0, w.route(&w.cash.address, &w.b.address, 1));
    assert_eq!(w.buy_as(id, &w.keeper, routes, w.pools(2)), Err(Error::BadTrade));
    assert_eq!(w.buy_as(id, &w.keeper, w.routes(), w.pools(1)), Err(Error::BadTrade));
    // A wrong pool allows a transfer nobody asks for.
    let wrong = vec![&w.env, w.admin.clone(), w.amm.address.clone()];
    let deadline = NOW + 300;
    assert!(w.pilot.try_buy(&id, &w.keeper, &w.routes(), &wrong, &deadline).is_err());

    // A becomes 21% dearer: more than the signed 10%, whatever minimum the keeper names.
    w.swap(&w.cash, &w.a, 100_000 * ONE);
    assert!(w.pilot.try_buy(&id, &w.keeper, &w.routes(), &w.pools(2), &deadline).is_err());
    assert_eq!(w.cash.balance(&w.user), 1_000 * ONE);
    assert_eq!(w.pilot.get_plan(&id).runs, 0);
}

#[test]
fn a_price_plan_waits_until_the_bag_is_cheap_enough() {
    let w = world();
    let id = w.create_dca(&w.user, &w.terms(0, 500));
    assert_eq!(w.buy(id), Err(Error::PriceNotReached));
    // A falls about 6%, so the bag, 60% of which is A, is not yet 5% cheaper.
    w.swap(&w.a, &w.cash, 300 * ONE);
    assert_eq!(w.buy(id), Err(Error::PriceNotReached));
    w.swap(&w.a, &w.cash, 300 * ONE);
    let received = w.buy(id).unwrap();
    assert!(received.get(0).unwrap() > w.pilot.get_plan(&id).used.get(0).unwrap() * 6 / 1_000);
    assert_eq!(w.buy(id), Err(Error::TooEarly)); // still at most one per period
    w.empty();
}

#[test]
fn the_part_kept_in_the_payment_token_never_leaves_the_wallet() {
    let w = world();
    let id = w.create_dca(&w.user, &w.terms(1, 0));
    assert_eq!(w.cash.allowance(&w.user, &w.pilot.address), 50 * ONE);
    let received = w.buy_as(id, &w.keeper, w.routes(), w.pools(1)).unwrap();
    assert_eq!(received.get(1).unwrap(), 5 * ONE);
    assert_eq!(w.cash.balance(&w.user), 995 * ONE);
}

#[test]
fn cancelling_ends_a_plan_and_leaves_the_others_their_allowance() {
    let w = world();
    let first = w.create_dca(&w.user, &w.terms(0, 0));
    let second = w.create_dca(&w.user, &w.terms(0, 0));
    assert_eq!(w.cash.allowance(&w.user, &w.pilot.address), 200 * ONE);
    w.buy(first).unwrap();
    w.pilot.cancel(&first);
    assert_eq!(w.cash.allowance(&w.user, &w.pilot.address), 100 * ONE);
    assert_eq!(w.buy(first), Err(Error::Cancelled));
    assert_eq!(w.pilot.try_cancel(&first), Err(Ok(code(Error::Cancelled))));
    assert_eq!(w.pilot.plans_of(&w.user).iter().map(|p| p.id).collect::<std::vec::Vec<_>>(), [second]);
    w.buy(second).unwrap();
    w.pilot.cancel(&second);
    assert_eq!(w.cash.allowance(&w.user, &w.pilot.address), 0);

    let third = w.create_dca(&w.user, &w.terms(0, 0));
    w.env.set_auths(&[]);
    assert!(w.pilot.try_cancel(&third).is_err()); // only the owner
}

#[test]
fn the_allowance_outlives_the_plan() {
    let w = world();
    let mut terms = w.terms(0, 0);
    (terms.runs, terms.period, terms.expires_at) = (170, DAY, NOW + 170 * DAY);
    terms.amount = ONE;
    for i in 0..2 {
        terms.reference.set(i, terms.reference.get(i).unwrap() / 10);
    }
    let id = w.create_dca(&w.user, &terms);
    w.pass(170 * DAY - 1);
    w.buy(id).unwrap_or_else(|e| panic!("{e:?}"));
}

#[test]
fn refuses_terms_that_make_no_sense() {
    let w = world();
    let bad = |change: fn(&mut DcaTerms)| {
        let mut t = w.terms(0, 0);
        change(&mut t);
        w.pilot.try_create_dca(&w.user, &t, &(w.env.ledger().sequence() + 200_000)).unwrap_err().unwrap()
    };
    for change in [
        (|t| t.amount = 0) as fn(&mut DcaTerms),
        |t| t.amount = i128::MAX,
        |t| t.runs = 0,
        |t| t.period = HOUR - 1,
        |t| t.drop_bps = 10_000,
        |t| t.max_above_bps = 10_001,
        |t| t.reference.set(0, 0),
        |t| { t.reference.pop_back(); },
    ] {
        assert_eq!(bad(change), code(Error::BadTerms));
    }
    assert_eq!(bad(|t| t.expires_at = NOW), code(Error::BadDuration));
    assert_eq!(bad(|t| t.expires_at = NOW + 171 * DAY), code(Error::BadDuration));
    for _ in 0..16 {
        w.create_dca(&w.user, &w.terms(0, 0));
    }
    assert_eq!(bad(|_| ()), code(Error::TooManyPlans));
    w.pass(10 * DAY); // all of them expired
    let mut t = w.terms(0, 0);
    t.expires_at += 20 * DAY;
    w.create_dca(&w.user, &t);
    assert_eq!(w.pilot.plans_of(&w.user).len(), 1);
}

#[test]
fn rebalances_when_it_is_worth_it() {
    let w = world();
    w.holds(8 * ONE / 10, 2 * ONE); // $80 and $20 where 60/40 is wanted
    let id = w.create_rebalance(&w.user, &w.balance_terms());
    let before = w.pilot.check(&id);
    assert!((1_990..=2_010).contains(&before.drift_bps));
    let changes = w.sell_a_for_b(id, 2 * ONE / 10).unwrap();
    assert_eq!(changes.get(0).unwrap(), -2 * ONE / 10);
    assert!(w.pilot.check(&id).drift_bps < 20);
    assert_eq!(w.cash.balance(&w.user), 1_000 * ONE);
    w.empty();
    assert_eq!(w.a.allowance(&w.user, &w.pilot.address), 18 * ONE / 10);
    assert_eq!(w.sell_a_for_b(id, 1), Err(Error::TooEarly));
    w.pass(DAY);
    assert_eq!(w.sell_a_for_b(id, 1), Err(Error::OnTarget));
    w.pilot.cancel(&id);
    assert_eq!((w.a.allowance(&w.user, &w.pilot.address), w.b.allowance(&w.user, &w.pilot.address)), (0, 0));
    assert_eq!(w.sell_a_for_b(id, 1), Err(Error::Cancelled));
}

#[test]
fn a_rebalance_stays_within_its_limits() {
    let w = world();
    w.holds(8 * ONE / 10, 2 * ONE);
    let mut terms = w.balance_terms();
    terms.max_cost_bps = 50; // two swaps at 0.3% each cost more
    let id = w.create_rebalance(&w.user, &terms);
    assert_eq!(w.sell_a_for_b(id, 2 * ONE / 10), Err(Error::NotWorthIt));

    terms.max_cost_bps = 200;
    terms.max_per_run = 10 * ONE;
    let id = w.create_rebalance(&w.user, &terms);
    assert_eq!(w.sell_a_for_b(id, 2 * ONE / 10), Err(Error::OverLimit));
    w.sell_a_for_b(id, 9 * ONE / 100).unwrap();

    terms.max_per_run = 100 * ONE;
    terms.budgets.set(0, ONE / 10);
    let id = w.create_rebalance(&w.user, &terms);
    assert_eq!(w.sell_a_for_b(id, 2 * ONE / 10), Err(Error::OverLimit));

    // The wrong way round, twice the same asset, an asset the bag does not have, half of the proceeds missing.
    let sell = |asset, amount| Trade { asset, amount, route: w.route(&w.a.address, &w.cash.address, 1) };
    let buy = |asset, amount| Trade { asset, amount, route: w.route(&w.cash.address, &w.b.address, 1) };
    let part = ONE / 100;
    for (sells, buys) in [
        (vec![&w.env, sell(1, part)], vec![&w.env, buy(0, 10_000)]),
        (vec![&w.env, sell(0, part), sell(0, part)], vec![&w.env, buy(1, 10_000)]),
        (vec![&w.env, sell(2, part)], vec![&w.env, buy(1, 10_000)]),
        (vec![&w.env, sell(0, part)], vec![&w.env, buy(1, 5_000)]),
        (vec![&w.env, sell(0, part)], vec![&w.env]),
        (vec![&w.env], vec![&w.env, buy(1, 10_000)]),
        (vec![&w.env, sell(0, -part)], vec![&w.env, buy(1, 10_000)]),
    ] {
        assert_eq!(w.rebalance(id, &w.keeper, sells, buys), Err(Error::BadTrade));
    }
    assert_eq!(w.rebalance(id, &w.admin, vec![&w.env], vec![&w.env]), Err(Error::NotAllowed));
}

#[test]
fn a_rebalance_never_touches_what_is_not_part_of_the_position() {
    let w = world();
    w.holds(58 * ONE / 10, 2 * ONE);
    let mut terms = w.balance_terms();
    terms.reserves.set(0, 5 * ONE);
    let id = w.create_rebalance(&w.user, &terms);
    assert_eq!(w.pilot.check(&id).held.get(0).unwrap(), 8 * ONE / 10);
    assert_eq!(w.sell_a_for_b(id, 9 * ONE / 10), Err(Error::OverLimit));
    w.sell_a_for_b(id, 2 * ONE / 10).unwrap();
    assert_eq!(w.a.balance(&w.user), 56 * ONE / 10);
}

#[test]
fn the_hub_may_be_part_of_the_bag() {
    let w = world();
    w.holds(ONE / 10, 0); // $10 of A next to $30 of the wallet's $1,000 in cash
    let mut terms = w.balance_terms();
    terms.bag_id = 1;
    terms.reserves.set(1, 970 * ONE);
    let id = w.create_rebalance(&w.user, &terms);
    let none = || w.route(&w.cash.address, &w.cash.address, 1);
    let sells = vec![&w.env, Trade { asset: 1, amount: 10 * ONE, route: none() }];
    let buys = vec![&w.env, Trade { asset: 0, amount: 10_000, route: w.route(&w.cash.address, &w.a.address, 1) }];
    w.rebalance(id, &w.keeper, sells, buys).unwrap();
    assert_eq!(w.cash.balance(&w.user), 990 * ONE);

    // And back: A doubles in price, so cash is bought by simply keeping the proceeds.
    w.swap(&w.cash, &w.a, 420_000 * ONE);
    w.pass(DAY);
    let sells = vec![&w.env, Trade { asset: 0, amount: ONE / 40, route: w.route(&w.a.address, &w.cash.address, 1) }];
    let buys = vec![&w.env, Trade { asset: 1, amount: 10_000, route: none() }];
    let changes = w.rebalance(id, &w.user, sells, buys).unwrap();
    assert!(changes.get(1).unwrap() > 4 * ONE);
    w.empty();
}

#[test]
fn a_plan_is_only_used_for_what_it_is() {
    let w = world();
    w.holds(8 * ONE / 10, 2 * ONE);
    let dca = w.create_dca(&w.user, &w.terms(0, 0));
    let balance = w.create_rebalance(&w.user, &w.balance_terms());
    assert_eq!(w.sell_a_for_b(dca, ONE / 10), Err(Error::BadTrade));
    assert_eq!(w.buy(balance), Err(Error::BadTrade));
    assert_eq!(w.buy(99), Err(Error::PlanNotFound));
    assert!(matches!(w.pilot.get_plan(&balance).terms, Terms::Rebalance(_)));
}

#[test]
fn a_rebalance_needs_every_price() {
    let w = world();
    let mut terms = w.balance_terms();
    terms.oracle = w.env.register(DemoOracle, (&w.amm.address, &w.admin)); // knows no pool against this
    assert!(w.pilot.try_create_rebalance(&w.user, &terms, &w.pilot.allowance_end(&terms.expires_at)).is_err());
}

/// The owner signs what the simulation showed; the network runs it some ledgers later.
#[test]
fn a_plan_may_be_signed_slowly() {
    let w = world();
    let me = w.pilot.address.clone();
    // The longest plan ends at the network's own limit for an allowance.
    for days in [10, 170] {
        let mut dca = w.terms(0, 0);
        dca.expires_at = w.env.ledger().timestamp() + days * DAY;
        let until = w.pilot.allowance_end(&dca.expires_at);
        let approval = |token: &DemoTokenClient, amount: i128, until: u32| {
            (w.user.clone(), me.clone(), token.allowance(&w.user, &me) + amount, until).into_val(&w.env)
        };
        let approve = [MockAuthInvoke {
            contract: &w.cash.address, fn_name: "approve", args: approval(&w.cash, 100 * ONE, until), sub_invokes: &[],
        }];
        let invoke = MockAuthInvoke {
            contract: &me, fn_name: "create_dca", args: (&w.user, dca.clone(), until).into_val(&w.env), sub_invokes: &approve,
        };
        w.pass(120);
        w.pilot.mock_auths(&[MockAuth { address: &w.user, invoke: &invoke }]).create_dca(&w.user, &dca, &until);

        let mut balance = w.balance_terms();
        balance.expires_at = w.env.ledger().timestamp() + days * DAY;
        let until = w.pilot.allowance_end(&balance.expires_at);
        let approve = [(&w.a, 0), (&w.b, 1)].map(|(token, i)| MockAuthInvoke {
            contract: &token.address,
            fn_name: "approve",
            args: approval(token, balance.budgets.get(i).unwrap(), until),
            sub_invokes: &[],
        });
        let invoke = MockAuthInvoke {
            contract: &me,
            fn_name: "create_rebalance",
            args: (&w.user, balance.clone(), until).into_val(&w.env),
            sub_invokes: &approve,
        };
        w.pass(120);
        w.pilot.mock_auths(&[MockAuth { address: &w.user, invoke: &invoke }]).create_rebalance(&w.user, &balance, &until);
        w.env.mock_all_auths();
    }
}

#[test]
fn an_allowance_that_ends_before_the_plan_is_refused() {
    let w = world();
    let terms = w.terms(0, 0);
    let short = w.env.ledger().sequence() + (10 * DAY / 5) as u32 - 1;
    assert_eq!(w.pilot.try_create_dca(&w.user, &terms, &short), Err(Ok(code(Error::BadDuration))));
    w.pilot.create_dca(&w.user, &terms, &(short + 1));
}
