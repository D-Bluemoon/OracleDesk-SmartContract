# Reasoning registry error migration

ADR 0006 reserves contract error codes `3001..=3999` for the reasoning
registry. The registry now uses explicit discriminants in that range.

| Old code | New code | Variant |
|---|---:|---|
| 10 | 3010 | `TraceAlreadyConsumed` |
| 11 | 3011 | `NoPendingAdmin` |
| 12 | 3012 | `PendingAdminExpired` |

Codes `3013..=3048` replace the registry's former private implementation
codes (`100..=134` and `129` duplicate). Consumers should key on the registry
contract identity plus the contract error code and migrate all comparisons to
the explicit `3001..=3999` range.

## Market-core failures in the treasury and resolver (#490)

`map_market_core_error` in both contracts is now an exhaustive match over
all 40 market-core variants — no wildcard — and `map_market_core_code`
decodes the numeric form through the same table. The full classification
(including which variants are deliberately `MarketCoreCallFailed`) lives in
ADR 0006's "Market-core classification table".

New treasury codes (were all `MarketCoreCallFailed` = 40):

| Code | Variant | market-core source |
|---:|---|---|
| 110 | `MarketCorePaused` | `Paused` |
| 111 | `MarketCoreDeadlineExpired` | `DeadlineExpired` |
| 112 | `MarketCoreLimitPriceExceeded` | `LimitPriceExceeded` |
| 113 | `MarketCoreBreakerTripped` | `PriceImpactTooHigh`, `PriceBandExceeded` |
| 114 | `MarketCoreCollateralShortfall` | `CollateralShortfall` |
| 115 | `MarketCoreInvalidMarketParams` | `InvalidCloseTime`, `InvalidProbability`, `InvalidFee`, `MarketTooLarge` |
| 116 | `MarketCoreRedemptionClosed` | `RedemptionClosed` |

New resolver codes:

| Code | Variant | market-core source |
|---:|---|---|
| 1057 | `MarketCoreNotClosedYet` | `NotClosedYet` |
| 1058 | `MarketCoreNotInitialized` | `NotInitialized` |

The treasury settlement paths no longer return the legacy
`MarketCoreError` (45) for typed callee errors; it remains in the enum as
deprecated ABI. `CORE_SLIPPAGE_EXCEEDED` was removed: `core_trade` compares
against `market_core::Error::SlippageExceeded` directly, so the treasury's
own `SlippageExceeded` (27) is unchanged.
### Trace integrity codes (#504, #505, #509)

Appended after `AvailabilityToggleTooSoon = 3059`; no existing code moved.
`3060` is reserved for #502 (`consume_trace_for`).

| Code | Variant | Raised by |
|---:|---|---|
| 3061 | `TraceAgentRevoked` | `consume_trace`: published at/after the agent's revocation `effective_from` |
| 3062 | `TraceKeyCompromised` | `consume_trace`: signing key compromised at/before `published_at` |
| 3063 | `RevealPenaltyActive` | `commit_trace`, `commit_chained_trace`, `consume_trace` |
| 3064 | `TraceRevealedLate` | `consume_trace` on a trace revealed after its deadline |
| 3065 | `RevealWindowOpen` | `mark_reveal_missed` at or before the deadline |
| 3066 | `AlreadyMarkedMissed` | `mark_reveal_missed` on an already-counted commit |

`consume_trace` now also returns the existing `TraceFlagged` (3032),
`AgentNotActive` (3028) and `AgentNotRegistered` (3004). `FlagHistoryFull`
(3014) is no longer returned (#509: the admin history is a ring) but stays
reserved so later codes do not shift.

The treasury maps registry consumption errors to its own codes in
`map_registry_trace_error`:

| Registry | Treasury |
|---|---|
| 3010 `TraceAlreadyConsumed` | 70 `TraceConsumed` |
| 3032 `TraceFlagged` | 68 `TraceFlagged` |
| 3028 `AgentNotActive` | 110 `TraceAgentInactive` |
| 3061 `TraceAgentRevoked` | 111 `TraceAgentRevoked` |
| 3062 `TraceKeyCompromised` | 112 `TraceKeyCompromised` |
| 3063 `RevealPenaltyActive` | 113 `TraceRevealPenalty` |
| 3064 `TraceRevealedLate` | 69 `TraceStale` |
| any other | 66 `TraceMismatch` |

The issues proposed treasury codes 93–96, but those were already assigned
(`OpNotReady`, `OpExpired`, `NoPendingOp`, `BelowExitFloor`), so the new
treasury variants are appended at 110–113. The mapping previously compared
against the pre-ADR-0006 registry code `10`; it now matches `3010`.
