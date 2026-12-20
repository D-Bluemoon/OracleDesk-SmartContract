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

// ── #502: decision-bearing publishes and `consume_trace_for` ─────────────────
//
// Decision traces are trade-shaped (`Buy`/`Sell`/`CreateMarket`), so these
// cases need a live market: a native market-core and resolver, as in
// `action_state_tests`.

mod decision {
    use super::super::*;
    use soroban_sdk::testutils::{storage::Persistent as _, Address as _, Events as _, Ledger as _};

    const SEED: i128 = 100 * 10_000_000;
    const MAX_AGE: u32 = 120;

    pub(super) struct Dx {
        pub env: Env,
        pub client: ReasoningRegistryClient<'static>,
        pub agent: Address,
        pub consumer: Address,
        /// Two open markets.
        pub m1: u64,
        pub m2: u64,
    }

    pub(super) fn setup() -> Dx {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(1_000);
        env.ledger().set_sequence_number(500);
        let admin = Address::generate(&env);
        let agent = Address::generate(&env);
        let consumer = Address::generate(&env);
        let collateral = env.register_stellar_asset_contract_v2(admin.clone());
        soroban_sdk::token::StellarAssetClient::new(&env, &collateral.address())
            .mint(&agent, &(10 * SEED));
        let resolver_id = Address::generate(&env);
        let core_id = env.register(
            market_core::MarketCore,
            (
                admin.clone(),
                collateral.address(),
                Address::generate(&env),
                resolver_id.clone(),
                100u32,
                10_000u32,
            ),
        );
        env.register_at(
            &resolver_id,
            resolver::Resolver,
            (admin.clone(), core_id.clone()),
        );
        let core = market_core::Client::new(&env, &core_id);
        let close = env.ledger().timestamp() + 10_000;
        let create = |q: u8| {
            core.create_market(
                &agent,
                &BytesN::from_array(&env, &[q; 32]),
                &BytesN::from_array(&env, &[q.wrapping_add(100); 32]),
                &String::from_str(&env, "ipfs://m"),
                &market_core::Category::Crypto,
                &close,
                &SEED,
                &5000u32,
            )
        };
        let m1 = create(1);
        let m2 = create(2);
        let id = env.register(
            ReasoningRegistry,
            ReasoningRegistryArgs::__constructor(&admin, &core_id),
        );
        let client = ReasoningRegistryClient::new(&env, &id);
        client.register_agent(&agent);
        client.register_consumer(&consumer);
        Dx {
            env,
            client,
            agent,
            consumer,
            m1,
            m2,
        }
    }

    pub(super) fn h(env: &Env, seed: u8) -> BytesN<32> {
        BytesN::from_array(env, &[seed; 32])
    }

    fn cid(env: &Env) -> String {
        String::from_str(env, "ipfs://decision")
    }

    pub(super) fn publish_decision(dx: &Dx, market: u64, action: TraceAction, seed: u8) -> u64 {
        dx.client.publish_decision_trace(
            &dx.agent,
            &market,
            &action,
            &h(&dx.env, seed),
            &cid(&dx.env),
            &h(&dx.env, seed.wrapping_add(50)),
        )
    }

    fn consume_for(
        dx: &Dx,
        id: u64,
        agent: &Address,
        market: u64,
        action: TraceAction,
        max_age: u32,
    ) -> Result<TraceConsumeInfo, Error> {
        match dx
            .client
            .try_consume_trace_for(&dx.consumer, &id, agent, &market, &action, &max_age)
        {
            Ok(Ok(info)) => Ok(info),
            Err(Ok(e)) => Err(e),
            other => panic!("unexpected consume_trace_for result: {other:?}"),
        }
    }

    fn decision_of(dx: &Dx, id: u64) -> Option<BytesN<32>> {
        dx.env.as_contract(&dx.client.address, || {
            dx.env
                .storage()
                .persistent()
                .get(&DataKey::TraceDecision(id))
        })
    }

    fn ttl_of(dx: &Dx, key: &DataKey) -> u32 {
        dx.env
            .as_contract(&dx.client.address, || dx.env.storage().persistent().get_ttl(key))
    }

