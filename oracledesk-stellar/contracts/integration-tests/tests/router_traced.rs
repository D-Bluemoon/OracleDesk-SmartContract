//! #503: the router's agent trade path publishes a decision-bearing trace
//! first, then trades through the treasury's traced entrypoint, so it works
//! under every `TracePolicy`, `Required` included. Real wasm for market-core,
//! resolver, treasury and registry; the router is the native contract.
//! Every auth is a targeted mock; this crate never uses `mock_all_auths`.

mod trace_support;

use integration_tests::{market_core, reasoning_registry as reg, router, treasury, world::World};
use soroban_sdk::{
    testutils::{AuthorizedFunction, Ledger as _, MockAuth, MockAuthInvoke},
    BytesN, IntoVal, Symbol, Val, Vec,
};
use trace_support::*;

fn trace_args(
    w: &World,
    action: router::TraceAction,
    chained: bool,
    signed: bool,
) -> router::TraceArgs {
    let head = w.registry.agent_chain_head(&w.agent);
    router::TraceArgs {
        action,
        trace_hash: trace_hash(w, 7),
        ipfs_cid: cid(w),
        chained,
        chain_expected_seq: head.seq + 1,
        chain_prev_trace_hash: head.head_hash,
        signed,
        signing_key: BytesN::from_array(&w.env, &[1u8; 32]),
        signature: BytesN::from_array(&w.env, &[2u8; 64]),
    }
}

fn bounds(w: &World, side: &router::Side, amount: i128, limit_shares: i128) -> router::TradeBounds {
    router::TradeBounds {
        amount,
        limit_shares,
        limit_price_bps: match side {
            router::Side::Buy => LIMIT_BUY_BPS,
            router::Side::Sell => LIMIT_SELL_BPS,
        },
        deadline: deadline(w),
    }
}

fn outcome_tag(o: &market_core::Outcome) -> u32 {
    match o {
        market_core::Outcome::Yes => 0,
        market_core::Outcome::No => 1,
    }
}

fn to_treasury(o: &market_core::Outcome) -> treasury::Outcome {
    match o {
        market_core::Outcome::Yes => treasury::Outcome::Yes,
        market_core::Outcome::No => treasury::Outcome::No,
    }
}

struct Call {
    market: u64,
    outcome: market_core::Outcome,
    side: router::Side,
    bounds: router::TradeBounds,
    trace: router::TraceArgs,
}

impl Call {
    fn router_args(&self, w: &World) -> Vec<Val> {
        (
            w.treasury_id.clone(),
            w.agent.clone(),
            self.market,
            self.outcome.clone(),
            self.side,
            self.bounds.clone(),
            self.trace.clone(),
        )
            .into_val(&w.env)
    }

    fn decision(&self, w: &World) -> BytesN<32> {
        let tag = match self.side {
            router::Side::Buy => 2,
            router::Side::Sell => 3,
        };
        decision(
            &w.env,
            self.market,
            tag,
            outcome_tag(&self.outcome),
            self.bounds.amount,
            self.bounds.limit_shares,
            self.bounds.limit_price_bps,
            self.bounds.deadline,
        )
    }

    /// The agent's signature: the router root and exactly the two children
    /// that need the agent (the registry publish and the treasury trade).
    fn mock_trace_first(&self, w: &World) {
        let trace_id = w.registry.trace_count();
        let mut publish_args: Vec<Val> = (
            w.agent.clone(),
            self.market,
            self.trace.action.clone(),
            self.trace.trace_hash.clone(),
            self.trace.ipfs_cid.clone(),
        )
            .into_val(&w.env);
        let publish_fn = if self.trace.chained {
            publish_args.push_back(self.trace.chain_expected_seq.into_val(&w.env));
            publish_args.push_back(self.trace.chain_prev_trace_hash.clone().into_val(&w.env));
            "publish_chained_decision_trace"
        } else {
            "publish_decision_trace"
        };
        publish_args.push_back(self.decision(w).into_val(&w.env));
        let trade_fn = match self.side {
            router::Side::Buy => "agent_buy_traced",
            router::Side::Sell => "agent_sell_traced",
        };
        let trade_args: Vec<Val> = (
            w.agent.clone(),
            self.market,
            to_treasury(&self.outcome),
            self.bounds.amount,
            self.bounds.limit_shares,
            self.bounds.limit_price_bps,
            self.bounds.deadline,
            trace_id,
        )
            .into_val(&w.env);
        let subs = [
            MockAuthInvoke {
                contract: &w.registry_id,
                fn_name: publish_fn,
                args: publish_args,
                sub_invokes: &[],
            },
            MockAuthInvoke {
                contract: &w.treasury_id,
                fn_name: trade_fn,
                args: trade_args,
                sub_invokes: &[],
            },
        ];
        w.env.set_auths(&[]);
        w.env.mock_auths(&[MockAuth {
            address: &w.agent,
            invoke: &MockAuthInvoke {
                contract: &w.router_id,
                fn_name: "agent_trade_and_publish_trace",
                args: self.router_args(w),
                sub_invokes: &subs,
            },
        }]);
    }

