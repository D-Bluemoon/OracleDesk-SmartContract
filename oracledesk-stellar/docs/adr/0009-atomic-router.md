# ADR 0009: Atomic router for multi-step flows

## Status

Accepted.

## Context

Several flows are naturally multi-step and are only correct if every step
lands together:

- A market must be created **and** the resolution rule revealed. ADR 0001
  splits this into a commit (at creation) and a reveal, but a creator that
  creates a market and never reveals leaves it unresolvable, and the
  reveal's hash must match the commitment exactly.
- A trade should be accompanied by a reasoning trace. The registry exists for
  exactly this, but a client that calls `market-core.buy` and then drops the
  `publish_trace` call produces an unaccountable trade.

Doing these from a client means several transactions: a partial failure
(e.g. the reveal hash mismatch, or the process dying between the buy and the
trace) leaves an inconsistent state that nobody re-checks. Having each client
orchestrate the calls also means each one decides *which* resolver and
registry to trust.

## Decision

Add a stateless `router` contract (`contracts/router`) whose only stored value
is an address book.

### Immutable address book

`__constructor(market_core, resolver, reasoning_registry: Option)` stores a
`RouterConfig` once. There is no privileged role — the values never change —
so the router cannot be repointed at a hostile resolver mid-flight and callers
need no per-call address arguments. `config()` exposes it.

### Atomic entrypoints

- `create_and_reveal_signers(creator, ..., spec_v2)` and
  `create_and_reveal_price(...)` — create the market through market-core and
  reveal its spec through the resolver in one transaction. The commitment is
  computed from `spec_v2` **locally** (mirroring the resolver's own hashing)
  and passed to `market-core.create_market`, so the commitment and the reveal
  are consistent by construction; a mismatch is impossible rather than merely
  checked. Emits `MarketCreatedAndRevealed`.
- `reveal_spec(market_id, spec_v2)` — the deferred reveal for a market created
  by the commit-now/reveal-later path, validating the rule before
  `resolver.register_spec_v2`.
- `trade_and_publish_trace(trader, market_id, outcome, side, bounds, trace)` —
  trades through market-core's `buy_v2`/`sell_v2` (limit price, deadline and
  share bounds) and publishes a typed `TraceAction` in the same transaction.
  `TraceArgs.chain` and `TraceArgs.sig` select one of `publish_trace`,
  `publish_chained_trace`, `publish_trace_signed` or
  `publish_chained_trace_signed`. A non-positive trade result fails in every
  profile with `InvalidTradeResult` (the old `debug_assert!` disappeared in
  release builds). Emits `TradeTraced { market_id, trader, side, shares,
  trace_id, chain_seq }`. The action must be `Buy`/`Sell` to match `side`
  (`ActionMismatch`), and the CID is checked against the registry's 128-byte
  bound before any call.
- `agent_trade_and_publish_trace(treasury, agent, market_id, outcome, side,
  bounds, trace)` — the same atomic flow with the treasury's capital, with the
  agent as trace author. Because the treasury address is caller-supplied, the
  router first checks `treasury.get_global().market_core == cfg.market_core`
  and `market_core.get_config().treasury == treasury`; a hostile treasury gets
  `TreasuryMismatch` before any trade or trace. The order depends on the trace
  (see "Trace-first agent trades (#503)" below).
- `buy_and_publish_trace` — deprecated one-release wrapper over the direct
  buy path. It drops the old `action: String` argument (breaking change, see
  `packages/bindings/router/CHANGELOG.md`), uses `TraceAction::Buy`, an
  unbounded limit price and the current timestamp as deadline. It returns a
  `TradeTraceResult`, not a bare trace id. Remove in the next minor version.

### Authorization

Each entrypoint calls `creator.require_auth()` / `trader.require_auth()` /
`agent.require_auth()` at the **root** of the call tree. Downstream contracts
call `require_auth` for the same address deeper down; a non-root
`require_auth` fails unless the address is already anchored, so the router
anchors it first. A caller still authorizes exactly one account — the router
adds no authority of its own. The exact trees are:

```
trader → router.trade_and_publish_trace
         ├─ market_core.buy_v2 → token.transfer(trader → core)
         └─ registry.publish_*

agent → router.agent_trade_and_publish_trace        (unsigned trace, #503)
        ├─ registry.publish_decision_trace | publish_chained_decision_trace
        └─ treasury.agent_buy_traced | agent_sell_traced

agent → router.agent_trade_and_publish_trace        (signed trace, legacy)
        ├─ treasury.agent_buy_v2 | agent_sell_v2
        └─ registry.publish_trace_signed | publish_chained_trace_signed
```

On the traced path, the treasury's own `consume_trace_for` call authorizes
the treasury as the direct invoker and the market-core transfer uses
`authorize_as_current_contract`, so neither appears in the agent's tree.

The treasury's token pull is pre-authorized inside treasury
(`authorize_token_pull` with `authorize_as_current_contract`), so no extra
signature is needed for the nested transfer. The signed publishing variants
need no extra auth either: the registry verifies the Ed25519 signature over
`trace_attestation_message`. `chain_seq` is read back with `agent_chain_head`;
a concurrent publish by the same agent reverts the whole call with
`ChainHeadMismatch`, so clients should retry with a fresh head.

`reasoning_registry` is optional: if it is `None`, all trade+trace entrypoints
return `NotInitialized`.

### Trace-first agent trades (#503)

The treasury's trace-before-action entrypoints need the trace id *before*
the trade, and under `TracePolicy::Required` they are the only way an agent
can trade. So for an unsigned trace the router:

1. reads `treasury.trace_policy()` at execution time (never a caller flag);
2. requires `treasury.trace_registry() == Some(router's registry)`, or `None`
   only while the policy is `Off` (then the treasury does not consume), else
   `RegistryMismatch` (4011);
3. computes the decision hash over the exact bounds, the same preimage as
   the treasury's `decision_hash_buy`/`decision_hash_sell`
   (`sha256("oracledesk.decision.v1" || market_id:u64be || tag:u32be ||
   outcome:u32be || amount:i128be || bound:i128be || limit_price_bps:u32be ||
   deadline:u64be)`, tag 2 buy / 3 sell, outcome 0 Yes / 1 No). The router
   cannot link the treasury crate (ADR 0002), so it keeps its own copy,
   pinned to `docs/vectors/decision-v1.json` by its unit tests;
4. publishes through `publish_decision_trace` or
   `publish_chained_decision_trace` (#502) with that decision;
5. trades through `agent_buy_traced`/`agent_sell_traced` with the new trace
   id; the treasury consumes the trace (age 0, same ledger) before trading;
6. reads `chain_seq` after the trade.

If the trade fails, the host reverts the whole invocation: no trace, no
consumption, no chain-head change. No compensating logic exists or is needed.

Signed traces keep the legacy order (untraced v2 trade, then the signed
publish) because the signed message format carries no decision. Under
`Required` they fail with `UnsupportedTracePath` (4012) before any call that
writes state. Decision-bearing signed publishes are a separate change.

## Consequences

- The create+reveal and buy+trace flows are all-or-nothing; there is no window
  in which a market exists without its rule or a trade exists without its
  trace.
- Clients point at one router address and never choose a resolver or registry
  themselves, so they cannot be tricked into a different one.
- The router holds no funds, no roles and no admin, so it is not a target for
  a governance action and needs no timelock.
