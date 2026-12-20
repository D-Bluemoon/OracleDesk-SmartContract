# OracleDesk Smart Contract Events Catalogue

This document defines all events emitted by OracleDesk contracts. It serves as the authoritative schema for the backend indexer, monitoring services, and audit trails.

## Event Versioning Strategy

Events follow a two-tier versioning model:

### Existing v0 Events (Frozen)
Events that existed before this issue are immutable and do NOT carry a version topic. Their topic layouts are fixed:
- Topic 0: event name (symbol)
- Topic 1+: entity IDs (market_id, trader, etc.)
- Data: remaining fields

**Rationale**: Existing commitments and indexers depend on v0 topic order. Changing them would require reindexing all historical data.

**Examples**: MarketCreated, Trade, MarketResolved, PriceResolution, Attested, TradeAuthorized, TracePublished

### New v1+ Events (Versioned)
All new events introduced in this issue carry an explicit version topic to enable future evolution without breaking indexers.

**Topic Layout**:
- Topic 0: event name (symbol)
- Topic 1: `u32` schema version (currently `1`)
- Topic 2+: entity IDs in order (market_id, then actor address, etc.)
- Data: remaining fields

**Rationale**: When a new field is added in v2, topic order stays constant. Indexers keyed on `(contract, topic0, topic1)` can dispatch to v1 or v2 decoders based on version.

---

## Market-Core Contract

**Contract ID**: Defined in deployment manifest

Generated from `packages/bindings/market-core/interface.json` (the
`contractspecv0` section of the built wasm). The first cell of each row is
the on-chain prefix topic (the snake_case event symbol); **Topics** lists the
remaining `#[topic]` fields in order and **Data** lists the data fields.
`docs/events.md` rows with a backticked prefix are checked against the
manifest by `scripts/gen-contract-docs/events-doc.test.mjs`.

| Prefix topic | Topics | Data | Versioned | Emitted by |
|---|---|---|---|---|
| `admin_transfer_cancelled` | — | — | no | cancel_admin_transfer |
| `admin_transfer_proposed` | — | new_admin: address | no | propose_admin |
| `admin_transferred` | — | old: address, new: address | no | accept_admin |
| `default_breaker_set` | version | max_impact_bps: u32, band_bps: u32 | yes | set_default_breaker |
| `default_breaker_v2_set` | version | breaker: BreakerConfigV2 | yes | set_default_breaker_v2 |
| `default_fee_set` | version | old_fee_bps: u32, new_fee_bps: u32 | yes | set_default_fee_bps |
| `default_lp_expiry_set` | version | policy: LpExpiryPolicy | yes | set_default_lp_expiry |
| `default_oracle_bucket_set` | version | old_secs: u32, new_secs: u32 | yes | set_default_oracle_bucket |
| `default_redeem_horizon_set` | version | old_secs: u64, new_secs: u64 | yes | set_default_redeem_horizon |
| `fees_swept` | market_id | amount: i128 | no | sweep_fees |
| `fees_swept_to` | market_id | recipient: address, amount: i128 | no | sweep_fees |
| `lp_fees_claimed` | market_id, creator | amount: i128 | no | claim_lp_fees |
| `lp_transferred` | market_id | from: address, to: address | no | transfer_lp |
| `market_created` | market_id | creator: address, category: Category, close_time: u64, seed_amount: i128, initial_yes_bps: u32 | no | create_market |
| `market_finalized` | market_id | swept: i128, unclaimed_user: i128, dust: i128 | no | finalize_market |
| `market_finalized_split` | market_id | protocol_fees: i128, protocol_recipient: address, residual: i128, residual_recipient: address, lp_amount: i128, lp_recipient: address | no | finalize_market |
| `market_resolved` | market_id | outcome: option<{'value_type': {'udt': {'name': 'Outcome'}}}> | no | resolve, void_market |
| `market_resolver_cancelled` | version, market_id | pending: address | yes | cancel_market_resolver |
| `market_resolver_changed` | market_id | old: address, new: address | no | accept_market_resolver |
| `market_resolver_proposed` | market_id | old: address, new: address, eta: u64 | no | propose_market_resolver |
| `oracle_grown` | market_id | cardinality_next: u32 | no | grow_oracle |
| `paused_set` | version | paused: bool | yes | set_paused |
| `pool_remainder_claimed` | market_id, creator | payout: i128 | no | claim_pool_remainder, claim_pool_remainders |
| `pool_remainder_claimed_v1` | version, market_id, creator | payout: i128 | yes | claim_pool_remainder, claim_pool_remainders |
| `position_transferred` | market_id, from | to: address, outcome: Outcome, amount: i128 | no | transfer_position |
| `positions_purged` | market_id | count: u32 | no | purge_closed_positions |
| `protocol_fee_share_changed` | — | old: u32, new: u32 | no | set_protocol_fee_share_bps |
| `redeemed` | market_id, holder | payout: i128 | no | redeem, redeem_many |
| `resolver_changed` | — | old: address, new: address | no | accept_resolver |
| `resolver_proposal_cancelled` | version | resolver: address | yes | cancel_resolver_proposal |
| `resolver_proposed` | — | resolver: address | no | propose_resolver |
| `trade` | market_id, trader | outcome: Outcome, is_buy: bool, collateral: i128, shares: i128, fee: i128, reserve_yes: i128, reserve_no: i128 | no | buy_v2, sell_v2 (via buy, sell) |
| `treasury_changed` | — | old: address, new: address | no | accept_treasury |
| `treasury_proposal_cancelled` | version | treasury: address | yes | cancel_treasury_proposal |
| `treasury_proposed` | — | treasury: address | no | propose_treasury |