    /// Only the router root, for calls refused before any sub-invocation.
    fn mock_root_only(&self, w: &World) {
        w.env.set_auths(&[]);
        w.env.mock_auths(&[MockAuth {
            address: &w.agent,
            invoke: &MockAuthInvoke {
                contract: &w.router_id,
                fn_name: "agent_trade_and_publish_trace",
                args: self.router_args(w),
                sub_invokes: &[],
            },
        }]);
    }

    fn invoke(&self, w: &World) -> Result<router::TradeTraceResult, soroban_sdk::Error> {
        let r = w
            .env
            .try_invoke_contract::<router::TradeTraceResult, soroban_sdk::Error>(
                &w.router_id,
                &Symbol::new(&w.env, "agent_trade_and_publish_trace"),
                self.router_args(w),
            );
        match r {
            Ok(Ok(v)) => Ok(v),
            Err(Ok(e)) => Err(e),
            other => panic!("router call: {other:?}"),
        }
    }
}

fn buy(w: &World, chained: bool) -> Call {
    let side = router::Side::Buy;
    Call {
        market: w.signer_market,
        outcome: market_core::Outcome::Yes,
        bounds: bounds(w, &side, TRADE, 0),
        side,
        trace: trace_args(w, router::TraceAction::Buy, chained, false),
    }
}

fn router_err(e: router::Error) -> soroban_sdk::Error {
    soroban_sdk::Error::from_contract_error(e as u32)
}

fn trace_decision(w: &World, id: u64) -> Option<BytesN<32>> {
    w.env.as_contract(&w.registry_id, || {
        w.env
            .storage()
            .persistent()
            .get(&::reasoning_registry::DataKey::TraceDecision(id))
    })
}

#[test]
fn required_unchained_buy_publishes_then_consumes() {
    let w = traced_world(treasury::TracePolicy::Required, true);
    let call = buy(&w, false);
    let expected_id = w.registry.trace_count();
    call.mock_trace_first(&w);
    let r = call.invoke(&w).expect("router buy under Required");
    // Read before any other call: `auths()` covers the last invocation only.
    let auths = w.env.auths();
    assert!(r.shares > 0);
    assert_eq!(r.trace_id, expected_id);
    assert_eq!(r.chain_seq, None);
    assert!(w.registry.is_consumed(&r.trace_id));
    // The trace commits to exactly these bounds.
    assert_eq!(trace_decision(&w, r.trace_id), Some(call.decision(&w)));

    // Auth tree: the agent's root and exactly the two children.
    assert_eq!(auths.len(), 1);
    let (who, root) = &auths[0];
    assert_eq!(who, &w.agent);
    let name = |f: &AuthorizedFunction| match f {
        AuthorizedFunction::Contract((addr, sym, _)) => (addr.clone(), sym.clone()),
        other => panic!("unexpected {other:?}"),
    };
    assert_eq!(
        name(&root.function),
        (
            w.router_id.clone(),
            Symbol::new(&w.env, "agent_trade_and_publish_trace")
        )
    );
    let children: std::vec::Vec<_> = root
        .sub_invocations
        .iter()
        .map(|s| name(&s.function))
        .collect();
    assert_eq!(
        children,
        std::vec![
            (
                w.registry_id.clone(),
                Symbol::new(&w.env, "publish_decision_trace")
            ),
            (
                w.treasury_id.clone(),
                Symbol::new(&w.env, "agent_buy_traced")
            ),
        ]
    );

    // Replaying the returned trace directly is refused by the treasury.
    let dl = call.bounds.deadline;
    assert_eq!(
        try_buy_traced(
            &w,
            w.signer_market,
            treasury::Outcome::Yes,
            TRADE,
            0,
            LIMIT_BUY_BPS,
            dl,
            r.trace_id
        ),
        Err(treasury_err(treasury::Error::TraceConsumed))
    );
}

#[test]
fn required_chained_sell_advances_the_chain() {
    let w = traced_world(treasury::TracePolicy::Required, true);
    // Open a position first (chained buy), then sell part of it.
    let b = buy(&w, true);
    b.mock_trace_first(&w);
    let bought = b.invoke(&w).expect("chained buy");
    assert_eq!(bought.chain_seq, Some(1));

    let side = router::Side::Sell;
    let sell = Call {
        market: w.signer_market,
        outcome: market_core::Outcome::Yes,
        bounds: bounds(&w, &side, TRADE / 4, bought.shares),
        side,
        trace: trace_args(&w, router::TraceAction::Sell, true, false),
    };
    let before = w.registry.agent_chain_head(&w.agent).seq;
    sell.mock_trace_first(&w);
    let r = sell.invoke(&w).expect("chained sell");
    assert!(r.shares > 0);
    assert_eq!(r.chain_seq, Some(before + 1));
    assert_eq!(w.registry.agent_chain_head(&w.agent).seq, before + 1);
    assert!(w.registry.is_consumed(&r.trace_id));
}