    #[test]
    fn trace_consume_decision_publish_stores_decision_with_trace_target() {
        let dx = setup();
        let id = publish_decision(&dx, dx.m1, TraceAction::Buy, 1);
        let trace = dx.client.get_trace(&id);
        assert_eq!(trace.agent, dx.agent);
        assert_eq!(trace.market_id, dx.m1);
        assert_eq!(trace.action, TraceAction::Buy);
        assert_eq!(decision_of(&dx, id), Some(h(&dx.env, 51)));
        // The decision follows the trace's audit retention target (#329).
        assert_eq!(
            ttl_of(&dx, &DataKey::TraceDecision(id)),
            ttl_of(&dx, &DataKey::Trace(id))
        );
        // A plain publish writes no decision.
        let plain = dx.client.publish_trace(
            &dx.agent,
            &dx.m1,
            &TraceAction::Buy,
            &h(&dx.env, 2),
            &cid(&dx.env),
        );
        assert_eq!(decision_of(&dx, plain), None);
    }

    #[test]
    fn trace_consume_decision_publish_rejects_non_trade_actions() {
        let dx = setup();
        for action in [
            TraceAction::Skip,
            TraceAction::ProposeMarket,
            TraceAction::Other(Symbol::new(&dx.env, "hedge")),
        ] {
            assert_eq!(
                dx.client.try_publish_decision_trace(
                    &dx.agent,
                    &dx.m1,
                    &action,
                    &h(&dx.env, 1),
                    &cid(&dx.env),
                    &h(&dx.env, 2),
                ),
                Err(Ok(Error::DecisionActionUnsupported))
            );
        }
        assert_eq!(Error::DecisionActionUnsupported as u32, 3060);
    }

    #[test]
    fn trace_consume_chained_agent_must_use_chained_decision_publish() {
        let dx = setup();
        let head = dx.client.agent_chain_head(&dx.agent);
        let id = dx.client.publish_chained_decision_trace(
            &dx.agent,
            &dx.m1,
            &TraceAction::Sell,
            &h(&dx.env, 3),
            &cid(&dx.env),
            &(head.seq + 1),
            &head.head_hash,
            &h(&dx.env, 4),
        );
        let after = dx.client.agent_chain_head(&dx.agent);
        assert_eq!(after.seq, head.seq + 1);
        assert_eq!(after.head_trace_id, Some(id));
        assert_eq!(decision_of(&dx, id), Some(h(&dx.env, 4)));
        // Now chained: the unchained decision publish is refused.
        assert_eq!(
            dx.client.try_publish_decision_trace(
                &dx.agent,
                &dx.m1,
                &TraceAction::Buy,
                &h(&dx.env, 5),
                &cid(&dx.env),
                &h(&dx.env, 6),
            ),
            Err(Ok(Error::ChainedAgentMustChain))
        );
    }

    #[test]
    fn trace_consume_for_happy_path_returns_decision_once() {
        let dx = setup();
        let id = publish_decision(&dx, dx.m1, TraceAction::Buy, 7);
        let info = consume_for(&dx, id, &dx.agent, dx.m1, TraceAction::Buy, MAX_AGE).unwrap();
        assert_eq!(
            info,
            TraceConsumeInfo {
                decision: Some(h(&dx.env, 57)),
                ledger: 500,
            }
        );
        let expected = soroban_sdk::Event::to_xdr(
            &TraceConsumed {
                trace_id: id,
                consumer: dx.consumer.clone(),
            },
            &dx.env,
            &dx.client.address,
        );
        assert!(dx
            .env
            .events()
            .all()
            .filter_by_contract(&dx.client.address)
            .events()
            .contains(&expected));
        assert!(dx.client.is_consumed(&id));

        // Replay through either entrypoint fails.
        assert_eq!(
            consume_for(&dx, id, &dx.agent, dx.m1, TraceAction::Buy, MAX_AGE),
            Err(Error::TraceAlreadyConsumed)
        );
        assert_eq!(
            dx.client.try_consume_trace(&dx.consumer, &id),
            Err(Ok(Error::TraceAlreadyConsumed))
        );
    }

