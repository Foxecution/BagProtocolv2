//! Testnet trial: an account whose only key is a post-quantum ML-DSA-65 key.
//!
//! Money held here moves only with a signature a quantum computer is not known to
//! be able to forge. The network checks it itself (CAP-87, Protocol 30), so there
//! is no cryptography in this contract. The account that pays the network fee
//! still signs with Ed25519, but has no say over what is held here.
//!
//! Not for real money: a lost key means lost funds, and the key cannot be changed.
#![no_std]
use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contractimpl, contracttype,
    crypto::Hash,
    Bytes, BytesN, Env, Error, Vec,
};

mod test;

#[contracttype]
enum Key {
    Owner,
}

#[contract]
pub struct QuantumAccount;

#[contractimpl]
impl QuantumAccount {
    pub fn __constructor(env: Env, owner: BytesN<1952>) {
        env.storage().instance().set(&Key::Owner, &owner);
    }

    pub fn owner(env: Env) -> BytesN<1952> {
        env.storage().instance().get(&Key::Owner).unwrap()
    }
}

#[contractimpl]
impl CustomAccountInterface for QuantumAccount {
    type Signature = BytesN<3309>;
    type Error = Error;

    /// The payload already covers the network, a one-time nonce, an expiry and the
    /// exact tree of calls, so checking the signature is all there is to do.
    fn __check_auth(
        env: Env,
        payload: Hash<32>,
        signature: BytesN<3309>,
        _calls: Vec<Context>,
    ) -> Result<(), Error> {
        let message = Bytes::from_array(&env, &payload.to_array());
        // Fails the whole call when the signature is wrong.
        env.crypto().ml_dsa_65_verify(&Self::owner(env.clone()), &message, &signature, &Bytes::new(&env));
        Ok(())
    }
}
