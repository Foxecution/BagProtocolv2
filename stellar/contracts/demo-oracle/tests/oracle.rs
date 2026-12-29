use bag_demo_amm::{DemoAmm, DemoAmmClient};
use bag_demo_oracle::{Asset, DemoOracle, DemoOracleClient};
use bag_demo_token::{DemoToken, DemoTokenClient};
use soroban_sdk::{
    testutils::{Address as _, Ledger}, Address, Bytes, Env, String, Symbol,
};

#[test]
fn reads_the_pool_price_without_its_fee() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let token = |s: &str| {
        let s = String::from_str(&env, s);
        DemoTokenClient::new(&env, &env.register(DemoToken, (&admin, &s, &s, 0i128)))
    };
    let (usd, stock) = (token("USD"), token("STOCK"));
    usd.mint(&admin, &250_000_0000000);
    stock.mint(&admin, &1_000_0000000);
    let amm = DemoAmmClient::new(&env, &env.register(DemoAmm, ()));
    amm.add_liquidity(&usd.address, &stock.address, &250_000_0000000, &1_000_0000000, &0, &0, &admin, &1);
    let oracle = DemoOracleClient::new(&env, &env.register(DemoOracle, (&amm.address, &usd.address)));
    let price = |a: Address| oracle.lastprice(&Asset::Stellar(a)).map(|p| p.price);
    let read = price(stock.address.clone()).unwrap();
    assert!((249_9000000..=250_1000000).contains(&read), "{read}");
    assert_eq!(price(usd.address.clone()), Some(1_0000000));
    assert_eq!(price(token("NONE").address.clone()), None);
    assert_eq!(oracle.lastprice(&Asset::Other(Symbol::new(&env, "BTC"))), None);
}

#[test]
#[should_panic(expected = "Error(Contract, #1)")]
fn refuses_the_public_network() {
    let env = Env::default();
    let public = env.crypto().sha256(&Bytes::from_slice(&env, b"Public Global Stellar Network ; September 2015"));
    env.ledger().with_mut(|l| l.network_id = public.to_bytes().to_array());
    let any = Address::generate(&env);
    env.register(DemoOracle, (&any, &any));
}
