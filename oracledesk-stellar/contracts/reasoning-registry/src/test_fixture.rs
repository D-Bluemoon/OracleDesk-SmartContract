//! Shared fixture for the trace-integrity tests (#504, #505, #506, #509).
//!
//! Traces use `NO_MARKET` + `ProposeMarket`, which never call market-core,
//! so the registry is constructed with a placeholder market-core address.

use super::*;
use soroban_sdk::testutils::{Address as _, Ledger as _};

/// Ledger time at setup.
pub(crate) const T0: u64 = 100_000;

pub(crate) struct Fx {
    pub env: Env,
    pub client: ReasoningRegistryClient<'static>,
    pub agent: Address,
    pub consumer: Address,
    pub reporter: Address,
}

/// Registry with one active agent, one registered consumer and one
/// availability reporter. Setup auth is mocked for every call; tests that
/// assert an authorization failure clear the mocks with `set_auths(&[])`.
pub(crate) fn setup() -> Fx {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(T0);
    let admin = Address::generate(&env);
    let agent = Address::generate(&env);
    let consumer = Address::generate(&env);
    let reporter = Address::generate(&env);
    let id = env.register(
        ReasoningRegistry,
        ReasoningRegistryArgs::__constructor(&admin, &Address::generate(&env)),
    );
    let client = ReasoningRegistryClient::new(&env, &id);
    client.register_agent(&agent);
    client.register_consumer(&consumer);
    client.set_availability_reporter(&reporter, &true);
    Fx {
        env,
        client,
        agent,
        consumer,
        reporter,
    }
}

pub(crate) fn hash(env: &Env, seed: u8) -> BytesN<32> {
    BytesN::from_array(env, &[seed; 32])
}

pub(crate) fn cid(env: &Env) -> String {
    String::from_str(env, "ipfs://trace")
}

pub(crate) fn sym(env: &Env, s: &str) -> Symbol {
    Symbol::new(env, s)
}

pub(crate) fn set_time(env: &Env, t: u64) {
    env.ledger().set_timestamp(t);
}

/// Whether the registry's last invocation emitted `event`.
pub(crate) fn has_event<E: soroban_sdk::Event>(fx: &Fx, event: &E) -> bool {
    use soroban_sdk::testutils::Events as _;
    let expected = soroban_sdk::Event::to_xdr(event, &fx.env, &fx.client.address);
    fx.env
        .events()
        .all()
        .filter_by_contract(&fx.client.address)
        .events()
        .contains(&expected)
}

pub(crate) fn advance(env: &Env, secs: u64) {
    env.ledger().set_timestamp(env.ledger().timestamp() + secs);
}

/// Publishes an unchained trace for the fixture agent.
pub(crate) fn publish(fx: &Fx, seed: u8) -> u64 {
    fx.client.publish_trace(
        &fx.agent,
        &NO_MARKET,
        &TraceAction::ProposeMarket,
        &hash(&fx.env, seed),
        &cid(&fx.env),
    )
}

/// Publishes a chained trace extending the fixture agent's current head.
pub(crate) fn publish_chained(fx: &Fx, seed: u8) -> u64 {
    let head = fx.client.agent_chain_head(&fx.agent);
    fx.client.publish_chained_trace(
        &fx.agent,
        &NO_MARKET,
        &TraceAction::ProposeMarket,
        &hash(&fx.env, seed),
        &cid(&fx.env),
        &(head.seq + 1),
        &head.head_hash,
    )
}

/// `sha256(COMMIT_DOMAIN_TAG || trace_hash || salt)`, built independently of
/// the contract's own `commitment_for`.
pub(crate) fn commitment(env: &Env, trace_hash: &BytesN<32>, salt: &BytesN<32>) -> BytesN<32> {
    let mut pre = Bytes::from_slice(env, COMMIT_DOMAIN_TAG);
    pre.append(&trace_hash.clone().into());
    pre.append(&salt.clone().into());
    env.crypto().sha256(&pre).into()
}

/// Commits trace `seed` (salt `seed + 100`) for the fixture agent.
pub(crate) fn commit(fx: &Fx, seed: u8, chained: bool) -> u64 {
    let c = commitment(
        &fx.env,
        &hash(&fx.env, seed),
        &hash(&fx.env, seed.wrapping_add(100)),
    );
    if chained {
        fx.client
            .commit_chained_trace(&fx.agent, &NO_MARKET, &TraceAction::ProposeMarket, &c, &0)
    } else {
        fx.client
            .commit_trace(&fx.agent, &NO_MARKET, &TraceAction::ProposeMarket, &c, &0)
    }
}

/// Reveals the commit made by `commit(fx, seed, _)` with `reveal_trace`.
pub(crate) fn try_reveal(fx: &Fx, commit_id: u64, seed: u8) -> Result<u64, Error> {
    match fx.client.try_reveal_trace(
        &fx.agent,
        &commit_id,
        &hash(&fx.env, seed),
        &hash(&fx.env, seed.wrapping_add(100)),
        &cid(&fx.env),
    ) {
        Ok(Ok(id)) => Ok(id),
        Err(Ok(e)) => Err(e),
        other => panic!("unexpected reveal result: {other:?}"),
    }
}

fn bytes_to_vec(bytes: &Bytes) -> std::vec::Vec<u8> {
    let mut out = std::vec![0u8; bytes.len() as usize];
    bytes.copy_into_slice(&mut out);
    out
}

/// Binds an ed25519 signing key to the fixture agent.
pub(crate) fn add_key(fx: &Fx, seed: u8) -> (ed25519_dalek::SigningKey, BytesN<32>) {
    use ed25519_dalek::Signer;
    let sk = ed25519_dalek::SigningKey::from_bytes(&[seed; 32]);
    let pk = BytesN::from_array(&fx.env, &sk.verifying_key().to_bytes());
    let msg = fx.env.as_contract(&fx.client.address, || {
        ReasoningRegistry::key_bind_message(&fx.env, &fx.agent, &pk)
    });
    let proof = BytesN::from_array(&fx.env, &sk.sign(&bytes_to_vec(&msg)).to_bytes());
    fx.client.add_signing_key(&fx.agent, &pk, &proof);
    (sk, pk)
}

/// Publishes an unchained trace signed with `sk`.
pub(crate) fn publish_signed(
    fx: &Fx,
    sk: &ed25519_dalek::SigningKey,
    pk: &BytesN<32>,
    seed: u8,
) -> u64 {
    use ed25519_dalek::Signer;
    let trace_hash = hash(&fx.env, seed);
    let msg = fx.env.as_contract(&fx.client.address, || {
        ReasoningRegistry::trace_attestation_message(
            &fx.env,
            &fx.agent,
            NO_MARKET,
            &TraceAction::ProposeMarket,
            &trace_hash,
        )
    });
    let sig = BytesN::from_array(&fx.env, &sk.sign(&bytes_to_vec(&msg)).to_bytes());
    fx.client.publish_trace_signed(
        &fx.agent,
        &NO_MARKET,
        &TraceAction::ProposeMarket,
        &trace_hash,
        &cid(&fx.env),
        pk,
        &sig,
    )
}
