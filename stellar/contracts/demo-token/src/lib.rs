//! TESTNET ONLY. A valueless token with an optional public faucet.
#![no_std]
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error,
    token::TokenInterface, Address, Env, MuxedAddress, String,
};

const TTL_THRESHOLD: u32 = 17_280 * 30;
const TTL_EXTEND: u32 = 17_280 * 60;

#[contracttype]
#[derive(Clone)]
struct Config {
    admin: Address,
    name: String,
    symbol: String,
    faucet: i128,
}

#[contracttype]
#[derive(Clone)]
struct Allowance {
    amount: i128,
    expiration_ledger: u32,
}

#[contracttype]
enum DataKey {
    Config,
    Balance(Address),
    Allowance(Address, Address),
}

#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq)]
pub enum Error {
    BadAmount = 1,
    InsufficientBalance = 2,
    InsufficientAllowance = 3,
    NoFaucet = 4,
    BadExpiration = 5,
}

#[contractevent(data_format = "single-value")]
struct Transfer {
    #[topic]
    from: Address,
    #[topic]
    to: Address,
    amount: i128,
}

#[contractevent(data_format = "single-value")]
struct Mint {
    #[topic]
    to: Address,
    amount: i128,
}

#[contractevent(data_format = "single-value")]
struct Burn {
    #[topic]
    from: Address,
    amount: i128,
}

#[contractevent(data_format = "vec")]
struct Approve {
    #[topic]
    from: Address,
    #[topic]
    spender: Address,
    amount: i128,
    expiration_ledger: u32,
}

#[contract]
pub struct DemoToken;

#[contractimpl]
impl DemoToken {
    /// `faucet` is the amount anyone can claim per call; 0 turns it off.
    pub fn __constructor(env: Env, admin: Address, name: String, symbol: String, faucet: i128) {
        env.storage().instance().set(&DataKey::Config, &Config { admin, name, symbol, faucet });
    }

    pub fn mint(env: Env, to: Address, amount: i128) {
        config(&env).admin.require_auth();
        do_mint(&env, to, amount);
    }

    pub fn faucet(env: Env, to: Address) -> i128 {
        to.require_auth();
        let amount = config(&env).faucet;
        if amount <= 0 {
            panic_with_error!(&env, Error::NoFaucet);
        }
        do_mint(&env, to, amount);
        amount
    }
}

#[contractimpl]
impl TokenInterface for DemoToken {
    fn allowance(env: Env, from: Address, spender: Address) -> i128 {
        read_allowance(&env, &from, &spender).amount
    }

    fn approve(env: Env, from: Address, spender: Address, amount: i128, expiration_ledger: u32) {
        from.require_auth();
        check_amount(&env, amount);
        let now = env.ledger().sequence();
        if amount > 0 && expiration_ledger < now {
            panic_with_error!(&env, Error::BadExpiration);
        }
        let key = DataKey::Allowance(from.clone(), spender.clone());
        env.storage().temporary().set(&key, &Allowance { amount, expiration_ledger });
        if amount > 0 {
            let live = expiration_ledger - now;
            env.storage().temporary().extend_ttl(&key, live, live);
        }
        Approve { from, spender, amount, expiration_ledger }.publish(&env);
    }

    fn balance(env: Env, id: Address) -> i128 {
        env.storage().persistent().get(&DataKey::Balance(id)).unwrap_or(0)
    }

    fn transfer(env: Env, from: Address, to: MuxedAddress, amount: i128) {
        from.require_auth();
        do_transfer(&env, from, to.address(), amount);
    }

    fn transfer_from(env: Env, spender: Address, from: Address, to: Address, amount: i128) {
        spender.require_auth();
        spend_allowance(&env, &from, &spender, amount);
        do_transfer(&env, from, to, amount);
    }

    fn burn(env: Env, from: Address, amount: i128) {
        from.require_auth();
        check_amount(&env, amount);
        add_balance(&env, &from, -amount);
        Burn { from, amount }.publish(&env);
    }

    fn burn_from(env: Env, spender: Address, from: Address, amount: i128) {
        spender.require_auth();
        spend_allowance(&env, &from, &spender, amount);
        add_balance(&env, &from, -amount);
        Burn { from, amount }.publish(&env);
    }

    fn decimals(_env: Env) -> u32 {
        7
    }

    fn name(env: Env) -> String {
        config(&env).name
    }

    fn symbol(env: Env) -> String {
        config(&env).symbol
    }
}

fn config(env: &Env) -> Config {
    env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND);
    env.storage().instance().get(&DataKey::Config).unwrap()
}

fn check_amount(env: &Env, amount: i128) {
    if amount < 0 {
        panic_with_error!(env, Error::BadAmount);
    }
}

fn add_balance(env: &Env, id: &Address, delta: i128) {
    let key = DataKey::Balance(id.clone());
    let balance = env.storage().persistent().get(&key).unwrap_or(0i128) + delta;
    if balance < 0 {
        panic_with_error!(env, Error::InsufficientBalance);
    }
    env.storage().persistent().set(&key, &balance);
    env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND);
}

fn do_mint(env: &Env, to: Address, amount: i128) {
    check_amount(env, amount);
    add_balance(env, &to, amount);
    Mint { to, amount }.publish(env);
}

fn do_transfer(env: &Env, from: Address, to: Address, amount: i128) {
    check_amount(env, amount);
    add_balance(env, &from, -amount);
    add_balance(env, &to, amount);
    Transfer { from, to, amount }.publish(env);
}

fn read_allowance(env: &Env, from: &Address, spender: &Address) -> Allowance {
    let none = Allowance { amount: 0, expiration_ledger: 0 };
    let key = DataKey::Allowance(from.clone(), spender.clone());
    let found: Allowance = env.storage().temporary().get(&key).unwrap_or(none.clone());
    if found.expiration_ledger < env.ledger().sequence() {
        none
    } else {
        found
    }
}

fn spend_allowance(env: &Env, from: &Address, spender: &Address, amount: i128) {
    check_amount(env, amount);
    let mut allowance = read_allowance(env, from, spender);
    if allowance.amount < amount {
        panic_with_error!(env, Error::InsufficientAllowance);
    }
    allowance.amount -= amount;
    env.storage().temporary().set(&DataKey::Allowance(from.clone(), spender.clone()), &allowance);
}
