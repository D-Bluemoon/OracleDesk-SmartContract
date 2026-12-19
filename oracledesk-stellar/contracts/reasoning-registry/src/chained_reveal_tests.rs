//! #506: the commit-reveal path cannot place traces outside a chained
//! agent's hash chain. Chain position is taken at reveal time.

use super::test_fixture::*;
use super::*;

fn zero(env: &Env) -> BytesN<32> {
    BytesN::from_array(env, &[0u8; 32])
}

fn try_reveal_chained(
    fx: &Fx,
    commit_id: u64,
    seed: u8,
    expected_seq: u64,
    prev: &BytesN<32>,
) -> Result<u64, Error> {
    match fx.client.try_reveal_chained_trace(
        &fx.agent,
        &commit_id,
        &hash(&fx.env, seed),
        &hash(&fx.env, seed.wrapping_add(100)),
        &cid(&fx.env),
        &expected_seq,
        prev,
    ) {
        Ok(Ok(id)) => Ok(id),
        Err(Ok(e)) => Err(e),
        other => panic!("unexpected reveal result: {other:?}"),
    }
}

/// Reveals into the chain at the current head.
fn reveal_at_head(fx: &Fx, commit_id: u64, seed: u8) -> u64 {
    let head = fx.client.agent_chain_head(&fx.agent);
    try_reveal_chained(fx, commit_id, seed, head.seq + 1, &head.head_hash).unwrap()
}

fn unrevealed(fx: &Fx, commit_id: u64) -> bool {
    !fx.client.get_trace_commit(&commit_id).unwrap().revealed
}

#[test]
fn chained_reveal_chained_agent_cannot_use_unchained_reveal() {
    let fx = setup();
    publish_chained(&fx, 1);
    let c = commit(&fx, 2, false);
    assert_eq!(try_reveal(&fx, c, 2), Err(Error::ChainedAgentMustChain));
    assert!(unrevealed(&fx, c));
}

#[test]
fn chained_reveal_chained_commit_refused_by_unchained_reveal_at_genesis() {
    let fx = setup();
    let c = commit(&fx, 1, true);
    assert!(fx.client.is_commit_chained(&c));
    assert_eq!(fx.client.agent_chain_head(&fx.agent).seq, 0);
    assert_eq!(try_reveal(&fx, c, 1), Err(Error::ChainedAgentMustChain));
    assert!(unrevealed(&fx, c));
}

#[test]
fn chained_reveal_extends_chain_like_publish_chained() {
    let fx = setup();
    let c = commit(&fx, 1, true);
    let id = try_reveal_chained(&fx, c, 1, 1, &zero(&fx.env)).unwrap();
    assert!(
        has_event(
            &fx,
            &TraceChained {
                agent: fx.agent.clone(),
                seq: 1,
                trace_id: id,
                prev_trace_hash: zero(&fx.env),
                trace_hash: hash(&fx.env, 1),
            }
        ),
        "TraceChained not emitted"
    );
    assert!(has_event(
        &fx,
        &TraceRevealed {
            commit_id: c,
            trace_id: id,
            agent: fx.agent.clone(),
        }
    ));
    let head = fx.client.agent_chain_head(&fx.agent);
    assert_eq!(head.seq, 1);
    assert_eq!(head.head_hash, hash(&fx.env, 1));
    assert_eq!(head.head_trace_id, Some(id));
    assert_eq!(fx.client.agent_chain_trace_at(&fx.agent, &1), id);
    assert_eq!(
        fx.client.get_trace_link(&id),
        Some(ChainLink {
            seq: 1,
            prev_trace_hash: zero(&fx.env),
        })
    );
    assert!(!unrevealed(&fx, c));
    // Revealing twice is refused.
    assert_eq!(
        try_reveal_chained(&fx, c, 1, 2, &hash(&fx.env, 1)),
        Err(Error::TraceAlreadyConsumed)
    );
}

#[test]
fn chained_reveal_head_mismatch_writes_nothing_and_is_retryable() {
    let fx = setup();
    publish_chained(&fx, 1);
    let c = commit(&fx, 2, true);
    let next_id = fx.client.trace_count();
    let traces = fx.client.agent_trace_count(&fx.agent);

    // Stale seq.
    assert_eq!(
        try_reveal_chained(&fx, c, 2, 1, &zero(&fx.env)),
        Err(Error::ChainHeadMismatch)
    );
    // Right seq, wrong prev hash.
    assert_eq!(
        try_reveal_chained(&fx, c, 2, 2, &hash(&fx.env, 9)),
        Err(Error::ChainHeadMismatch)
    );
    assert_eq!(fx.client.trace_count(), next_id);
    assert_eq!(fx.client.agent_trace_count(&fx.agent), traces);
    assert!(unrevealed(&fx, c));

    let id = try_reveal_chained(&fx, c, 2, 2, &hash(&fx.env, 1)).unwrap();
    assert_eq!(fx.client.agent_chain_trace_at(&fx.agent, &2), id);
}

