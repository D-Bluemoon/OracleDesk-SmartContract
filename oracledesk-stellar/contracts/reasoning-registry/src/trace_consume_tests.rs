//! #504: trace validity is a consumption precondition (`check_consumable`),
//! shared with `trace_verdict` through `evaluate_trace`.
//!
//! `consume_trace_for` arrives with #502; it calls the same
//! `check_consumable`, so these cases cover both entrypoints' validity rules.

use super::test_fixture::*;
use super::*;
use soroban_sdk::testutils::Address as _;

fn consume(fx: &Fx, id: u64) -> Result<Trace, Error> {
    match fx.client.try_consume_trace(&fx.consumer, &id) {
        Ok(Ok(t)) => Ok(t),
        Err(Ok(e)) => Err(e),
        other => panic!("unexpected consume result: {other:?}"),
    }
}

fn verdict(fx: &Fx, id: u64, seed: u8) -> TraceVerdict {
    fx.client.trace_verdict(&id, &hash(&fx.env, seed))
}

/// Asserts the consumption fails with `err` and leaves the trace unconsumed.
fn assert_blocked(fx: &Fx, id: u64, err: Error) {
    assert_eq!(consume(fx, id), Err(err));
    assert!(
        !fx.client.is_consumed(&id),
        "a rejected consume must not mark the trace"
    );
}

#[test]
fn trace_consume_active_unflagged_trace_is_consumed() {
    let fx = setup();
    let id = publish(&fx, 1);
    assert_eq!(consume(&fx, id).unwrap().agent, fx.agent);
    assert!(fx.client.is_consumed(&id));
    assert_eq!(consume(&fx, id), Err(Error::TraceAlreadyConsumed));
    assert_eq!(verdict(&fx, id, 1), TraceVerdict::Valid);
}

#[test]
fn trace_consume_admin_flag_blocks_and_unflag_restores() {
    let fx = setup();
    let id = publish(&fx, 1);
    fx.client.flag_trace(&id, &sym(&fx.env, "fraud"));
    assert_blocked(&fx, id, Error::TraceFlagged);
    assert_eq!(
        verdict(&fx, id, 1),
        TraceVerdict::Flagged(sym(&fx.env, "fraud"))
    );

    // `unflag_trace` writes `active: false`; the key stays but must not block.
    fx.client.unflag_trace(&id, &sym(&fx.env, "cleared"));
    assert!(consume(&fx, id).is_ok());
    assert_eq!(verdict(&fx, id, 1), TraceVerdict::Valid);
}

#[test]
fn trace_consume_availability_flag_does_not_block() {
    let fx = setup();
    let id = publish(&fx, 1);
    fx.client.report_unavailable(&fx.reporter, &id);
    // The verdict still reports it, as before #504.
    assert_eq!(
        verdict(&fx, id, 1),
        TraceVerdict::Flagged(sym(&fx.env, AVAILABILITY_REASON))
    );
    assert!(consume(&fx, id).is_ok());
}

#[test]
fn trace_consume_admin_flag_with_unavail_reason_blocks() {
    let fx = setup();
    let id = publish(&fx, 1);
    // No `AvailabilityFlag` owner: an admin flag, whatever its reason.
    fx.client
        .flag_trace(&id, &sym(&fx.env, AVAILABILITY_REASON));
    assert_blocked(&fx, id, Error::TraceFlagged);
}

#[test]
fn trace_consume_revoked_at_or_before_publish_gives_agent_revoked() {
    let fx = setup();
    let id = publish(&fx, 1);
    // effective_from == published_at
    fx.client
        .revoke_agent(&fx.agent, &T0, &sym(&fx.env, "stolen"));
    assert_blocked(&fx, id, Error::TraceAgentRevoked);
    assert_eq!(verdict(&fx, id, 1), TraceVerdict::AgentRevokedAfter(T0));
}

#[test]
fn trace_consume_revoked_after_publish_gives_agent_not_active() {
    let fx = setup();
    let id = publish(&fx, 1);
    advance(&fx.env, 100);
    fx.client
        .revoke_agent(&fx.agent, &(T0 + 50), &sym(&fx.env, "stolen"));
    // Authentic pre-revocation trace, but the agent is not active now.
    assert_blocked(&fx, id, Error::AgentNotActive);
    assert_eq!(verdict(&fx, id, 1), TraceVerdict::Valid);
}

#[test]
fn trace_consume_retired_agent_blocks_until_reactivated() {
    let fx = setup();
    let id = publish(&fx, 1);
    fx.client.retire_agent(&fx.agent);
    assert_blocked(&fx, id, Error::AgentNotActive);
    assert_eq!(verdict(&fx, id, 1), TraceVerdict::Valid);
    fx.client.reactivate_agent(&fx.agent);
    assert!(consume(&fx, id).is_ok());
}

