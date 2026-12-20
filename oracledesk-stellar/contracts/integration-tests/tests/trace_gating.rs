//! #502: trace-before-action end to end. The treasury's `agent_buy_traced` /
//! `agent_sell_traced` consume a decision-bearing trace through the
//! registry's `consume_trace_for`, against the real wasm of every contract.
//! Every auth is a targeted mock; this crate never uses `mock_all_auths`.

mod trace_support;

use integration_tests::{reasoning_registry as reg, treasury};
use soroban_sdk::{testutils::Ledger as _, IntoVal};
use trace_support::*;

/// The treasury cannot link the registry crate (ADR 0002), so it carries its
/// own copies of the registry error codes it maps. This crate links both.
#[test]
fn treasury_reg_constants_match_registry_errors() {
    use ::reasoning_registry::Error as R;
    let pairs = [
        (::treasury::REG_UNAUTHORIZED, R::Unauthorized as u32),
        (::treasury::REG_TRACE_NOT_FOUND, R::TraceNotFound as u32),
        (
            ::treasury::REG_ALREADY_CONSUMED,
            R::TraceAlreadyConsumed as u32,
        ),
        (::treasury::REG_AGENT_NOT_ACTIVE, R::AgentNotActive as u32),
        (::treasury::REG_TRACE_FLAGGED, R::TraceFlagged as u32),
        (::treasury::REG_TOO_OLD, R::TraceTooOld as u32),
        (
            ::treasury::REG_DECISION_MISSING,
            R::TraceDecisionMissing as u32,
        ),
        (::treasury::REG_AGENT_MISMATCH, R::TraceAgentMismatch as u32),
        (::treasury::REG_TRACE_MISMATCH, R::TraceMismatch as u32),
    ];
    for (treasury_copy, registry) in pairs {
        assert_eq!(treasury_copy, registry);
    }
}

fn buy_decision(
    w: &integration_tests::world::World,
    market: u64,
    min_out: i128,
    dl: u64,
) -> soroban_sdk::BytesN<32> {
    decision(&w.env, market, 2, 0, TRADE, min_out, LIMIT_BUY_BPS, dl)
}

#[test]
fn required_policy_traced_buy_and_sell_complete() {
    let w = traced_world(treasury::TracePolicy::Required, true);
    let market = w.signer_market;
    let dl = deadline(&w);

    // Untraced entrypoints are closed under Required.
    let args = (
        w.agent.clone(),
        market,
        treasury::Outcome::Yes,
        TRADE,
        0i128,
        LIMIT_BUY_BPS,
        dl,
    )
        .into_val(&w.env);
    mock(&w, &w.agent, &w.treasury_id, "agent_buy_v2", args);
    assert_eq!(
        w.treasury.try_agent_buy_v2(
            &w.agent,
            &market,
            &treasury::Outcome::Yes,
            &TRADE,
            &0,
            &LIMIT_BUY_BPS,
            &dl
        ),
        Err(Ok(treasury::Error::TraceRequired))
    );

    let d = buy_decision(&w, market, 0, dl);
    let id = publish_decision(&w, market, reg::TraceAction::Buy, &d, 1);
    let shares = try_buy_traced(
        &w,
        market,
        treasury::Outcome::Yes,
        TRADE,
        0,
        LIMIT_BUY_BPS,
        dl,
        id,
    )
    .expect("traced buy");
    assert!(shares > 0);
    assert!(w.registry.is_consumed(&id));

    // Sell part of the position back under its own decision trace.
    let out = TRADE / 4;
    let sd = decision(&w.env, market, 3, 0, out, shares, LIMIT_SELL_BPS, dl);
    let sid = publish_decision(&w, market, reg::TraceAction::Sell, &sd, 2);
    let sold = try_sell_traced(
        &w,
        market,
        treasury::Outcome::Yes,
        out,
        shares,
        LIMIT_SELL_BPS,
        dl,
        sid,
    )
    .expect("traced sell");
    assert!(sold > 0);
    assert!(w.registry.is_consumed(&sid));
}

#[test]
fn replay_is_trace_consumed() {
    let w = traced_world(treasury::TracePolicy::Required, true);
    let market = w.signer_market;
    let dl = deadline(&w);
    let d = buy_decision(&w, market, 0, dl);
    let id = publish_decision(&w, market, reg::TraceAction::Buy, &d, 1);
    try_buy_traced(
        &w,
        market,
        treasury::Outcome::Yes,
        TRADE,
        0,
        LIMIT_BUY_BPS,
        dl,
        id,
    )
    .unwrap();
    assert_eq!(
        try_buy_traced(
            &w,
            market,
            treasury::Outcome::Yes,
            TRADE,
            0,
            LIMIT_BUY_BPS,
            dl,
            id
        ),
        Err(treasury_err(treasury::Error::TraceConsumed))
    );
}

