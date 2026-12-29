//! Runs orders through Soroswap's real, compiled contracts. Only the test
//! tokens' minting is mocked; `execute` and `refund` run with real authorization.
use bag_arrival::{Arrival, ArrivalClient, Error, Order, Route};
use bag_composer::{Composer, ComposerClient};
use bag_demo_token::{DemoToken, DemoTokenClient};
use bag_registry::{Asset, Registry, RegistryClient};
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    vec, Address, BytesN, Env, IntoVal, String, Symbol, Val, Vec,
};

const ONE: i128 = 10_000_000;
const NOW: u64 = 1_800_000_000;
const DEADLINE: u64 = NOW + 3_600;
/// Arrival deploys the vault itself, so these tests need its compiled code.
fn vault_wasm() -> std::vec::Vec<u8> {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../target/wasm32v1-none/release/bag_arrival_vault.wasm");
    std::fs::read(path).expect("run `stellar contract build` before these tests")
}
macro_rules! soroswap {
    ($file:literal) => {
        include_bytes!(concat!("../../registry/tests/soroswap/", $file)).as_slice()
    };
}

struct Setup {
    env: Env,
    arrival: ArrivalClient<'static>,
    usd: DemoTokenClient<'static>,
    stocks: std::vec::Vec<DemoTokenClient<'static>>,
    router: Address,
    order: Order,
    pools: Vec<Address>,
}

fn call(env: &Env, contract: &Address, function: &str, args: Vec<Val>) -> Val {
    env.invoke_contract(contract, &Symbol::new(env, function), args)
}

/// A bag with `count` stocks, plus the payment token itself when `keep_usd`.
fn setup(count: usize, keep_usd: bool) -> Setup {
    let env = Env::default();
    env.mock_all_auths();
    env.cost_estimate().budget().reset_unlimited();
    env.ledger().set_timestamp(NOW);
    let admin = Address::generate(&env);

    let pair_hash: BytesN<32> = env.deployer().upload_contract_wasm(soroswap!("pair.wasm"));
    let factory = env.register(soroswap!("factory.wasm"), ());
    call(&env, &factory, "initialize", vec![&env, admin.into_val(&env), pair_hash.into_val(&env)]);
    let router = env.register(soroswap!("router.wasm"), ());
    call(&env, &router, "initialize", vec![&env, factory.into_val(&env)]);

    let token = || {
        let s = String::from_str(&env, "T");
        DemoTokenClient::new(&env, &env.register(DemoToken, (&admin, &s, &s, 0i128)))
    };
    let usd = token();
    let stocks: std::vec::Vec<_> = (0..count).map(|_| token()).collect();
    usd.mint(&admin, &(8_000_000 * ONE));
    let mut assets = Vec::new(&env);
    let mut pools = Vec::new(&env);
    let slots = (count + keep_usd as usize) as u32;
    if keep_usd {
        assets.push_back(Asset { token: usd.address.clone(), weight_bps: 10_000 / slots });
    }
    for t in &stocks {
        t.mint(&admin, &(10_000 * ONE));
        call(&env, &router, "add_liquidity", vec![
            &env,
            usd.address.into_val(&env),
            t.address.into_val(&env),
            (1_000_000 * ONE).into_val(&env),
            (10_000 * ONE).into_val(&env),
            0i128.into_val(&env),
            0i128.into_val(&env),
            admin.into_val(&env),
            DEADLINE.into_val(&env),
        ]);
        let pair = call(&env, &factory, "get_pair", vec![&env, usd.address.into_val(&env), t.address.into_val(&env)]);
        pools.push_back(pair.into_val(&env));
        assets.push_back(Asset { token: t.address.clone(), weight_bps: 10_000 / slots });
    }

    let composer = env.register(Composer, (&admin, vec![&env, router.clone()], 86_400u64));
    let registry = RegistryClient::new(&env, &env.register(Registry, (&composer,)));
    let bag_id = registry.create_bag(&admin, &String::from_str(&env, "Bag"), &assets);
    let vault_wasm: BytesN<32> = env.deployer().upload_contract_wasm(vault_wasm().as_slice());
    let arrival = ArrivalClient::new(&env, &env.register(Arrival, (&registry.address, vault_wasm)));

    let mut routes = Vec::new(&env);
    for (asset, part) in assets.iter().zip(registry.split(&bag_id, &(100 * ONE)).iter()) {
        let path = vec![&env, usd.address.clone(), asset.token.clone()];
        let min_out = if asset.token == usd.address {
            0
        } else {
            ComposerClient::new(&env, &composer).quote(&router, &path, &part) * 98 / 100
        };
        routes.push_back(Route { venue: router.clone(), path, min_out });
    }
    let order = Order {
        owner: Address::generate(&env),
        bag_id,
        token_in: usd.address.clone(),
        min_amount_in: 99 * ONE,
        routes,
        deadline: DEADLINE,
        nonce: BytesN::from_array(&env, &[7; 32]),
    };
    Setup { env, arrival, usd, stocks, router, order, pools }
}

impl Setup {
    /// Money reaches the order's address before any contract exists there.
    fn arrive(&self, amount: i128) -> Address {
        let vault = self.arrival.address_of(&self.order);
        self.usd.mint(&vault, &amount);
        self.env.set_auths(&[]); // From here on, nothing is mocked.
        vault
    }
}

