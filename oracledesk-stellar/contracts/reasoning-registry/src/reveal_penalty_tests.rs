//! #505: missed reveals are counted without the agent's cooperation, each
//! commit at most once, and past the admin limit the agent can neither commit
//! nor have its traces consumed.

use super::test_fixture::*;
use super::*;
use soroban_sdk::testutils::Address as _;

fn mark(fx: &Fx, commit_id: u64) -> Result<u64, Error> {
    match fx.client.try_mark_reveal_missed(&commit_id) {
        Ok(Ok(n)) => Ok(n),
        Err(Ok(e)) => Err(e),
        other => panic!("unexpected mark result: {other:?}"),
    }
}

fn missed(fx: &Fx) -> u64 {
    fx.client.agent_missed_reveal_count(&fx.agent)
}

fn deadline(fx: &Fx, commit_id: u64) -> u64 {
    fx.client
        .get_trace_commit(&commit_id)
        .unwrap()
        .reveal_deadline
}

fn past_deadline(fx: &Fx, commit_id: u64) {
    set_time(&fx.env, deadline(fx, commit_id) + 1);
}

/// Makes `n` commits and lets every deadline pass, marking each one.
fn miss_n(fx: &Fx, n: u8) {
    for i in 0..n {
        let id = commit(fx, 50 + i, false);
        past_deadline(fx, id);
        mark(fx, id).unwrap();
    }
}

#[test]
fn reveal_penalty_mark_only_after_deadline() {
    let fx = setup();
    let id = commit(&fx, 1, false);
    assert_eq!(mark(&fx, id), Err(Error::RevealWindowOpen));
    // `now == reveal_deadline` is still on time, as in `reveal_trace`.
    set_time(&fx.env, deadline(&fx, id));
    assert_eq!(mark(&fx, id), Err(Error::RevealWindowOpen));

    set_time(&fx.env, deadline(&fx, id) + 1);
    assert_eq!(mark(&fx, id), Ok(1));
    let ev = RevealDeadlineMissed {
        commit_id: id,
        agent: fx.agent.clone(),
        missed_total: 1,
    };
    assert!(has_event(&fx, &ev), "RevealDeadlineMissed not emitted");
    assert_eq!(missed(&fx), 1);
}

#[test]
fn reveal_penalty_second_mark_fails() {
    let fx = setup();
    let id = commit(&fx, 1, false);
    past_deadline(&fx, id);
    mark(&fx, id).unwrap();
    assert_eq!(mark(&fx, id), Err(Error::AlreadyMarkedMissed));
    assert_eq!(missed(&fx), 1);
}

#[test]
fn reveal_penalty_mark_then_late_reveal_counts_once() {
    let fx = setup();
    let id = commit(&fx, 1, false);
    past_deadline(&fx, id);
    mark(&fx, id).unwrap();
    let trace_id = try_reveal(&fx, id, 1).unwrap();
    assert_eq!(missed(&fx), 1);
    assert!(fx.client.is_trace_revealed_late(&trace_id));
}

#[test]
fn reveal_penalty_late_reveal_then_mark_fails() {
    let fx = setup();
    let id = commit(&fx, 1, false);
    past_deadline(&fx, id);
    let trace_id = try_reveal(&fx, id, 1).unwrap();
    assert_eq!(missed(&fx), 1);
    assert!(fx.client.is_trace_revealed_late(&trace_id));
    assert_eq!(mark(&fx, id), Err(Error::TraceAlreadyConsumed));
    assert_eq!(missed(&fx), 1);
}

#[test]
fn reveal_penalty_on_time_reveal_is_clean() {
    let fx = setup();
    let id = commit(&fx, 1, false);
    set_time(&fx.env, deadline(&fx, id)); // boundary is on time
    let trace_id = try_reveal(&fx, id, 1).unwrap();
    assert!(!fx.client.is_trace_revealed_late(&trace_id));
    assert_eq!(missed(&fx), 0);
    assert!(fx.client.try_consume_trace(&fx.consumer, &trace_id).is_ok());
}

#[test]
fn reveal_penalty_late_revealed_trace_never_consumable() {
    let fx = setup();
    let id = commit(&fx, 1, false);
    past_deadline(&fx, id);
    let trace_id = try_reveal(&fx, id, 1).unwrap();
    assert_eq!(
        fx.client.try_consume_trace(&fx.consumer, &trace_id),
        Err(Ok(Error::TraceRevealedLate))
    );
    assert!(!fx.client.is_consumed(&trace_id));
    // The verdict keeps its existing variants (no new TraceVerdict).
    assert_eq!(
        fx.client.trace_verdict(&trace_id, &hash(&fx.env, 1)),
        TraceVerdict::Valid
    );
}

