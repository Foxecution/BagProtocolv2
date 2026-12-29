//! Buys a bag through Soroswap's real, compiled router, factory and pairs.
use bag_composer::{Composer, ComposerClient};
use bag_demo_token::{DemoToken, DemoTokenClient};
use bag_registry::{Asset, Registry, RegistryClient, Route};
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    vec, Address, BytesN, Env, IntoVal, String, Symbol, Val, Vec,
};

const ONE: i128 = 10_000_000;
const NOW: u64 = 1_800_000_000;
const DEADLINE: u64 = NOW + 300;

fn call(env: &Env, contract: &Address, function: &str, args: Vec<Val>) {
    let _: Val = env.invoke_contract(contract, &Symbol::new(env, function), args);
}

#[test]
fn buys_the_largest_bag_on_real_soroswap() {
    let env = Env::default();
    env.mock_all_auths();
    // Setup alone would exceed the test harness's budget; the purchase is checked below.
    env.cost_estimate().budget().reset_unlimited();
    env.ledger().set_timestamp(NOW);
    let admin = Address::generate(&env);
    let buyer = Address::generate(&env);

    let pair_hash: BytesN<32> =
        env.deployer().upload_contract_wasm(include_bytes!("soroswap/pair.wasm").as_slice());
    let factory = env.register(include_bytes!("soroswap/factory.wasm").as_slice(), ());
    call(&env, &factory, "initialize", vec![&env, admin.into_val(&env), pair_hash.into_val(&env)]);
    let router = env.register(include_bytes!("soroswap/router.wasm").as_slice(), ());
    call(&env, &router, "initialize", vec![&env, factory.into_val(&env)]);

    let token = |symbol: &str| {
        let s = String::from_str(&env, symbol);
        DemoTokenClient::new(&env, &env.register(DemoToken, (&admin, &s, &s, 0i128)))
    };
    let usd = token("tUSD");
    let assets = ["tA", "tB", "tC", "tD", "tE", "tF", "tG", "tH"].map(token);
    usd.mint(&admin, &(8_000_000 * ONE));
    usd.mint(&buyer, &(100 * ONE));
    for (t, price) in assets.iter().zip([250i128, 200, 4_000, 1, 10, 75, 600, 30]) {
        let amount = 1_000_000 * ONE / price;
        t.mint(&admin, &amount);
        call(&env, &router, "add_liquidity", vec![
            &env,
            usd.address.into_val(&env),
            t.address.into_val(&env),
            (1_000_000 * ONE).into_val(&env),
            amount.into_val(&env),
            0i128.into_val(&env),
            0i128.into_val(&env),
            admin.into_val(&env),
            DEADLINE.into_val(&env),
        ]);
    }

    let composer = env.register(Composer, (&admin, vec![&env, router.clone()], 86_400u64));
    let composer = ComposerClient::new(&env, &composer);
    let registry = RegistryClient::new(&env, &env.register(Registry, (&composer.address,)));
    let mut basket = Vec::new(&env);
    for (t, weight_bps) in assets.iter().zip([1_250u32; 8]) {
        basket.push_back(Asset { token: t.address.clone(), weight_bps });
    }
    let id = registry.create_bag(&buyer, &String::from_str(&env, "Eight"), &basket);

    let mut routes = Vec::new(&env);
    for (t, part) in assets.iter().zip(registry.split(&id, &(100 * ONE)).iter()) {
        let path = vec![&env, usd.address.clone(), t.address.clone()];
        let min_out = composer.quote(&router, &path, &part) * 995 / 1000;
        routes.push_back(Route { venue: router.clone(), path, min_out });
    }
    let got = registry.buy_bag(&buyer, &id, &usd.address, &(100 * ONE), &routes, &DEADLINE);

    // Mainnet limits per transaction (Protocol 30), with half kept in reserve for
    // CPU and memory because the harness runs our own contracts natively.
    let used = env.cost_estimate().resources();
    assert!(used.instructions < 200_000_000, "{used:?}");
    assert!(used.mem_bytes < 20_971_520, "{used:?}");
    assert!(used.write_entries < 200 && used.write_bytes < 132_096, "{used:?}");
    assert!(used.contract_events_size_bytes < 16_384, "{used:?}");

    // The signature covers one transfer per swap, which is what the SDK checks.
    let auths = env.auths();
    let compose = &auths[0].1.sub_invocations[0];
    assert_eq!(auths.len(), 1);
    assert_eq!(compose.sub_invocations.len(), 8);
    assert!(compose.sub_invocations.iter().all(|swap| swap.sub_invocations.len() == 1));

    assert_eq!(usd.balance(&buyer), 0);
    for ((t, out), route) in assets.iter().zip(got.iter()).zip(routes.iter()) {
        assert!(out >= route.min_out);
        assert_eq!(t.balance(&buyer), out);
        assert_eq!(t.balance(&composer.address), 0);
    }
}