#[test]
fn optional_and_off_policies_also_trade_and_consume() {
    for policy in [treasury::TracePolicy::Optional, treasury::TracePolicy::Off] {
        let w = traced_world(policy.clone(), true);
        let call = buy(&w, false);
        call.mock_trace_first(&w);
        let r = call
            .invoke(&w)
            .unwrap_or_else(|e| panic!("{policy:?}: {e:?}"));
        assert!(r.shares > 0);
        assert!(w.registry.is_consumed(&r.trace_id), "{policy:?}");
    }
}

#[test]
fn off_without_treasury_registry_still_trades() {
    let w = traced_world(treasury::TracePolicy::Off, false);
    let call = buy(&w, false);
    call.mock_trace_first(&w);
    let r = call.invoke(&w).expect("Off, no treasury registry");
    assert!(r.shares > 0);
    // Nothing consumes it: the treasury has no registry to consume against.
    assert!(!w.registry.is_consumed(&r.trace_id));
    assert!(trace_decision(&w, r.trace_id).is_some());
}

#[test]
fn failed_trade_leaves_no_trace_and_no_chain_change() {
    let w = traced_world(treasury::TracePolicy::Required, true);
    let side = router::Side::Buy;
    let call = Call {
        market: w.signer_market,
        outcome: market_core::Outcome::Yes,
        // No trade can deliver this many shares.
        bounds: bounds(&w, &side, TRADE, i128::MAX / 2),
        side,
        trace: trace_args(&w, router::TraceAction::Buy, true, false),
    };
    let count = w.registry.trace_count();
    let head = w.registry.agent_chain_head(&w.agent);
    call.mock_trace_first(&w);
    assert!(call.invoke(&w).is_err());
    assert_eq!(w.registry.trace_count(), count);
    assert_eq!(w.registry.agent_chain_head(&w.agent), head);
}

#[test]
fn signed_trace_under_required_is_refused_before_any_write() {
    let w = traced_world(treasury::TracePolicy::Required, true);
    let side = router::Side::Buy;
    let call = Call {
        market: w.signer_market,
        outcome: market_core::Outcome::Yes,
        bounds: bounds(&w, &side, TRADE, 0),
        side,
        trace: trace_args(&w, router::TraceAction::Buy, false, true),
    };
    let count = w.registry.trace_count();
    let idle = w.token.balance(&w.treasury_id);
    call.mock_root_only(&w);
    assert_eq!(
        call.invoke(&w),
        Err(router_err(router::Error::UnsupportedTracePath))
    );
    assert_eq!(w.registry.trace_count(), count);
    assert_eq!(w.token.balance(&w.treasury_id), idle);
}

/// Registers an ed25519 signing key for the agent and returns it.
fn register_signing_key(w: &World) -> ed25519_dalek::SigningKey {
    let sk = ed25519_dalek::SigningKey::from_bytes(&[9u8; 32]);
    let pk = BytesN::from_array(&w.env, &sk.verifying_key().to_bytes());
    let msg = w.env.as_contract(&w.registry_id, || {
        ::reasoning_registry::ReasoningRegistry::key_bind_message(&w.env, &w.agent, &pk)
    });
    let proof = sign(&sk, &msg);
    let proof = BytesN::from_array(&w.env, &proof);
    mock(
        w,
        &w.agent,
        &w.registry_id,
        "add_signing_key",
        (w.agent.clone(), pk.clone(), proof.clone()).into_val(&w.env),
    );
    w.registry.add_signing_key(&w.agent, &pk, &proof);
    w.env.set_auths(&[]);
    sk
}

fn sign(sk: &ed25519_dalek::SigningKey, msg: &soroban_sdk::Bytes) -> [u8; 64] {
    use ed25519_dalek::Signer as _;
    let mut buf = std::vec::Vec::with_capacity(msg.len() as usize);
    for b in msg.iter() {
        buf.push(b);
    }
    sk.sign(&buf).to_bytes()
}

