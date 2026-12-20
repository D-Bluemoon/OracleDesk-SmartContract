# OracleDesk Protocol Specification — reasoning-registry Contract

This document specifies the reasoning-registry contract, which stores and verifies reasoning traces (the agent's trading rationale).

## Instance Storage

| Key | Type | Notes |
|-----|------|-------|
| `I[Admin]` | `Address` | Admin address (can register reasoners). |

---

## Persistent Storage

| Key | Type | Notes |
|-----|------|-------|
| `P[Reasoner(id)]` | `Address` | Registered reasoner address at index `id`. |
| `P[ReasonerCount]` | `u64` | Total registered reasoners. |
| `P[TraceEntry(trace_id)]` | `TraceEntry` | Stored trace metadata and hash. |
| `P[TraceData(trace_id)]` | `Bytes` | Trace content (small traces; large ones stored externally). |
| `P[TraceDecision(trace_id)]` | `BytesN<32>` | Decision hash committed by `publish_decision_trace` / `publish_chained_decision_trace` (#502), in the same invocation as the trace, with the trace's audit target (`market_target`). Never written later: there is no setter. |
| `P[TraceLedger(trace_id)]` | `u32` | Ledger sequence at publication; `consume_trace_for` measures age against it. |

**TraceEntry struct:**

```rust
pub struct TraceEntry {
    pub reasoner_id: u64,         // Which reasoner published this
    pub trace_hash: BytesN<32>,   // sha256(content)
    pub content_hash: BytesN<32>, // For external storage verification
    pub published_at: u64,        // Ledger timestamp
}
```

---

## Entrypoints

### `register_reasoner`

Admin: registers a new reasoner (agent) address.

**RR-REGISTER_REASONER-AUTH-1** `auth(admin)`.

**RR-REGISTER_REASONER-PRE-1** `reasoner` is a valid address.
**RR-REGISTER_REASONER-PRE-2** `reasoner` not already registered (or update is allowed; design choice).

**RR-REGISTER_REASONER-POST-1** New reasoner ID assigned: `id = P[ReasonerCount] + 1`.
**RR-REGISTER_REASONER-POST-2** `P[Reasoner(id)]` = `reasoner`.
**RR-REGISTER_REASONER-POST-3** `P[ReasonerCount]` incremented.

**RR-REGISTER_REASONER-EVT-1** `ReasonerRegistered { reasoner, reasoner_id: id }`.

**RR-REGISTER_REASONER-ERR-1** `Unauthorized(1)` if not admin.

---

### `publish_trace`

Reasoner publishes a trace (the trading rationale behind a market action).

**RR-PUBLISH_TRACE-AUTH-1** `auth(reasoner)`.

**RR-PUBLISH_TRACE-PRE-1** `reasoner` is registered (lookup `P[Reasoner(*)]` for matching address).
**RR-PUBLISH_TRACE-PRE-2** `content` is non-empty.
**RR-PUBLISH_TRACE-PRE-3** Trace ID is new (not already published).

**RR-PUBLISH_TRACE-POST-1** `trace_hash = sha256(content)`.
**RR-PUBLISH_TRACE-POST-2** `P[TraceEntry(trace_id)]` = `{reasoner_id, trace_hash, content_hash, published_at: now}`.
**RR-PUBLISH_TRACE-POST-3** If `content.len()` <= threshold, `P[TraceData(trace_id)]` = `content`; else external storage reference.
**RR-PUBLISH_TRACE-POST-4** Entry TTL-bumped.

**RR-PUBLISH_TRACE-EVT-1** `TracePublished { reasoner_id, trace_id, trace_hash }`.

**RR-PUBLISH_TRACE-ERR-1** `ReasonerNotFound(2)` if reasoner not registered.
**RR-PUBLISH_TRACE-ERR-2** `InvalidTrace(3)` if content empty.
**RR-PUBLISH_TRACE-ERR-3** `TraceAlreadyPublished(4)` if trace_id already exists.

---

### `verify_trace`

Permissionless: verifies a trace hash against stored content (used by x402 and contracts).

**RR-VERIFY_TRACE-AUTH-1** None (permissionless).

**RR-VERIFY_TRACE-PRE-1** `P[TraceEntry(trace_id)]` exists else `TraceNotFound(5)`.

**RR-VERIFY_TRACE-POST-1** Recomputes `sha256(content)` from stored or external data.
**RR-VERIFY_TRACE-POST-2** Compares computed hash with `P[TraceEntry(trace_id)].trace_hash`.
**RR-VERIFY_TRACE-POST-3** Returns `true` if match, `false` otherwise (or errors if content fetch fails).

**RR-VERIFY_TRACE-EVT-1** None.

**RR-VERIFY_TRACE-ERR-1** `TraceNotFound(5)` if trace doesn't exist.
**RR-VERIFY_TRACE-ERR-2** `VerificationFailed(6)` if hash mismatch.

---

### `get_trace`

View: retrieves trace metadata and content (if stored on-chain).

**RR-GET_TRACE-AUTH-1** None.

**RR-GET_TRACE-PRE-1** No preconditions.

**RR-GET_TRACE-POST-1** Returns `TraceEntry` and content (if available), or `None`.

### `consume_trace`

Marks a trace as having backed an action, exactly once (#50). `consume_trace_for`
(#502) runs the same consumption precondition.

**RR-CONSUME_TRACE-AUTH-1** `auth(consumer)`; `consumer` is allow-listed (`register_consumer`) else `Unauthorized`.

**RR-CONSUME_TRACE-PRE-1** The trace exists, else `TraceNotFound`.
**RR-CONSUME_TRACE-PRE-2** `check_consumable` (#504, #505) passes, in this order:

| Check | Error |
|---|---|
| no active **admin** flag (any reason, including an admin `unavail`) | `TraceFlagged` (3032) |
| the agent record exists (an archived `Agent` entry fails closed) | `AgentNotRegistered` (3004) |
| agent not `Revoked(effective_from, _)` with `published_at >= effective_from` | `TraceAgentRevoked` (3061) |
| a signed trace's key has no `KeyRevocation` with `published_at >= compromised_since` | `TraceKeyCompromised` (3062) |
| the agent is `Active` now (a retired agent, or one revoked after publication) | `AgentNotActive` (3028) |
| the trace was not revealed after its commit's deadline | `TraceRevealedLate` (3064) |
| the agent is below a non-zero `missed_reveal_limit` | `RevealPenaltyActive` (3063) |

An active **availability** flag (raised by a reporter through `report_unavailable`)
means "bytes unreachable", not "trace is bad", and never blocks consumption; nor does
`TraceLate`. Times compare `published_at` (ledger seconds) with `effective_from` /
`compromised_since` (seconds), never a ledger sequence.

**RR-CONSUME_TRACE-PRE-3** `Consumed(trace_id)` is unset, else `TraceAlreadyConsumed`.
Validity is checked first, so a flagged trace that was also consumed reports `TraceFlagged`.

**RR-CONSUME_TRACE-POST-1** `Consumed(trace_id) = true`; nothing is written on any error,
so a rejected consumption leaves `is_consumed(trace_id) == false`.

**RR-CONSUME_TRACE-EVT-1** `TraceConsumed { trace_id, consumer }`.

`trace_verdict` and `check_consumable` share one evaluation (`evaluate_trace`), so they
cannot drift. The verdict keeps its pre-#504 output: precedence `HashMismatch` > admin
`Flagged(reason)` > availability `Flagged("unavail")` > `AgentRevokedAfter` >
`KeyCompromised` > `Late` > `Valid`; it never reports inactivity, late reveals or the
reveal penalty.

### `publish_decision_trace` / `publish_chained_decision_trace` (#502)

`publish_decision_trace(agent, market_id, action, trace_hash, ipfs_cid,
decision_hash) -> u64` and `publish_chained_decision_trace(agent, market_id,
action, trace_hash, ipfs_cid, expected_seq, prev_trace_hash, decision_hash) ->
u64`: the plain publishes plus a decision commitment.

**RR-PUBLISH_DECISION-AUTH-1** `auth(agent)`, as for `publish_trace` /
`publish_chained_trace` (same `check_publish`).

**RR-PUBLISH_DECISION-PRE-1** `action` is `Buy`, `Sell` or `CreateMarket`, else
`DecisionActionUnsupported` (3060). Checked before anything else.

**RR-PUBLISH_DECISION-PRE-2** Every precondition of the plain twin, including
`ChainedAgentMustChain` for the unchained variant and `ChainHeadMismatch` for the
chained one.

**RR-PUBLISH_DECISION-POST-1** The trace is written exactly as by the plain twin,
and `TraceDecision(id) = decision_hash` with the trace's audit target.

The decision preimage the treasury and router check is
`sha256("oracledesk.decision.v1" || market_id:u64be || action_tag:u32be ||
outcome_tag:u32be || amount:i128be || bound:i128be || limit_price_bps:u32be ||
deadline:u64be)` (tags: buy 2, sell 3, create_market 4; i128 two's complement).
Golden vectors: `docs/vectors/decision-v1.json`.

### `consume_trace_for` (#502)

`consume_trace_for(consumer, trace_id, agent, market_id, action,
max_age_ledgers) -> TraceConsumeInfo { decision, ledger }`: consumption bound
to an exact action, used by the treasury's `agent_buy_traced` /
`agent_sell_traced`. Checks, in this order:

| Check | Error |
|---|---|
| `auth(consumer)`; `consumer` is allow-listed | `Unauthorized` (3002) |
| the trace exists | `TraceNotFound` (3005) |
| `trace.agent == agent` | `TraceAgentMismatch` (3035) |
| `trace.market_id == market_id` and `trace.action == action` | `TraceMismatch` (3036) |
| `check_consumable` (RR-CONSUME_TRACE-PRE-2) | as listed there |
| `TraceLedger(id)` exists and `sequence - ledger <= max_age_ledgers` (age 0 always passes; a trace without `TraceLedger` fails closed) | `TraceTooOld` (3033) |
| `TraceDecision(id)` exists | `TraceDecisionMissing` (3034) |
| not yet consumed | `TraceAlreadyConsumed` (3010) |

Identity checks run before the replay check, so a replayed trace for the wrong
market reports `TraceMismatch`. Comparing the returned `decision` with the
caller's own hash is the consumer's job (the treasury maps a mismatch to
`TraceDecisionMismatch`).

**RR-CONSUME_TRACE_FOR-POST-1** Same as `consume_trace`: both call one
`mark_consumed` helper, so the `Consumed` write, its TTL target and the
`TraceConsumed { trace_id, consumer }` event are identical. Nothing is written on
any error, and a consumer whose later work fails reverts the consumption with it.

---

### Flag history (#509)

Admin moderation and availability reporting are stored separately:

| State | Key | History |
|---|---|---|
| Admin flag (`flag_trace` / `unflag_trace`) | `Flag(trace_id)` | ring `FlagHistory(trace_id, seq % 16)`, `FlagHistoryCount` = total admin writes |
| Availability (`report_unavailable` / `clear_unavailable`) | `AvailState(trace_id)`, owner `AvailabilityFlag(trace_id)` | ring `AvailHistory(trace_id, n % 8)`, `AvailHistoryCount` |

- `flag_trace` / `unflag_trace` never fail on history size; `FlagHistoryFull` (3014) is reserved.
- An admin write removes `AvailabilityFlag(trace_id)`, so a reporter can never clear an admin flag, even one with reason `unavail`.
- Reporters never write `Flag`, with one exception: a pre-upgrade reporter flag stored in `Flag` (active `unavail`, with an owner, no `AvailState`) is retired on that trace's next availability write, and stays clearable by its owner.
- `trace_flags(trace_id, start, limit)` pages by **absolute** sequence: `start` is clamped up to `trace_flag_window(trace_id).oldest_seq` (`next_seq - 16`, saturating), and at most `limit` retained entries are returned. Indexers must key rows by absolute sequence, not slot.
- `trace_availability_flags(trace_id)` returns the ≤ 8 retained toggles, oldest first; `get_availability_flag` returns the current availability state.
- `get_trace_flag` returns the active admin flag, else the active availability flag, else the last admin flag, else the last availability state.
- Pre-upgrade history may still contain `unavail` entries in admin slots; they are overwritten by later admin writes only (no migration loop).
- The audit extender (`extend_traces`) extends at most 16 admin and 8 availability history slots per trace.

---

### Commit-reveal (#316, #505, #506)

| Entrypoint | Auth | Notes |
|---|---|---|
| `commit_trace(agent, market_id, action, commitment, reveal_deadline_secs)` | agent | `Active`, not penalised (`RevealPenaltyActive`); window `0` → 24 h, `> MAX_REVEAL_DEADLINE_SECS` → `LimitExceeded` |
| `commit_chained_trace(...)` | agent | as above, and records `CommitChained(id)` |
| `reveal_trace(agent, commit_id, trace_hash, salt, ipfs_cid)` | agent | `ChainedAgentMustChain` for a chained commit or an agent with `chain_head.seq > 0` |
| `reveal_chained_trace(..., expected_seq, prev_trace_hash)` | agent | head check (`ChainHeadMismatch`) before any write, then the same writes/event as `publish_chained_trace` |
| `mark_reveal_missed(commit_id)` | none | `TraceNotFound` (not a commit), `TraceAlreadyConsumed` (revealed), `RevealWindowOpen` (`now <= deadline`), `AlreadyMarkedMissed` |
| `set_missed_reveal_limit(limit)` / `missed_reveal_limit()` | admin / view | default 3, 0 disables; emits `MissedRevealLimitSet` |
| `forgive_missed_reveals(agent, new_count)` | admin | only lowers (`LimitExceeded`); emits `MissedRevealsForgiven` |

Both reveals require the agent to be `Active` (`AgentNotActive`), verify
`sha256("oracledesk.trace.commit.v1" || trace_hash || salt)` (`TraceMismatch`), and
count a late reveal (`now > reveal_deadline`) at most once per commit, setting
`TraceRevealedLate(trace_id)`. Chain position is taken at reveal time; see
`docs/architecture.md` ("Commit-reveal traces") for why.

---

## Error Codes (Reasoning Registry)

| Code | Name | Trigger |
|------|------|---------|
| 1 | `Unauthorized` | Caller is not admin (for register_reasoner). |
| 2 | `ReasonerNotFound` | Reasoner not registered. |
| 3 | `InvalidTrace` | Trace content empty or malformed. |
| 4 | `TraceAlreadyPublished` | Trace ID already exists. |
| 5 | `TraceNotFound` | Trace ID does not exist. |
| 6 | `VerificationFailed` | Stored hash doesn't match provided content. |

---

## Error Codes (trace integrity, #504 / #505 / #509)

The registry's contract errors live in `3001..=3999` (ADR 0006; see
`docs/errors-migration.md`). Codes relevant to consumption and commit-reveal:

| Code | Name | Trigger |
|------|------|---------|
| 3004 | `AgentNotRegistered` | The trace's agent record is missing at consumption. |
| 3008 | `ChainHeadMismatch` | `expected_seq` / `prev_trace_hash` do not extend the head. |
| 3009 | `ChainedAgentMustChain` | Unchained publish/reveal by a chained agent, or `reveal_trace` on a chained commit. |
| 3010 | `TraceAlreadyConsumed` | Trace already backed an action; commit already revealed. |
| 3014 | `FlagHistoryFull` | Reserved (no longer returned since #509). |
| 3028 | `AgentNotActive` | Agent not `Active` (consume, commit, reveal, publish). |
| 3032 | `TraceFlagged` | Active admin flag at consumption. |
| 3033 | `TraceTooOld` | `consume_trace_for`: older than `max_age_ledgers`, or no `TraceLedger`. |
| 3034 | `TraceDecisionMissing` | `consume_trace_for`: the trace carries no decision. |
| 3035 | `TraceAgentMismatch` | `consume_trace_for`: the trace belongs to another agent. |
| 3036 | `TraceMismatch` | `consume_trace_for`: different market or action. |
| 3060 | `DecisionActionUnsupported` | Decision publish with an action other than `Buy`/`Sell`/`CreateMarket`. |
| 3061 | `TraceAgentRevoked` | Trace published at or after the agent's revocation `effective_from`. |
| 3062 | `TraceKeyCompromised` | Trace signed by a key compromised at or before `published_at`. |
| 3063 | `RevealPenaltyActive` | Agent's missed reveals reached the non-zero limit. |
| 3064 | `TraceRevealedLate` | Trace revealed after its commit's deadline (never consumable). |
| 3065 | `RevealWindowOpen` | `mark_reveal_missed` at or before the deadline. |
| 3066 | `AlreadyMarkedMissed` | `mark_reveal_missed` on a commit already counted. |

## Invariants

- A trace backs an action only while it is valid evidence: `consume_trace` (and
  `consume_trace_for`) reject admin-flagged traces, traces of non-active agents,
  traces at or after an agent revocation, traces signed by a compromised key,
  late-revealed traces and traces of penalised agents, before `Consumed` is
  written. Availability flags never block consumption.
- Already-consumed traces stay consumed; consumption is not re-validated later.
- A reporter can never activate, overwrite or clear the admin flag, and admin
  flagging never fails on history size.
- Each commit's missed deadline is counted at most once.
- An agent's chain (`AgentTrace(agent, 1..=seq)`) is dense and every trace written
  after its first chained trace is in it, on both the direct and commit-reveal paths.
- Traces are immutable once published (no update/delete entrypoint).
- Trace IDs are globally unique and never reused.
- Reasoner IDs are assigned sequentially and never change.

## See Also

- `contracts/reasoning-registry/src/lib.rs` — implementation.
- `x402/trace-api.ts` — x402 payment protocol usage.
- `docs/spec/system.md` — trace publishing workflow (Sequence 2).
