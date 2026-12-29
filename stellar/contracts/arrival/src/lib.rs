//! BAG Arrival: buys a bag with money that arrives from another chain.
//!
//! Every order has its own address, derived from the order's contents. The
//! payer sends USDC there from any chain, for example as the recipient of a
//! CCTP transfer. Then anyone may call `execute`, which buys the bag and
//! delivers it to the owner named in the order. Whoever calls it can change
//! nothing: another owner, route or minimum is another order, with another address.
//!
//! If the purchase cannot happen in time, `refund` sends the money to the owner.
#![no_std]
use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    panic_with_error, token::TokenClient, xdr::ToXdr, Address, BytesN, ContractExecutable, Env,
    Vec,
};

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
pub struct Order {
    /// Receives the bag, or the money if the purchase does not happen.
    pub owner: Address,
    pub bag_id: u32,
    pub token_in: Address,
    /// The purchase waits until at least this much has arrived. All of it is spent.
    pub min_amount_in: i128,
    pub routes: Vec<Route>,
    /// Unix seconds. After this only a refund is possible.
    pub deadline: u64,
    /// Random, so that equal orders get different addresses.
    pub nonce: BytesN<32>,
}

#[contractclient(name = "VaultClient")]
pub trait VaultInterface {
    #[allow(clippy::too_many_arguments)]
    fn buy(
        env: Env,
        registry: Address,
        owner: Address,
        bag_id: u32,
        token_in: Address,
        routes: Vec<Route>,
        pools: Vec<Address>,
        deadline: u64,
    ) -> Vec<i128>;
    fn send(env: Env, token: Address, owner: Address) -> i128;
}

#[contracttype]
enum DataKey {
    Registry,
    VaultWasm,
}

#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq)]
pub enum Error {
    Expired = 1,
    NotArrived = 2,
    NothingToRefund = 3,
}

#[contractevent]
pub struct Executed {
    #[topic]
    pub owner: Address,
    #[topic]
    pub bag_id: u32,
    pub vault: Address,
    pub received: Vec<i128>,
}

#[contractevent]
pub struct Refunded {
    #[topic]
    pub owner: Address,
    pub vault: Address,
    pub token: Address,
    pub amount: i128,
}

/// Has no admin and cannot be upgraded.
#[contract]
pub struct Arrival;

#[contractimpl]
impl Arrival {
    pub fn __constructor(env: Env, registry: Address, vault_wasm: BytesN<32>) {
        env.storage().instance().set(&DataKey::Registry, &registry);
        env.storage().instance().set(&DataKey::VaultWasm, &vault_wasm);
    }

    /// Where to send the money for this order. Nothing needs to exist there yet.
    pub fn address_of(env: Env, order: Order) -> Address {
        env.deployer().with_current_contract(salt(&env, &order)).deployed_address()
    }

    /// Buys the bag for the order's owner. Anyone may call this. `pools` is the
    /// first pool of each swap; a wrong value only makes the call fail.
    pub fn execute(env: Env, order: Order, pools: Vec<Address>) -> Vec<i128> {
        if env.ledger().timestamp() > order.deadline {
            panic_with_error!(&env, Error::Expired);
        }
        let vault = open_vault(&env, &order);
        let arrived = TokenClient::new(&env, &order.token_in).balance(&vault.address);
        if arrived <= 0 || arrived < order.min_amount_in {
            panic_with_error!(&env, Error::NotArrived);
        }
        let registry: Address = env.storage().instance().get(&DataKey::Registry).unwrap();
        let received = vault.buy(
            &registry,
            &order.owner,
            &order.bag_id,
            &order.token_in,
            &order.routes,
            &pools,
            &order.deadline,
        );
        Executed { owner: order.owner, bag_id: order.bag_id, vault: vault.address, received: received.clone() }
            .publish(&env);
        received
    }

    /// Sends the order's whole balance of `token` to its owner. The owner may do
    /// this at any time, and anyone may do it for them after the deadline.
    pub fn refund(env: Env, order: Order, token: Address) -> i128 {
        if env.ledger().timestamp() <= order.deadline {
            order.owner.require_auth();
        }
        let vault = open_vault(&env, &order);
        let amount = vault.send(&token, &order.owner);
        if amount <= 0 {
            panic_with_error!(&env, Error::NothingToRefund);
        }
        Refunded { owner: order.owner, vault: vault.address, token, amount }.publish(&env);
        amount
    }
}

fn salt(env: &Env, order: &Order) -> BytesN<32> {
    env.crypto().sha256(&order.to_xdr(env)).into()
}

fn open_vault(env: &Env, order: &Order) -> VaultClient<'static> {
    env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND);
    let deployer = env.deployer().with_current_contract(salt(env, order));
    let address = deployer.deployed_address();
    if !address.exists() {
        let wasm: BytesN<32> = env.storage().instance().get(&DataKey::VaultWasm).unwrap();
        deployer.deploy_contract(ContractExecutable::Wasm(wasm), (env.current_contract_address(),));
    }
    VaultClient::new(env, &address)
}