**Emission Rules**:
- Admin setters publish exactly one event, after the storage write and
  only when the call succeeds; a rejected setter emits nothing.
- `pool_remainder_claimed_v1` is the versioned twin of
  `pool_remainder_claimed`: both are published with the same
  `market_id`/`creator`/`payout` so indexers can migrate at their own pace.
- Indexers that count events per transaction see two events for a pool
  remainder claim; they are the same fact.

---

## Resolver Contract

**Contract ID**: Defined in deployment manifest

### Existing v0 Events

| Event Name | Topics | Data Fields | Emitted By |
|---|---|---|---|
| **PriceResolution** | market_id | price, timestamp, outcome | resolve_price |
| **ResolutionProposed** | market_id | outcome | register_signers (proposal step) |
| **ResolutionFinalized** | market_id | outcome, finalized_at | submit_signatures (after threshold) |

### New v1 Events (This Issue)

| Event Name | Topics | Data Fields | Emitted By | Rationale |
|---|---|---|---|---|
| **SpecRegistered** | version(u32), market_id | mode: Symbol, resolution_hash: BytesN<32> | register_price_spec, register_signer_spec, register_market_spec | Spec is revealed and validated against commitment |
| **Attested** | version(u32), market_id, signer | outcome, count | submit_signatures | Signer attests to an outcome (tracks running count per outcome) |
| **LinkedResolution** | version(u32), market_id | source_market_id, source_status: Symbol, result: Symbol | resolve_linked | Market-linked resolution outcome applied |

**Emission Rules**:
- `SpecRegistered`: After hash validation passes, before state is set
  - mode: `"price"`, `"signers"`, `"market"` as symbol (string values)
  - resolution_hash: The XDR-committed hash
- `Attested`: Every time a new signature passes, includes running count per market/outcome
  - Indexers can verify count increments are sequential (detect skips)
- `LinkedResolution`: After mapping source outcome to linked result and calling market-core resolve/void

---

## Treasury Contract

**Contract ID**: Defined in deployment manifest

### Existing v0 Events

| Event Name | Topics | Data Fields | Emitted By |
|---|---|---|---|
| **TradeAuthorized** | market_id, agent | amount, market_total, daily_total | agent_buy, agent_sell |
| **PositionClosed** | market_id | amount | agent_redeem, agent_claim_pool_remainder |
| **FeesCollected** | market_id | amount | on_fee (sweep_fees from market-core) |

### New v1 Events (This Issue)