#[test]
fn trace_consume_missing_agent_record_fails_closed() {
    let fx = setup();
    let id = publish(&fx, 1);
    // An archived `Agent` entry reads as absent.
    fx.env.as_contract(&fx.client.address, || {
        fx.env
            .storage()
            .persistent()
            .remove(&DataKey::Agent(fx.agent.clone()))
    });
    assert_blocked(&fx, id, Error::AgentNotRegistered);
}

#[test]
fn trace_consume_compromised_key_blocks_only_traces_at_or_after_since() {
    let fx = setup();
    let (sk, pk) = add_key(&fx, 7);
    advance(&fx.env, 10);
    let early = publish_signed(&fx, &sk, &pk, 1); // published T0 + 10
    advance(&fx.env, 10);
    let late = publish_signed(&fx, &sk, &pk, 2); // published T0 + 20
    advance(&fx.env, 10);
    let unsigned = publish(&fx, 3);

    fx.client
        .revoke_signing_key(&fx.agent, &fx.agent, &pk, &(T0 + 20), &sym(&fx.env, "leak"));
    assert_blocked(&fx, late, Error::TraceKeyCompromised);
    assert_eq!(verdict(&fx, late, 2), TraceVerdict::KeyCompromised(T0 + 20));
    // compromised_since > published_at: still consumable.
    assert!(consume(&fx, early).is_ok());
    // Unsigned traces have no key to revoke.
    assert!(consume(&fx, unsigned).is_ok());

    // Moving `compromised_since` earlier taints `early` in the verdict, but a
    // consumed trace stays consumed (no re-validation after consumption).
    fx.client
        .revoke_signing_key(&fx.agent, &fx.agent, &pk, &(T0 + 10), &sym(&fx.env, "leak"));
    assert_eq!(
        verdict(&fx, early, 1),
        TraceVerdict::KeyCompromised(T0 + 10)
    );
    assert!(fx.client.is_consumed(&early));
}

#[test]
fn trace_consume_validity_is_checked_before_replay() {
    let fx = setup();
    let id = publish(&fx, 1);
    consume(&fx, id).unwrap();
    fx.client.flag_trace(&id, &sym(&fx.env, "fraud"));
    // Already consumed *and* flagged: validity wins, as specified.
    assert_eq!(consume(&fx, id), Err(Error::TraceFlagged));
    // Already-consumed traces stay consumed.
    assert!(fx.client.is_consumed(&id));
}

#[test]
fn trace_consume_precedence_matches_verdict() {
    let fx = setup();
    let (sk, pk) = add_key(&fx, 9);
    advance(&fx.env, 5);
    let id = publish_signed(&fx, &sk, &pk, 1);
    advance(&fx.env, 5);
    fx.client
        .revoke_signing_key(&fx.agent, &fx.agent, &pk, &(T0 + 5), &sym(&fx.env, "leak"));

    // An availability flag is skipped by the consume path, so the key
    // compromise behind it is still reported; the verdict shows the flag.
    fx.client.report_unavailable(&fx.reporter, &id);
    assert_blocked(&fx, id, Error::TraceKeyCompromised);
    assert_eq!(
        verdict(&fx, id, 1),
        TraceVerdict::Flagged(sym(&fx.env, AVAILABILITY_REASON))
    );

    // An admin flag outranks the key compromise on both paths.
    fx.client.flag_trace(&id, &sym(&fx.env, "fraud"));
    assert_blocked(&fx, id, Error::TraceFlagged);
    assert_eq!(
        verdict(&fx, id, 1),
        TraceVerdict::Flagged(sym(&fx.env, "fraud"))
    );

    // Agent revocation outranks key compromise, and both outrank inactivity.
    fx.client.unflag_trace(&id, &sym(&fx.env, "ok"));
    fx.client
        .revoke_agent(&fx.agent, &T0, &sym(&fx.env, "stolen"));
    assert_blocked(&fx, id, Error::TraceAgentRevoked);
    assert_eq!(
        verdict(&fx, id, 1),
        TraceVerdict::Flagged(sym(&fx.env, AVAILABILITY_REASON))
    );
}

#[test]
fn trace_consume_hash_mismatch_verdict_unchanged() {
    let fx = setup();
    let id = publish(&fx, 1);
    fx.client.flag_trace(&id, &sym(&fx.env, "fraud"));
    assert_eq!(verdict(&fx, id, 2), TraceVerdict::HashMismatch);
}

#[test]
fn trace_consume_unregistered_consumer_still_unauthorized() {
    let fx = setup();
    let id = publish(&fx, 1);
    fx.client.flag_trace(&id, &sym(&fx.env, "fraud"));
    let stranger = Address::generate(&fx.env);
    assert_eq!(
        fx.client.try_consume_trace(&stranger, &id),
        Err(Ok(Error::Unauthorized))
    );
}