#[test]
fn a_stranger_delivers_the_largest_bag_to_the_owner() {
    let s = setup(8, false);
    let vault = s.arrive(100 * ONE);
    let got = s.arrival.execute(&s.order, &s.pools);

    // Protocol limits per transaction, with half of CPU and memory in reserve.
    let used = s.env.cost_estimate().resources();
    assert!(used.instructions < 200_000_000, "{used:?}");
    assert!(used.mem_bytes < 20_971_520, "{used:?}");
    assert!(used.write_entries < 200 && used.write_bytes < 132_096, "{used:?}");
    assert!(used.contract_events_size_bytes < 16_384, "{used:?}");

    for ((t, out), route) in s.stocks.iter().zip(got.iter()).zip(s.order.routes.iter()) {
        assert!(out >= route.min_out);
        assert_eq!(t.balance(&s.order.owner), out);
        assert_eq!(t.balance(&vault), 0);
    }
    assert_eq!(s.usd.balance(&vault), 0);
}

#[test]
fn delivers_the_payment_tokens_own_share_and_spends_all_that_arrived() {
    let s = setup(3, true);
    let vault = s.arrive(101 * ONE);
    s.arrival.execute(&s.order, &s.pools);
    assert_eq!(s.usd.balance(&s.order.owner), 101 * ONE / 4);
    assert_eq!(s.usd.balance(&vault), 0);
}

#[test]
fn any_change_to_the_order_is_another_address() {
    let s = setup(2, false);
    let vault = s.arrive(100 * ONE);
    let thief = Address::generate(&s.env);
    let mut other = s.order.clone();
    other.owner = thief;
    assert_ne!(s.arrival.address_of(&other), vault);
    assert_eq!(s.arrival.try_execute(&other, &s.pools), Err(Ok(Error::NotArrived.into())));
    let mut other = s.order.clone();
    other.routes.set(0, Route { min_out: 1, ..other.routes.get_unchecked(0) });
    assert_eq!(s.arrival.try_execute(&other, &s.pools), Err(Ok(Error::NotArrived.into())));
    assert_eq!(s.usd.balance(&vault), 100 * ONE);
}

#[test]
fn wrong_pools_only_fail() {
    let s = setup(2, false);
    let vault = s.arrive(100 * ONE);
    let thief = Address::generate(&s.env);
    assert!(s.arrival.try_execute(&s.order, &vec![&s.env, thief.clone(), thief.clone()]).is_err());
    assert!(s.arrival.try_execute(&s.order, &vec![&s.env]).is_err());
    assert_eq!((s.usd.balance(&vault), s.usd.balance(&thief)), (100 * ONE, 0));
    s.arrival.execute(&s.order, &s.pools);
}

#[test]
fn waits_for_the_full_amount() {
    let s = setup(2, false);
    s.arrive(99 * ONE - 1);
    assert_eq!(s.arrival.try_execute(&s.order, &s.pools), Err(Ok(Error::NotArrived.into())));
}

#[test]
fn a_moved_price_fails_and_then_refunds_in_full() {
    let s = setup(2, false);
    let whale = Address::generate(&s.env);
    s.usd.mint(&whale, &(500_000 * ONE));
    call(&s.env, &s.router, "swap_exact_tokens_for_tokens", vec![
        &s.env,
        (500_000 * ONE).into_val(&s.env),
        0i128.into_val(&s.env),
        s.order.routes.get_unchecked(0).path.into_val(&s.env),
        whale.into_val(&s.env),
        DEADLINE.into_val(&s.env),
    ]);
    let vault = s.arrive(100 * ONE);
    assert!(s.arrival.try_execute(&s.order, &s.pools).is_err());

    // Before the deadline a stranger cannot cancel the order.
    assert!(s.arrival.try_refund(&s.order, &s.usd.address).is_err());
    s.env.ledger().set_timestamp(DEADLINE + 1);
    assert_eq!(s.arrival.try_execute(&s.order, &s.pools), Err(Ok(Error::Expired.into())));
    assert_eq!(s.arrival.refund(&s.order, &s.usd.address), 100 * ONE);
    assert_eq!((s.usd.balance(&s.order.owner), s.usd.balance(&vault)), (100 * ONE, 0));
    assert_eq!(s.arrival.try_refund(&s.order, &s.usd.address), Err(Ok(Error::NothingToRefund.into())));
}

#[test]
fn the_owner_can_cancel_early_and_late_money_is_not_lost() {
    let s = setup(2, false);
    let vault = s.arrive(100 * ONE);
    s.arrival.execute(&s.order, &s.pools);
    s.env.mock_all_auths();
    s.usd.mint(&vault, &(5 * ONE));
    assert_eq!(s.arrival.refund(&s.order, &s.usd.address), 5 * ONE);
    assert_eq!(s.env.auths()[0].0, s.order.owner);
    assert_eq!(s.usd.balance(&s.order.owner), 5 * ONE);
}

#[test]
fn nobody_but_arrival_can_use_a_vault() {
    let s = setup(2, false);
    let vault = s.arrive(100 * ONE);
    s.env.register_at(&vault, vault_wasm().as_slice(), (&s.arrival.address,));
    let thief = Address::generate(&s.env);
    let client = bag_arrival_vault::VaultClient::new(&s.env, &vault);
    assert!(client.try_send(&s.usd.address, &thief).is_err());
    assert_eq!(s.usd.balance(&vault), 100 * ONE);
}