| Event Name | Topics | Data Fields | Emitted By | Rationale |
|---|---|---|---|---|
| **Deposited** | version(u32), from | amount, shares | deposit | Capital deposited to treasury |
| **Withdrawn** | version(u32), to | amount | withdraw, claim_pool_remainder | Capital withdrawn from treasury |
| **TreasuryPausedSet** | version(u32) | paused: bool | set_paused | Admin pauses/resumes treasury operations |
| **AgentSold** | version(u32), market_id, outcome | collateral_out, shares_in | agent_sell | Agent liquidates position |
| **AgentRedeemed** | version(u32), market_id | payout | agent_redeem | Agent redeems shares after market resolution |
| **AgentPoolClaimed** | version(u32), market_id | payout | agent_claim_pool_remainder | Agent claims LP remainder |
| **EpochClosed** | id | nav, supply, starts_at, closed_at | close_epoch | Epoch NAV/supply snapshot for indexers |
| **EpochsMigrated** | — | from, to, remaining | migrate_epochs | Instance→persistent epoch relocation progress |
| **MigrationCarriedCapped** | — | reported, basis | request_withdraw, migrate_markets, migrate_idle | The successor reported more than this vault ever sent it; NAV used `basis` (#496) |
| **DataBudgetProposed** | agent, account | max_daily, executable_at | set_data_budget | A data-budget proposal is waiting out the config delay (#478) |
| **DataSpendFunded** | agent, account | amount, purpose_hash, agent_window_used, global_window_used | fund_data_spend | Collateral moved to a data-budget account (#478) |

**Emission Rules**:
- `Deposited` / `Withdrawn`: Track flows in and out of treasury
- `MigrationCarriedCapped`: Stop encouraging withdrawals and investigate the successor before they resume
- `TreasuryPausedSet`: Named distinctly from market-core's `PausedSet` (decoder can distinguish without contract address if needed)
- `AgentSold` / `AgentRedeemed` / `AgentPoolClaimed`: Emitted by treasury, tracking agent actions
  - Even though market-core emits `Redeemed`, treasury emits `AgentRedeemed` to track agent-initiated redemptions separately
- `DrawdownPause.triggered_by_market` is `u64::MAX` (`DATA_SPEND_MARKET`) when the drawdown trip was caused by a `fund_data_spend` outflow rather than a market (#478); real market ids never reach `u64::MAX`.

### Epoch Entry/Exit Events (Issue #489)

| Event Name | Topics | Data Fields | Emitted By | Rationale |
|---|---|---|---|---|
| **DepositRequested** | owner | amount, epoch | request_deposit | Collateral escrowed for an epoch-priced mint |
| **RedeemRequested** | owner | shares, epoch | request_redeem | Shares escrowed for an epoch-priced payout |
| **DepositSettled** | owner | amount, shares, nav, epoch | settle_deposit | Pending deposit minted at the closing snapshot |
| **RedeemSettled** | owner | shares, assets, paid_now, ticket_id, epoch | settle_redeem | Pending redeem paid/queued at the closing snapshot |
| **DepositCancelled** | owner | amount, epoch | cancel_deposit | Pending deposit refunded before pricing (or while paused) |
| **RedeemCancelled** | owner | shares, epoch | cancel_redeem | Escrowed shares returned to the owner while paused |

**Emission Rules**:
- `DepositRequested` / `RedeemRequested`: Emitted after the escrow write; repeated requests in the same epoch merge, and each call emits its own event. `epoch` is the settlement target (`current + 1`), i.e. the next `close_epoch` that opens it plus its own close.
- `DepositSettled` / `RedeemSettled`: Emitted once per pending record, priced at the closing snapshot `(nav, supply)` of `epoch`. `RedeemSettled.ticket_id` is `0` when idle collateral covered the whole payout; otherwise it names the queued `WithdrawTicket`.
- `DepositCancelled` / `RedeemCancelled`: Emitted when the escrow goes back to the owner — before the target epoch was priced (deposits) or while the vault is paused (both).

---

## Reasoning-Registry Contract

**Contract ID**: Defined in deployment manifest

### Existing v0 Events

| Event Name | Topics | Data Fields | Emitted By |
|---|---|---|---|
| **AgentRegistered** | agent | (none) | register_agent |
| **TracePublished** | trace_id, market_id, agent | action: Symbol, trace_hash: BytesN<32>, ipfs_cid: String, published_at: u64 | publish_trace |

### New v1 Events (This Issue)

| Event Name | Topics | Data Fields | Emitted By | Rationale |
|---|---|---|---|---|
| **AgentUnregistered** | version(u32), agent | (none) | unregister_agent | Agent is deregistered (retired or revoked) |

**Emission Rules**:
- `AgentUnregistered`: After agent status is changed to Retired or Revoked
  - Allows indexers to track agent lifecycle end

---

## Event Consumer Integration Guide

### Backend Indexer

Indexers should key decoders on the tuple `(contract_id, topic0, topic1)`:

```
contract_id: Address
topic0: Symbol (event name)
topic1: u32 or u64 (version for v1+, or market_id for v0)

Example decoders:
- (MarketCore, "MarketCreated", <ignored>) → v0 MarketCreated handler
- (Resolver, "SpecRegistered", 1) → v1 SpecRegistered handler (version = 1)
- (Treasury, "Deposited", 1) → v1 Deposited handler (version = 1)
```

### Cross-Contract Event Sequences

When a single user action triggers events across multiple contracts, they appear in the same transaction ledger:

**Scenario: Agent creates market atomically (issue #64)**
1. `treasury.agent_create_market_and_reveal()`
2. Internally calls: `market_core.create_market()`
3. Internally calls: `resolver.register_spec_v2()`
4. Expected events in order:
   - **MarketCreated** (from market-core, topic0="MarketCreated")
   - **SpecRegistered** (from resolver, topic0="SpecRegistered", topic1=1)
5. All in same transaction (ledger sequence), deterministic event order within contract

**Note**: Treasury does not emit an event for this flow; it's an atomic operation within the market-core contract invocation.

### Event Deduplication

Events are immutable once written to the ledger. Indexers should:
1. Track event source: `(tx_hash, event_index_in_tx)`
2. Deduplicate on replay (if re-indexing)
3. Store event hash (`sha256(event_xdr)`) for idempotency

---

## Testing Strategy

Each contract with new events adds tests following this pattern:

```rust
#[test]
fn {operation}_emits_{event_name}() {
    let env = Env::new();
    // Setup...
    let tx_result = env.invoke_contract(...);
    
    let events = env.events().all();
    let emitted: Vec<_> = events.into_iter()
        .filter(|e| e.contract_id == &contract_id)
        .collect();
    
    assert_eq!(emitted.len(), 1);
    let event = emitted[0];
    assert_eq!(event.topics[0], Symbol::new(&env, "EventName"));
    assert_eq!(event.topics[1], 1u32); // version
    assert_eq!(event.topics[2], expected_market_id); // topic 2
    // Assert data fields...
}

#[test]
fn {operation}_on_failure_emits_no_events() {
    let env = Env::new();
    // Setup to fail...
    let result = env.invoke_contract(...);
    assert!(result.is_err());
    
    let events = env.events().all();
    assert_eq!(events.len(), 0); // Events discarded on revert
}
```

### Cost Measurement

Add a test helper measuring resource usage:

```rust
#[test]
#[ignore]  // Run with --ignored event_costs
fn event_costs() {
    let mut costs = Vec::new();
    
    for (name, operation) in [("buy", buy_market), ("sell", sell_market), ...] {
        let env = Env::new();
        let budget = env.budget();
        operation(&env);
        
        costs.push((
            name,
            budget.cpu_insn,
            budget.mem_bytes,
            budget.events_bytes,
        ));
    }
    
    // Print table
    println!("Event cost report:");
    for (name, cpu, mem, events) in &costs {
        println!("{:<20} CPU: {:<10} MEM: {:<10} EVENTS: {:<10}", ...);
    }
}
```

Run with:
```bash
cargo test --workspace -- --ignored event_costs
```

---

## Backwards Compatibility

- **v0 events**: Never change (no version topic for a reason)
- **Adding v1 events**: Does not affect v0 events; indexers unaware of v1 simply ignore them
- **Future v2 events**: Will have `topic1 = 2`, allowing parallel indexing of v1 and v2
- **Removing events**: Not recommended; instead emit a "deprecated" v2 event that carries less data

---

## References

- [ADR 0001: Resolution Commitment](./adr/0001-resolution-commitment.md) — ResolutionSpec encoding
- [Architecture Overview](./architecture.md) — Event-driven indexing context
- Soroban Events: https://developers.stellar.org/docs/learn/encyclopedia/contract-development/events
- RPC getEvents: https://developers.stellar.org/docs/data/apis/rpc/api-reference/methods/getEvents

---

## Related Issues

- **Issue #145**: This catalogue (event surface completion)
- **Issue #141**: Treasury ledger segregation (may add ledger transfer events)
- **Issue #140 & #139**: Incident response toolkit (may reference events for triggering)
- **Wave Issues / 06**: Postgres event indexer (this doc feeds that work)