#[test]
fn chained_reveal_reverse_order_reveals_both_land() {
    let fx = setup();
    let a = commit(&fx, 1, true);
    let b = commit(&fx, 2, true);
    let id_b = reveal_at_head(&fx, b, 2);
    let id_a = reveal_at_head(&fx, a, 1);
    assert_eq!(fx.client.agent_chain_trace_at(&fx.agent, &1), id_b);
    assert_eq!(fx.client.agent_chain_trace_at(&fx.agent, &2), id_a);
    assert_eq!(
        fx.client.get_trace_link(&id_a).unwrap().prev_trace_hash,
        hash(&fx.env, 2)
    );
}

#[test]
fn chained_reveal_direct_publish_between_commit_and_reveal() {
    let fx = setup();
    let c = commit(&fx, 1, true);
    publish_chained(&fx, 5);
    assert_eq!(
        try_reveal_chained(&fx, c, 1, 1, &zero(&fx.env)),
        Err(Error::ChainHeadMismatch)
    );
    let id = try_reveal_chained(&fx, c, 1, 2, &hash(&fx.env, 5)).unwrap();
    assert_eq!(fx.client.agent_chain_trace_at(&fx.agent, &2), id);
}

#[test]
fn chained_reveal_unchained_commit_at_genesis_keeps_genesis_head() {
    let fx = setup();
    let c = commit(&fx, 1, false);
    assert!(!fx.client.is_commit_chained(&c));
    try_reveal(&fx, c, 1).unwrap();
    let head = fx.client.agent_chain_head(&fx.agent);
    assert_eq!(head.seq, 0);
    assert_eq!(head.head_hash, zero(&fx.env));
}

#[test]
fn chained_reveal_pending_unchained_commit_after_chaining_starts() {
    let fx = setup();
    let c = commit(&fx, 1, false);
    publish_chained(&fx, 5);
    // The agent now keeps a chain: only the chained reveal is accepted.
    assert_eq!(try_reveal(&fx, c, 1), Err(Error::ChainedAgentMustChain));
    let id = reveal_at_head(&fx, c, 1);
    assert_eq!(fx.client.agent_chain_trace_at(&fx.agent, &2), id);
}

#[test]
fn chained_reveal_requires_active_agent() {
    let fx = setup();
    let chained = commit(&fx, 1, true);
    let plain = commit(&fx, 2, false);
    fx.client.retire_agent(&fx.agent);
    assert_eq!(
        try_reveal_chained(&fx, chained, 1, 1, &zero(&fx.env)),
        Err(Error::AgentNotActive)
    );
    assert_eq!(try_reveal(&fx, plain, 2), Err(Error::AgentNotActive));
    assert!(unrevealed(&fx, chained) && unrevealed(&fx, plain));
}

#[test]
fn chained_reveal_wrong_salt_or_agent_rejected() {
    let fx = setup();
    let c = commit(&fx, 1, true);
    // Wrong preimage.
    assert_eq!(
        try_reveal_chained(&fx, c, 2, 1, &zero(&fx.env)),
        Err(Error::TraceMismatch)
    );
    // Another agent cannot reveal this commit.
    let other = <Address as soroban_sdk::testutils::Address>::generate(&fx.env);
    fx.client.register_agent(&other);
    assert_eq!(
        fx.client.try_reveal_chained_trace(
            &other,
            &c,
            &hash(&fx.env, 1),
            &hash(&fx.env, 101),
            &cid(&fx.env),
            &1,
            &zero(&fx.env),
        ),
        Err(Ok(Error::TraceAgentMismatch))
    );
}

#[test]
fn chained_reveal_late_is_counted_and_marked() {
    let fx = setup();
    let c = commit(&fx, 1, true);
    let d = fx.client.get_trace_commit(&c).unwrap().reveal_deadline;
    set_time(&fx.env, d + 1);
    let id = reveal_at_head(&fx, c, 1);
    assert_eq!(fx.client.agent_missed_reveal_count(&fx.agent), 1);
    assert!(fx.client.is_trace_revealed_late(&id));
}

#[test]
fn chained_reveal_chain_stays_dense_across_mixed_paths() {
    let fx = setup();
    let c1 = commit(&fx, 1, true);
    publish_chained(&fx, 2);
    let c2 = commit(&fx, 3, false);
    reveal_at_head(&fx, c1, 1);
    publish_chained(&fx, 4);
    reveal_at_head(&fx, c2, 3);
    let head = fx.client.agent_chain_head(&fx.agent);
    assert_eq!(head.seq, 4);
    let mut prev = zero(&fx.env);
    for seq in 1..=head.seq {
        let id = fx.client.agent_chain_trace_at(&fx.agent, &seq);
        let link = fx.client.get_trace_link(&id).unwrap();
        assert_eq!(link.seq, seq);
        assert_eq!(link.prev_trace_hash, prev);
        prev = fx.client.get_trace(&id).trace_hash;
    }
    assert_eq!(prev, head.head_hash);
}