    #[test]
    fn trace_consume_for_identity_mismatches() {
        let dx = setup();
        let id = publish_decision(&dx, dx.m1, TraceAction::Buy, 8);
        let stranger = Address::generate(&dx.env);
        assert_eq!(
            consume_for(&dx, id, &stranger, dx.m1, TraceAction::Buy, MAX_AGE),
            Err(Error::TraceAgentMismatch)
        );
        assert_eq!(
            consume_for(&dx, id, &dx.agent, dx.m2, TraceAction::Buy, MAX_AGE),
            Err(Error::TraceMismatch)
        );
        assert_eq!(
            consume_for(&dx, id, &dx.agent, dx.m1, TraceAction::Sell, MAX_AGE),
            Err(Error::TraceMismatch)
        );
        assert!(!dx.client.is_consumed(&id), "a rejected consume marks nothing");

        // Identity is checked before replay: a consumed trace presented for
        // the wrong market still reports the mismatch.
        consume_for(&dx, id, &dx.agent, dx.m1, TraceAction::Buy, MAX_AGE).unwrap();
        assert_eq!(
            consume_for(&dx, id, &dx.agent, dx.m2, TraceAction::Buy, MAX_AGE),
            Err(Error::TraceMismatch)
        );
    }

    #[test]
    fn trace_consume_for_age_is_measured_in_ledgers() {
        let dx = setup();
        // Same ledger: age 0 passes even with max_age_ledgers = 0 (#503).
        let same = publish_decision(&dx, dx.m1, TraceAction::Buy, 9);
        assert!(consume_for(&dx, same, &dx.agent, dx.m1, TraceAction::Buy, 0).is_ok());

        let id = publish_decision(&dx, dx.m1, TraceAction::Buy, 10);
        dx.env.ledger().set_sequence_number(500 + MAX_AGE);
        // Exactly at the bound is still fresh.
        let at_bound = publish_decision(&dx, dx.m1, TraceAction::Buy, 11);
        dx.env.ledger().set_sequence_number(500 + 2 * MAX_AGE);
        assert!(consume_for(&dx, at_bound, &dx.agent, dx.m1, TraceAction::Buy, MAX_AGE).is_ok());
        assert_eq!(
            consume_for(&dx, id, &dx.agent, dx.m1, TraceAction::Buy, MAX_AGE),
            Err(Error::TraceTooOld)
        );
        assert!(!dx.client.is_consumed(&id));
    }

    #[test]
    fn trace_consume_for_trace_without_ledger_fails_closed() {
        let dx = setup();
        let id = publish_decision(&dx, dx.m1, TraceAction::Buy, 12);
        // A trace written before `TraceLedger` existed.
        dx.env.as_contract(&dx.client.address, || {
            dx.env
                .storage()
                .persistent()
                .remove(&DataKey::TraceLedger(id));
        });
        assert_eq!(
            consume_for(&dx, id, &dx.agent, dx.m1, TraceAction::Buy, u32::MAX),
            Err(Error::TraceTooOld)
        );
    }

    #[test]
    fn trace_consume_for_requires_a_decision() {
        let dx = setup();
        let id = dx.client.publish_trace(
            &dx.agent,
            &dx.m1,
            &TraceAction::Buy,
            &h(&dx.env, 13),
            &cid(&dx.env),
        );
        assert_eq!(
            consume_for(&dx, id, &dx.agent, dx.m1, TraceAction::Buy, MAX_AGE),
            Err(Error::TraceDecisionMissing)
        );
        // The plain path still consumes it.
        assert!(dx.client.try_consume_trace(&dx.consumer, &id).is_ok());
    }

    #[test]
    fn trace_consume_for_unregistered_consumer_is_unauthorized() {
        let dx = setup();
        let id = publish_decision(&dx, dx.m1, TraceAction::Buy, 14);
        let rogue = Address::generate(&dx.env);
        assert_eq!(
            dx.client.try_consume_trace_for(
                &rogue,
                &id,
                &dx.agent,
                &dx.m1,
                &TraceAction::Buy,
                &MAX_AGE
            ),
            Err(Ok(Error::Unauthorized))
        );
        assert!(!dx.client.is_consumed(&id));
    }

    #[test]
    fn trace_consume_for_respects_validity_checks() {
        let dx = setup();
        let id = publish_decision(&dx, dx.m1, TraceAction::Buy, 15);
        dx.client.flag_trace(&id, &Symbol::new(&dx.env, "fraud"));
        assert_eq!(
            consume_for(&dx, id, &dx.agent, dx.m1, TraceAction::Buy, MAX_AGE),
            Err(Error::TraceFlagged)
        );
    }
}
