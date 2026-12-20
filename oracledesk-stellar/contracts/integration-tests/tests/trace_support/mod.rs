//! Shared setup for the trace-before-action tests (#502, #503): a `World`
//! whose treasury consumes traces against the world's reasoning registry
//! under a chosen `TracePolicy`. Every auth is a targeted mock.

#![allow(dead_code)]

use integration_tests::{
    reasoning_registry as reg, treasury,
    world::{World, USDC},
};
use soroban_sdk::{
    testutils::{Ledger as _, MockAuth, MockAuthInvoke},
    Address, Bytes, BytesN, Env, IntoVal, String, Val, Vec,
};

pub const DECISION_DOMAIN: &[u8] = b"oracledesk.decision.v1";
pub const MAX_AGE: u32 = 120;
pub const LIMIT_BUY_BPS: u32 = 10_000;
pub const LIMIT_SELL_BPS: u32 = 0;

/// Mocks exactly one top-level call by `who`, with no sub-invocations.
pub fn mock(w: &World, who: &Address, contract: &Address, fn_name: &'static str, args: Vec<Val>) {
    w.env.set_auths(&[]);
    w.env.mock_auths(&[MockAuth {
        address: who,
        invoke: &MockAuthInvoke {
            contract,
            fn_name,
            args,
            sub_invokes: &[],
        },
    }]);
}

/// `sha256(domain || market_id || tag || outcome || amount || bound ||
/// limit_price_bps || deadline)`, built here independently of every contract.
#[allow(clippy::too_many_arguments)]
pub fn decision(
    env: &Env,
    market_id: u64,
    tag: u32,
    outcome: u32,
    amount: i128,
    bound: i128,
    limit_price_bps: u32,
    deadline: u64,
) -> BytesN<32> {
    let mut pre = Bytes::from_slice(env, DECISION_DOMAIN);
    pre.append(&Bytes::from_slice(env, &market_id.to_be_bytes()));
    pre.append(&Bytes::from_slice(env, &tag.to_be_bytes()));
    pre.append(&Bytes::from_slice(env, &outcome.to_be_bytes()));
    pre.append(&Bytes::from_slice(env, &amount.to_be_bytes()));
    pre.append(&Bytes::from_slice(env, &bound.to_be_bytes()));
    pre.append(&Bytes::from_slice(env, &limit_price_bps.to_be_bytes()));
    pre.append(&Bytes::from_slice(env, &deadline.to_be_bytes()));
    env.crypto().sha256(&pre).into()
}

/// A world whose treasury is a registered consumer of the world's registry,
/// with the agent registered and the treasury's policy set to `policy`.
/// `with_registry = false` leaves the treasury without a registry.
pub fn traced_world(policy: treasury::TracePolicy, with_registry: bool) -> World {
    let w = World::new();
    mock(
        &w,
        &w.admin,
        &w.registry_id,
        "register_agent",
        (w.agent.clone(),).into_val(&w.env),
    );
    w.registry.register_agent(&w.agent);
    mock(
        &w,
        &w.admin,
        &w.registry_id,
        "register_consumer",
        (w.treasury_id.clone(),).into_val(&w.env),
    );
    w.registry.register_consumer(&w.treasury_id);
    let registry = with_registry.then(|| w.registry_id.clone());
    mock(
        &w,
        &w.admin,
        &w.treasury_id,
        "propose_trace_policy",
        (policy.clone(), MAX_AGE, registry.clone()).into_val(&w.env),
    );
    w.treasury
        .propose_trace_policy(&policy, &MAX_AGE, &registry);
    if w.treasury.trace_policy().policy != policy || w.treasury.trace_registry() != registry {
        // Not a pure tightening: it waits `config_delay` like any loosening.
        let t = w.env.ledger().timestamp() + w.treasury.config_delay();
        w.env.ledger().set_timestamp(t);
        w.env.set_auths(&[]);
        w.treasury.execute_trace_policy();
    }
    assert_eq!(w.treasury.trace_policy().policy, policy);
    assert_eq!(w.treasury.trace_registry(), registry);
    w.env.set_auths(&[]);
    w
}

pub fn deadline(w: &World) -> u64 {
    w.env.ledger().timestamp() + 3_600
}

pub fn trace_hash(w: &World, tag: u8) -> BytesN<32> {
    BytesN::from_array(&w.env, &[tag; 32])
}

pub fn cid(w: &World) -> String {
    String::from_str(&w.env, "ipfs://decision")
}

/// The agent publishes an unchained decision trace directly to the registry.
pub fn publish_decision(
    w: &World,
    market_id: u64,
    action: reg::TraceAction,
    decision: &BytesN<32>,
    tag: u8,
) -> u64 {
    let args = (
        w.agent.clone(),
        market_id,
        action.clone(),
        trace_hash(w, tag),
        cid(w),
        decision.clone(),
    )
        .into_val(&w.env);
    mock(w, &w.agent, &w.registry_id, "publish_decision_trace", args);
    let id = w.registry.publish_decision_trace(
        &w.agent,
        &market_id,
        &action,
        &trace_hash(w, tag),
        &cid(w),
        decision,
    );
    w.env.set_auths(&[]);
    id
}

/// `agent_buy_traced` with the agent's single mocked signature.
#[allow(clippy::too_many_arguments)]
pub fn try_buy_traced(
    w: &World,
    market_id: u64,
    outcome: treasury::Outcome,
    amount: i128,
    min_out: i128,
    limit: u32,
    deadline: u64,
    trace_id: u64,
) -> Result<i128, soroban_sdk::Error> {
    let args = (
        w.agent.clone(),
        market_id,
        outcome.clone(),
        amount,
        min_out,
        limit,
        deadline,
        trace_id,
    )
        .into_val(&w.env);
    mock(w, &w.agent, &w.treasury_id, "agent_buy_traced", args);
    let r = w.treasury.try_agent_buy_traced(
        &w.agent, &market_id, &outcome, &amount, &min_out, &limit, &deadline, &trace_id,
    );
    w.env.set_auths(&[]);
    match r {
        Ok(Ok(v)) => Ok(v),
        Err(Ok(e)) => Err(soroban_sdk::Error::from_contract_error(e as u32)),
        other => panic!("agent_buy_traced: {other:?}"),
    }
}

#[allow(clippy::too_many_arguments)]
pub fn try_sell_traced(
    w: &World,
    market_id: u64,
    outcome: treasury::Outcome,
    amount: i128,
    max_in: i128,
    limit: u32,
    deadline: u64,
    trace_id: u64,
) -> Result<i128, soroban_sdk::Error> {
    let args = (
        w.agent.clone(),
        market_id,
        outcome.clone(),
        amount,
        max_in,
        limit,
        deadline,
        trace_id,
    )
        .into_val(&w.env);
    mock(w, &w.agent, &w.treasury_id, "agent_sell_traced", args);
    let r = w.treasury.try_agent_sell_traced(
        &w.agent, &market_id, &outcome, &amount, &max_in, &limit, &deadline, &trace_id,
    );
    w.env.set_auths(&[]);
    match r {
        Ok(Ok(v)) => Ok(v),
        Err(Ok(e)) => Err(soroban_sdk::Error::from_contract_error(e as u32)),
        other => panic!("agent_sell_traced: {other:?}"),
    }
}

pub fn treasury_err(e: treasury::Error) -> soroban_sdk::Error {
    soroban_sdk::Error::from_contract_error(e as u32)
}

pub const TRADE: i128 = 2 * USDC;
