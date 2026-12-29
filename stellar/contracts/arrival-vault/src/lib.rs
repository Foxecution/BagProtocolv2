//! Holds the money of one order between its arrival and its purchase.
//!
//! Only BAG Arrival, which deploys it, can call it, and both functions pay the
//! owner Arrival names. Arrival derives this contract's address from the order,
//! so that owner is always the one the payer committed to.
#![no_std]
use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contract, contractclient, contractimpl, contracttype, symbol_short, token::TokenClient, vec,
    Address, Env, IntoVal, String, Symbol, Vec,
};

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct Route {
    pub venue: Address,
    pub path: Vec<Address>,
    pub min_out: i128,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct Leg {
    pub venue: Address,
    pub path: Vec<Address>,
    pub amount_in: i128,
    pub min_out: i128,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct Asset {
    pub token: Address,
    pub weight_bps: u32,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct Bag {
    pub creator: Address,
    pub name: String,
    pub assets: Vec<Asset>,
    pub created_at: u64,
}

#[contractclient(name = "RegistryClient")]
pub trait RegistryInterface {
    fn composer(env: Env) -> Address;
    fn get_bag(env: Env, bag_id: u32) -> Bag;
    fn split(env: Env, bag_id: u32, amount_in: i128) -> Vec<i128>;
    fn buy_bag(
        env: Env,
        buyer: Address,
        bag_id: u32,
        token_in: Address,
        amount_in: i128,
        routes: Vec<Route>,
        deadline: u64,
    ) -> Vec<i128>;
}

#[contracttype]
enum DataKey {
    Arrival,
}

#[contract]
pub struct Vault;

#[contractimpl]
impl Vault {
    pub fn __constructor(env: Env, arrival: Address) {
        env.storage().instance().set(&DataKey::Arrival, &arrival);
    }

    /// Spends the whole balance of `token_in` on the bag and sends everything to `owner`.
    ///
    /// `pools` names the pool that takes the input of each swap. It is only a
    /// hint: a wrong one makes the purchase fail, because the transfer it would
    /// allow is not the one the exchange asks for.
    #[allow(clippy::too_many_arguments)]
    pub fn buy(
        env: Env,
        registry: Address,
        owner: Address,
        bag_id: u32,
        token_in: Address,
        routes: Vec<Route>,
        pools: Vec<Address>,
        deadline: u64,
    ) -> Vec<i128> {
        require_arrival(&env);
        let me = env.current_contract_address();
        let bags = RegistryClient::new(&env, &registry);
        let amount = TokenClient::new(&env, &token_in).balance(&me);
        let assets = bags.get_bag(&bag_id).assets;

        // This contract cannot sign, so it states in advance the exact calls it
        // allows: compose > one swap per leg > one transfer of that leg's input.
        let mut legs = Vec::new(&env);
        let mut swaps = Vec::new(&env);
        let mut pools = pools.iter();
        for ((asset, route), part) in assets.iter().zip(routes.iter()).zip(bags.split(&bag_id, &amount).iter()) {
            if asset.token == token_in {
                continue;
            }
            let transfer = allow(
                &token_in,
                symbol_short!("transfer"),
                (me.clone(), pools.next().unwrap(), part).into_val(&env),
                Vec::new(&env),
            );
            swaps.push_back(allow(
                &route.venue,
                Symbol::new(&env, "swap_exact_tokens_for_tokens"),
                (part, route.min_out, route.path.clone(), me.clone(), deadline).into_val(&env),
                vec![&env, transfer],
            ));
            legs.push_back(Leg { venue: route.venue, path: route.path, amount_in: part, min_out: route.min_out });
        }
        env.authorize_as_current_contract(vec![
            &env,
            allow(
                &bags.composer(),
                symbol_short!("compose"),
                (me.clone(), legs, deadline).into_val(&env),
                swaps,
            ),
        ]);
        let received = bags.buy_bag(&me, &bag_id, &token_in, &amount, &routes, &deadline);

        for asset in assets.iter() {
            send_all(&env, &asset.token, &owner);
        }
        send_all(&env, &token_in, &owner);
        received
    }

    /// Sends the whole balance of `token` to `owner`.
    pub fn send(env: Env, token: Address, owner: Address) -> i128 {
        require_arrival(&env);
        send_all(&env, &token, &owner)
    }
}

fn require_arrival(env: &Env) {
    let arrival: Address = env.storage().instance().get(&DataKey::Arrival).unwrap();
    arrival.require_auth();
}

fn send_all(env: &Env, token: &Address, owner: &Address) -> i128 {
    let token = TokenClient::new(env, token);
    let me = env.current_contract_address();
    let amount = token.balance(&me);
    if amount > 0 {
        token.transfer(&me, owner, &amount);
    }
    amount
}

fn allow(
    contract: &Address,
    fn_name: Symbol,
    args: Vec<soroban_sdk::Val>,
    sub_invocations: Vec<InvokerContractAuthEntry>,
) -> InvokerContractAuthEntry {
    InvokerContractAuthEntry::Contract(SubContractInvocation {
        context: ContractContext { contract: contract.clone(), fn_name, args },
        sub_invocations,
    })
}
