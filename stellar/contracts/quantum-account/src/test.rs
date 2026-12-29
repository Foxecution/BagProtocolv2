#![cfg(test)]
use super::*;
use ml_dsa::{Keypair as _, MlDsa65, SigningKey};
use soroban_sdk::{vec, IntoVal, InvokeError};

const PAYLOAD: [u8; 32] = [42; 32];

fn key(seed: u8) -> SigningKey<MlDsa65> {
    SigningKey::from_seed(&[seed; 32].into())
}

/// Checks a signature by `signer` over `signed`, for an account owned by key 1.
fn check(signer: u8, signed: &[u8], context: &[u8]) -> bool {
    let env = Env::default();
    let owner = BytesN::<1952>::from_array(&env, &key(1).verifying_key().encode().into());
    let account = env.register(QuantumAccount, (owner.clone(),));
    assert_eq!(QuantumAccountClient::new(&env, &account).owner(), owner);
    let signature = key(signer).expanded_key().sign_deterministic(signed, context).unwrap();
    let signature = BytesN::<3309>::from_array(&env, &signature.encode().into());
    env.try_invoke_contract_check_auth::<InvokeError>(
        &account,
        &BytesN::from_array(&env, &PAYLOAD),
        signature.into_val(&env),
        &vec![&env],
    )
    .is_ok()
}

#[test]
fn only_the_owner_can_authorize() {
    assert!(check(1, &PAYLOAD, b""));
    assert!(!check(2, &PAYLOAD, b""), "another key");
}

#[test]
fn a_signature_is_only_good_for_what_was_signed() {
    assert!(!check(1, &[43; 32], b""), "another payload");
    assert!(!check(1, &PAYLOAD, b"other"), "another context");
}
