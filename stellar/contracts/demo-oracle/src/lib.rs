//! TESTNET ONLY. A SEP-40 price source for tokens no real oracle covers: what an
//! exchange pays for a small amount of the token, in a test dollar counted as 1.
//! Anyone can move a pool inside one transaction, so this must never guard real
//! money. The constructor refuses the public network.
#![no_std]
use soroban_sdk::{
    contract, contractclient, contracterror, contractimpl, contracttype, panic_with_error,
    token::TokenClient, vec, Address, Bytes, Env, Symbol, Vec,
};

#[contractclient(name = "RouterClient")]
pub trait Router {
    fn router_get_amounts_out(env: Env, amount_in: i128, path: Vec<Address>) -> Vec<i128>;
}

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

#[contracttype]
#[derive(Clone)]
struct Config {
    router: Address,
    dollar: Address,
}

#[contracttype]
enum DataKey {
    Config,
}

#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq)]
pub enum Error {
    TestnetOnly = 1,
}

const DECIMALS: u32 = 7;
const TTL_THRESHOLD: u32 = 17_280 * 30;
const TTL_EXTEND: u32 = 17_280 * 60;

#[contract]
pub struct DemoOracle;

#[contractimpl]
impl DemoOracle {
    pub fn __constructor(env: Env, router: Address, dollar: Address) {
        let public = Bytes::from_slice(&env, b"Public Global Stellar Network ; September 2015");
        if env.ledger().network_id() == env.crypto().sha256(&public).to_bytes() {
            panic_with_error!(&env, Error::TestnetOnly);
        }
        env.storage().instance().set(&DataKey::Config, &Config { router, dollar });
    }

    pub fn decimals(_env: Env) -> u32 {
        DECIMALS
    }

    pub fn base(env: Env) -> Asset {
        Asset::Stellar(config(&env).dollar)
    }

    /// The price in this very ledger. None for a token without a pool.
    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        let Asset::Stellar(token) = asset else { return None };
        let Config { router, dollar } = config(&env);
        let one = 10i128.pow(DECIMALS);
        let price = if token == dollar {
            one
        } else {
            // A hundredth of a token barely moves the pool; its 0.3% fee is taken back out.
            let sample = 10i128.pow(TokenClient::new(&env, &token).decimals()) / 100;
            let dollar_unit = 10i128.pow(TokenClient::new(&env, &dollar).decimals());
            let out = RouterClient::new(&env, &router)
                .try_router_get_amounts_out(&sample, &vec![&env, token, dollar])
                .ok()?
                .ok()?
                .last()?;
            out * 100 * one / dollar_unit * 1_000 / 997
        };
        (price > 0).then(|| PriceData { price, timestamp: env.ledger().timestamp() })
    }
}

fn config(env: &Env) -> Config {
    env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND);
    env.storage().instance().get(&DataKey::Config).unwrap()
}