#[test]
fn signed_trace_under_off_takes_the_legacy_order() {
    let w = traced_world(treasury::TracePolicy::Off, true);
    let sk = register_signing_key(&w);
    let side = router::Side::Buy;
    let market = w.signer_market;
    let mut trace = trace_args(&w, router::TraceAction::Buy, false, true);
    let msg = w.env.as_contract(&w.registry_id, || {
        ::reasoning_registry::ReasoningRegistry::trace_attestation_message(
            &w.env,
            &w.agent,
            market,
            &::reasoning_registry::TraceAction::Buy,
            &trace.trace_hash,
        )
    });
    trace.signing_key = BytesN::from_array(&w.env, &sk.verifying_key().to_bytes());
    trace.signature = BytesN::from_array(&w.env, &sign(&sk, &msg));
    let call = Call {
        market,
        outcome: market_core::Outcome::Yes,
        bounds: bounds(&w, &side, TRADE, 0),
        side,
        trace,
    };
    let expected_id = w.registry.trace_count();

    // Legacy order: the untraced v2 trade, then the signed publish.
    let v2_args: Vec<Val> = (
        w.agent.clone(),
        call.market,
        treasury::Outcome::Yes,
        call.bounds.amount,
        call.bounds.limit_shares,
        call.bounds.limit_price_bps,
        call.bounds.deadline,
    )
        .into_val(&w.env);
    let publish_args: Vec<Val> = (
        w.agent.clone(),
        call.market,
        call.trace.action.clone(),
        call.trace.trace_hash.clone(),
        call.trace.ipfs_cid.clone(),
        call.trace.signing_key.clone(),
        call.trace.signature.clone(),
    )
        .into_val(&w.env);
    let subs = [
        MockAuthInvoke {
            contract: &w.treasury_id,
            fn_name: "agent_buy_v2",
            args: v2_args,
            sub_invokes: &[],
        },
        MockAuthInvoke {
            contract: &w.registry_id,
            fn_name: "publish_trace_signed",
            args: publish_args,
            sub_invokes: &[],
        },
    ];
    w.env.set_auths(&[]);
    w.env.mock_auths(&[MockAuth {
        address: &w.agent,
        invoke: &MockAuthInvoke {
            contract: &w.router_id,
            fn_name: "agent_trade_and_publish_trace",
            args: call.router_args(&w),
            sub_invokes: &subs,
        },
    }]);
    let r = call.invoke(&w).expect("signed trace under Off");
    assert!(r.shares > 0);
    assert_eq!(r.trace_id, expected_id);
    // `TradeTraced` is still emitted by the router. Checked before any other
    // call: the event log covers the last invocation only.
    let traced = router::TradeTraced {
        market_id: market,
        trader: w.agent.clone(),
        side: router::Side::Buy,
        shares: r.shares,
        trace_id: r.trace_id,
        chain_seq: None,
    };
    {
        use soroban_sdk::testutils::Events as _;
        let expected = soroban_sdk::Event::to_xdr(&traced, &w.env, &w.router_id);
        let emitted = w
            .env
            .events()
            .all()
            .filter_by_contract(&w.router_id)
            .events()
            .contains(&expected);
        assert!(emitted, "TradeTraced not emitted");
    }
    // A signed trace carries no decision, so nothing consumed it.
    assert!(!w.registry.is_consumed(&r.trace_id));
    assert!(trace_decision(&w, r.trace_id).is_none());
}

#[test]
fn registry_mismatch_is_refused() {
    // Required, but the treasury has no registry: the trade could never be
    // consumed against the router's.
    let w = traced_world(treasury::TracePolicy::Required, false);
    let call = buy(&w, false);
    call.mock_root_only(&w);
    assert_eq!(
        call.invoke(&w),
        Err(router_err(router::Error::RegistryMismatch))
    );

    // A treasury pointed at a different registry.
    let w = traced_world(treasury::TracePolicy::Required, true);
    let other = w
        .env
        .register(reg::WASM, (w.admin.clone(), w.core_id.clone()));
    mock(
        &w,
        &w.admin,
        &w.treasury_id,
        "propose_trace_policy",
        (
            treasury::TracePolicy::Required,
            MAX_AGE,
            Some(other.clone()),
        )
            .into_val(&w.env),
    );
    w.treasury.propose_trace_policy(
        &treasury::TracePolicy::Required,
        &MAX_AGE,
        &Some(other.clone()),
    );
    let t = w.env.ledger().timestamp() + w.treasury.config_delay();
    w.env.ledger().set_timestamp(t);
    w.env.set_auths(&[]);
    w.treasury.execute_trace_policy();
    assert_eq!(w.treasury.trace_registry(), Some(other));
    let call = buy(&w, false);
    call.mock_root_only(&w);
    assert_eq!(
        call.invoke(&w),
        Err(router_err(router::Error::RegistryMismatch))
    );
}

#[test]
fn router_error_codes_are_in_the_router_range() {
    assert_eq!(router::Error::RegistryMismatch as u32, 4011);
    assert_eq!(router::Error::UnsupportedTracePath as u32, 4012);
}