#[test]
fn reveal_penalty_limit_blocks_commits_and_consumption_not_publishes() {
    let fx = setup();
    let on_time = publish(&fx, 1);
    assert_eq!(fx.client.missed_reveal_limit(), DEFAULT_MISSED_REVEAL_LIMIT);
    miss_n(&fx, 3);
    assert_eq!(missed(&fx), 3);

    let c = commitment(&fx.env, &hash(&fx.env, 9), &hash(&fx.env, 109));
    assert_eq!(
        fx.client
            .try_commit_trace(&fx.agent, &NO_MARKET, &TraceAction::ProposeMarket, &c, &0),
        Err(Ok(Error::RevealPenaltyActive))
    );
    assert_eq!(
        fx.client.try_commit_chained_trace(
            &fx.agent,
            &NO_MARKET,
            &TraceAction::ProposeMarket,
            &c,
            &0
        ),
        Err(Ok(Error::RevealPenaltyActive))
    );
    assert_eq!(
        fx.client.try_consume_trace(&fx.consumer, &on_time),
        Err(Ok(Error::RevealPenaltyActive))
    );
    // Direct publishes stay open so the audit log can be completed.
    let fresh = publish(&fx, 2);
    assert_eq!(
        fx.client.try_consume_trace(&fx.consumer, &fresh),
        Err(Ok(Error::RevealPenaltyActive))
    );
}

#[test]
fn reveal_penalty_limit_zero_disables() {
    let fx = setup();
    let trace_id = publish(&fx, 1);
    miss_n(&fx, 3);
    fx.client.set_missed_reveal_limit(&0);
    assert_eq!(fx.client.missed_reveal_limit(), 0);
    assert!(fx.client.try_consume_trace(&fx.consumer, &trace_id).is_ok());
    commit(&fx, 9, false);
}

#[test]
fn reveal_penalty_lowering_limit_penalises_immediately() {
    let fx = setup();
    let trace_id = publish(&fx, 1);
    miss_n(&fx, 1);
    assert!(fx.client.try_consume_trace(&fx.consumer, &trace_id).is_ok());
    let other = publish(&fx, 2);
    fx.client.set_missed_reveal_limit(&1);
    assert_eq!(
        fx.client.try_consume_trace(&fx.consumer, &other),
        Err(Ok(Error::RevealPenaltyActive))
    );
}

#[test]
fn reveal_penalty_forgive_lowers_only_and_is_admin_only() {
    let fx = setup();
    let trace_id = publish(&fx, 1);
    miss_n(&fx, 3);
    assert_eq!(
        fx.client.try_forgive_missed_reveals(&fx.agent, &4),
        Err(Ok(Error::LimitExceeded))
    );
    fx.client.forgive_missed_reveals(&fx.agent, &1);
    let ev = MissedRevealsForgiven {
        agent: fx.agent.clone(),
        from: 3,
        to: 1,
    };
    assert!(has_event(&fx, &ev), "MissedRevealsForgiven not emitted");
    assert_eq!(missed(&fx), 1);
    assert!(fx.client.try_consume_trace(&fx.consumer, &trace_id).is_ok());
    commit(&fx, 9, false);

    // Without the admin's signature the call fails.
    fx.env.set_auths(&[]);
    assert!(fx.client.try_forgive_missed_reveals(&fx.agent, &0).is_err());
    assert!(fx.client.try_set_missed_reveal_limit(&5).is_err());
    assert_eq!(missed(&fx), 1);
}

#[test]
fn reveal_penalty_mark_rejects_trace_ids_and_unknown_ids() {
    let fx = setup();
    let trace_id = publish(&fx, 1);
    assert_eq!(mark(&fx, trace_id), Err(Error::TraceNotFound));
    assert_eq!(mark(&fx, 999), Err(Error::TraceNotFound));
}

#[test]
fn reveal_penalty_mark_is_permissionless() {
    let fx = setup();
    let id = commit(&fx, 1, false);
    past_deadline(&fx, id);
    fx.env.set_auths(&[]);
    assert_eq!(mark(&fx, id), Ok(1));
    assert!(fx.env.auths().is_empty());
}

#[test]
fn reveal_penalty_retired_agent_commits_can_be_marked_and_count_persists() {
    let fx = setup();
    let id = commit(&fx, 1, false);
    fx.client.retire_agent(&fx.agent);
    past_deadline(&fx, id);
    assert_eq!(mark(&fx, id), Ok(1));
    fx.client.reactivate_agent(&fx.agent);
    assert_eq!(missed(&fx), 1);
}

#[test]
fn reveal_penalty_reveal_deadline_is_capped() {
    let fx = setup();
    let c = commitment(&fx.env, &hash(&fx.env, 1), &hash(&fx.env, 101));
    assert_eq!(
        fx.client.try_commit_trace(
            &fx.agent,
            &NO_MARKET,
            &TraceAction::ProposeMarket,
            &c,
            &(MAX_REVEAL_DEADLINE_SECS + 1)
        ),
        Err(Ok(Error::LimitExceeded))
    );
    fx.client.commit_trace(
        &fx.agent,
        &NO_MARKET,
        &TraceAction::ProposeMarket,
        &c,
        &MAX_REVEAL_DEADLINE_SECS,
    );
}

#[test]
fn reveal_penalty_other_agents_unaffected() {
    let fx = setup();
    let other = Address::generate(&fx.env);
    fx.client.register_agent(&other);
    let theirs = fx.client.publish_trace(
        &other,
        &NO_MARKET,
        &TraceAction::ProposeMarket,
        &hash(&fx.env, 77),
        &cid(&fx.env),
    );
    miss_n(&fx, 3);
    assert!(fx.client.try_consume_trace(&fx.consumer, &theirs).is_ok());
}