#[test]
fn different_bounds_are_decision_mismatch_and_do_not_burn_the_trace() {
    let w = traced_world(treasury::TracePolicy::Required, true);
    let market = w.signer_market;
    let dl = deadline(&w);
    let d = buy_decision(&w, market, 0, dl);
    let id = publish_decision(&w, market, reg::TraceAction::Buy, &d, 1);
    // A different min_shares_out than the trace committed to.
    assert_eq!(
        try_buy_traced(
            &w,
            market,
            treasury::Outcome::Yes,
            TRADE,
            1,
            LIMIT_BUY_BPS,
            dl,
            id
        ),
        Err(treasury_err(treasury::Error::TraceDecisionMismatch))
    );
    // The failed call reverted the consumption with everything else.
    assert!(!w.registry.is_consumed(&id));
    assert!(try_buy_traced(
        &w,
        market,
        treasury::Outcome::Yes,
        TRADE,
        0,
        LIMIT_BUY_BPS,
        dl,
        id
    )
    .is_ok());
}

#[test]
fn failed_trade_does_not_burn_the_trace() {
    let w = traced_world(treasury::TracePolicy::Required, true);
    let market = w.signer_market;
    // A min_shares_out no trade can meet: the decision matches, the trade fails.
    let dl = deadline(&w);
    let impossible = i128::MAX / 2;
    let d = buy_decision(&w, market, impossible, dl);
    let id = publish_decision(&w, market, reg::TraceAction::Buy, &d, 1);
    assert!(try_buy_traced(
        &w,
        market,
        treasury::Outcome::Yes,
        TRADE,
        impossible,
        LIMIT_BUY_BPS,
        dl,
        id
    )
    .is_err());
    assert!(!w.registry.is_consumed(&id));
}

#[test]
fn stale_trace_is_trace_stale() {
    let w = traced_world(treasury::TracePolicy::Required, true);
    let market = w.signer_market;
    let dl = deadline(&w);
    let d = buy_decision(&w, market, 0, dl);
    let id = publish_decision(&w, market, reg::TraceAction::Buy, &d, 1);
    let seq = w.env.ledger().sequence();
    w.env.ledger().set_sequence_number(seq + MAX_AGE + 1);
    assert_eq!(
        try_buy_traced(
            &w,
            market,
            treasury::Outcome::Yes,
            TRADE,
            0,
            LIMIT_BUY_BPS,
            dl,
            id
        ),
        Err(treasury_err(treasury::Error::TraceStale))
    );
    assert!(!w.registry.is_consumed(&id));
}

#[test]
fn plain_trace_without_decision_is_refused() {
    let w = traced_world(treasury::TracePolicy::Required, true);
    let market = w.signer_market;
    let dl = deadline(&w);
    let args = (
        w.agent.clone(),
        market,
        reg::TraceAction::Buy,
        trace_hash(&w, 9),
        cid(&w),
    )
        .into_val(&w.env);
    mock(&w, &w.agent, &w.registry_id, "publish_trace", args);
    let id = w.registry.publish_trace(
        &w.agent,
        &market,
        &reg::TraceAction::Buy,
        &trace_hash(&w, 9),
        &cid(&w),
    );
    assert_eq!(
        try_buy_traced(
            &w,
            market,
            treasury::Outcome::Yes,
            TRADE,
            0,
            LIMIT_BUY_BPS,
            dl,
            id
        ),
        Err(treasury_err(treasury::Error::TraceDecisionMismatch))
    );
}

#[test]
fn trace_for_another_market_is_trace_mismatch() {
    let w = traced_world(treasury::TracePolicy::Required, true);
    let dl = deadline(&w);
    let d = buy_decision(&w, w.price_market, 0, dl);
    let id = publish_decision(&w, w.price_market, reg::TraceAction::Buy, &d, 1);
    assert_eq!(
        try_buy_traced(
            &w,
            w.signer_market,
            treasury::Outcome::Yes,
            TRADE,
            0,
            LIMIT_BUY_BPS,
            dl,
            id
        ),
        Err(treasury_err(treasury::Error::TraceMismatch))
    );
}
