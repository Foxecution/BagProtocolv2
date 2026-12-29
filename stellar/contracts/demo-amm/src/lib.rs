//! TESTNET ONLY. A constant-product AMM (0.3% fee) with the subset of the
//! Soroswap router interface that BAG uses. It backs the tests, and the demo
//! when Soroswap's testnet deployment is unavailable. Liquidity added here is a
//! donation: there are no LP shares and it cannot be withdrawn.
#![no_std]
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, token::TokenClient,
    Address, Env, Vec,
};

const TTL_THRESHOLD: u32 = 17_280 * 30;
const TTL_EXTEND: u32 = 17_280 * 60;

/// Reserve of the first token in its pool with the second.
#[contracttype]
enum DataKey {
    Reserve(Address, Address),
}

#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq)]
pub enum Error {
    Expired = 1,
    BadAmount = 2,
    NoPool = 3,
    BadPath = 4,
    InsufficientOutput = 5,
}

#[contract]
pub struct DemoAmm;

#[contractimpl]
impl DemoAmm {
    #[allow(clippy::too_many_arguments)]
    pub fn add_liquidity(
        env: Env,
        token_a: Address,
        token_b: Address,
        amount_a_desired: i128,
        amount_b_desired: i128,
        _amount_a_min: i128,
        _amount_b_min: i128,
        to: Address,
        deadline: u64,
    ) -> (i128, i128, i128) {
        to.require_auth();
        check_deadline(&env, deadline);
        if amount_a_desired <= 0 || amount_b_desired <= 0 {
            panic_with_error!(&env, Error::BadAmount);
        }
        if token_a == token_b {
            panic_with_error!(&env, Error::BadPath);
        }
        let amm = env.current_contract_address();
        TokenClient::new(&env, &token_a).transfer(&to, &amm, &amount_a_desired);
        TokenClient::new(&env, &token_b).transfer(&to, &amm, &amount_b_desired);
        add_reserve(&env, &token_a, &token_b, amount_a_desired);
        add_reserve(&env, &token_b, &token_a, amount_b_desired);
        (amount_a_desired, amount_b_desired, 0)
    }

    pub fn router_get_amounts_out(env: Env, amount_in: i128, path: Vec<Address>) -> Vec<i128> {
        if path.len() < 2 {
            panic_with_error!(&env, Error::BadPath);
        }
        if amount_in <= 0 {
            panic_with_error!(&env, Error::BadAmount);
        }
        let mut amounts = Vec::from_array(&env, [amount_in]);
        let mut amount = amount_in;
        for i in 0..path.len() - 1 {
            let (a, b) = (path.get_unchecked(i), path.get_unchecked(i + 1));
            let (ra, rb) = (reserve(&env, &a, &b), reserve(&env, &b, &a));
            if ra == 0 || rb == 0 {
                panic_with_error!(&env, Error::NoPool);
            }
            let in_after_fee = amount * 997;
            amount = in_after_fee * rb / (ra * 1000 + in_after_fee);
            amounts.push_back(amount);
        }
        amounts
    }

    pub fn swap_exact_tokens_for_tokens(
        env: Env,
        amount_in: i128,
        amount_out_min: i128,
        path: Vec<Address>,
        to: Address,
        deadline: u64,
    ) -> Vec<i128> {
        to.require_auth();
        check_deadline(&env, deadline);
        let amounts = Self::router_get_amounts_out(env.clone(), amount_in, path.clone());
        let out = amounts.last_unchecked();
        if out < amount_out_min {
            panic_with_error!(&env, Error::InsufficientOutput);
        }
        let amm = env.current_contract_address();
        TokenClient::new(&env, &path.first_unchecked()).transfer(&to, &amm, &amount_in);
        for i in 0..path.len() - 1 {
            let (a, b) = (path.get_unchecked(i), path.get_unchecked(i + 1));
            add_reserve(&env, &a, &b, amounts.get_unchecked(i));
            add_reserve(&env, &b, &a, -amounts.get_unchecked(i + 1));
        }
        TokenClient::new(&env, &path.last_unchecked()).transfer(&amm, &to, &out);
        amounts
    }
}

fn check_deadline(env: &Env, deadline: u64) {
    if env.ledger().timestamp() > deadline {
        panic_with_error!(env, Error::Expired);
    }
}

fn reserve(env: &Env, token: &Address, other: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::Reserve(token.clone(), other.clone()))
        .unwrap_or(0)
}

fn add_reserve(env: &Env, token: &Address, other: &Address, delta: i128) {
    let key = DataKey::Reserve(token.clone(), other.clone());
    env.storage().persistent().set(&key, &(reserve(env, token, other) + delta));
    env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND);
}
