# Contract error migration

Consumers should key on the contract identity plus the contract error code and
migrate all comparisons to the ranges ADR 0006 assigns. Old deployed contracts
keep emitting their old codes, so a decoder must select this table by contract
wasm hash or deployment version, never by number alone.

## Reasoning registry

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
| 1114 | `MarketCoreNotClosedYet` | `NotClosedYet` |
| 1115 | `MarketCoreNotInitialized` | `NotInitialized` |

The treasury settlement paths no longer return the legacy
`MarketCoreError` (45) for typed callee errors; it remains in the enum as
deprecated ABI. `CORE_SLIPPAGE_EXCEEDED` was removed: `core_trade` compares
against `market_core::Error::SlippageExceeded` directly, so the treasury's
own `SlippageExceeded` (27) is unchanged.
## Treasury

ADR 0006 reserves contract error codes `2001..=2999` for the treasury. The
treasury now uses explicit discriminants in that range; `TREASURY_ERROR_BASE`
is `2000`. Codes 100..=106 were each shared by two variants, so the first
declaration kept `2000 + old` and the second moved to the next free code
(`2110..=2116`).

| Variant | Old code | New code |
|---|---:|---:|
| `NotInitialized` | 1 | 2001 |
| `Unauthorized` | 2 | 2002 |
| `InvalidConfig` | 3 | 2003 |
| `InvalidAmount` | 4 | 2004 |
| `TradeCapExceeded` | 5 | 2005 |
| `MarketCapExceeded` | 6 | 2006 |
| `DailyCapExceeded` | 7 | 2007 |
| `MarketNotOpen` | 8 | 2008 |
| `InsufficientBalance` | 9 | 2009 |
| `Paused` | 10 | 2010 |
| `NoSuccessor` | 11 | 2011 |
| `NetExposureExceeded` | 12 | 2012 |
| `AgentDailyCapExceeded` | 13 | 2013 |
| `ProposalPending` | 14 | 2014 |
| `TimelockActive` | 15 | 2015 |
| `NoPendingConfig` | 16 | 2016 |
| `LegacyCoreUnknown` | 17 | 2017 |
| `TooManyOpenMarkets` | 18 | 2018 |
| `CapitalReserved` | 19 | 2019 |
| `DepositTooSmall` | 20 | 2020 |
| `InsufficientShares` | 21 | 2021 |
| `TicketNotFound` | 22 | 2022 |
| `NothingToPay` | 23 | 2023 |
| `PriceOutOfBand` | 24 | 2024 |
| `PriceImpactExceeded` | 25 | 2025 |
| `InvalidPricePolicy` | 26 | 2026 |
| `SlippageExceeded` | 27 | 2027 |
| `NotPaused` | 28 | 2028 |
| `MarketCoreMarketNotFound` | 29 | 2029 |
| `MarketCoreNotFinal` | 30 | 2030 |
| `MarketCoreMarketNotOpen` | 31 | 2031 |
| `MarketCoreMarketClosed` | 32 | 2032 |
| `MarketCoreInsufficientLiquidity` | 33 | 2033 |
| `MarketCoreInsufficientShares` | 34 | 2034 |
| `MarketCoreAlreadyClaimed` | 35 | 2035 |
| `MarketCoreNothingToRedeem` | 36 | 2036 |
| `MarketCoreInvalidAmount` | 37 | 2037 |
| `MarketCoreOverflow` | 38 | 2038 |
| `MarketCoreSlippageExceeded` | 39 | 2039 |
| `MarketCoreCallFailed` | 40 | 2040 |
| `MarketNotFinal` | 44 | 2044 |
| `MarketCoreError` | 45 | 2045 |
| `DrawdownTripped` | 46 | 2046 |
| `InvalidDrawdownConfig` | 47 | 2047 |
| `NotAcknowledged` | 48 | 2048 |
| `SeedCapExceeded` | 49 | 2049 |
| `CreationRateExceeded` | 50 | 2050 |
| `CloseTimeTooSoon` | 51 | 2051 |
| `CloseTimeTooFar` | 52 | 2052 |
| `CategoryNotAllowed` | 53 | 2053 |
| `PolicyLoosening` | 54 | 2054 |
| `YieldDisabled` | 55 | 2055 |
| `YieldCapExceeded` | 56 | 2056 |
| `YieldWithdrawFailed` | 57 | 2057 |
| `VenueHasPrincipal` | 58 | 2058 |
| `CategoryCapExceeded` | 59 | 2059 |
| `BucketCapExceeded` | 60 | 2060 |
| `NoPendingAdmin` | 61 | 2061 |
| `PendingAdminExpired` | 62 | 2062 |
| `InvalidResolution` | 63 | 2063 |
| `TraceRequired` | 64 | 2064 |
| `TraceDecisionMismatch` | 65 | 2065 |
| `TraceMismatch` | 66 | 2066 |
| `TraceAgentMismatch` | 67 | 2067 |
| `TraceFlagged` | 68 | 2068 |
| `TraceStale` | 69 | 2069 |
| `TraceConsumed` | 70 | 2070 |
| `TraceRegistryCallFailed` | 71 | 2071 |
| `TracePolicyPending` | 72 | 2072 |
| `TracePolicyNotPending` | 73 | 2073 |
| `TraceTimelockActive` | 74 | 2074 |
| `StaleMarks` | 75 | 2075 |
| `MarkBatchTooLarge` | 76 | 2076 |
| `OpNotReady` | 93 | 2093 |
| `OpExpired` | 94 | 2094 |
| `NoPendingOp` | 95 | 2095 |
| `BelowExitFloor` | 96 | 2096 |
| `InvalidExitFloor` | 97 | 2097 |
| `CollateralNotAllowed` | 98 | 2098 |
| `EmergencyMode` | 99 | 2099 |
| `NotRecovered` | 100 | 2100 |
| `SpecNotRevealed` | 101 | 2101 |
| `SpecKindNotAllowed` | 102 | 2102 |
| `MarketDisputed` | 103 | 2103 |
| `ProposalOpen` | 89 | 2089 |
| `PastResolutionDeadline` | 90 | 2090 |
| `TooCloseToClose` | 91 | 2091 |
| `ResolverCallFailed` | 92 | 2092 |
| `MigrationInProgress` | 83 | 2083 |
| `MigrationNotReady` | 84 | 2084 |
| `IncompatibleSuccessor` | 85 | 2085 |
| `AlreadyMigrated` | 86 | 2086 |
| `TicketNotCancellable` | 100 | 2110 |
| `CancelTooEarly` | 101 | 2111 |
| `CoreRetired` | 102 | 2112 |
| `AccountingNotInitialized` | 103 | 2113 |
| `CoreNotDrained` | 104 | 2104 |
| `CoreIsCurrent` | 105 | 2105 |
| `TooManyCores` | 106 | 2106 |
| `CoreNotRetired` | 88 | 2088 |
| `HoldingPeriod` | 104 | 2114 |
| `EpochNotReady` | 105 | 2115 |
| `EpochNotClosed` | 106 | 2116 |
| `MarketClosedOut` | 107 | 2107 |
| `AgentStillActive` | 108 | 2108 |
| `AgentUsageLive` | 109 | 2109 |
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
| 3010 `TraceAlreadyConsumed` | 2070 `TraceConsumed` |
| 3032 `TraceFlagged` | 2068 `TraceFlagged` |
| 3028 `AgentNotActive` | 2130 `TraceAgentInactive` |
| 3061 `TraceAgentRevoked` | 2131 `TraceAgentRevoked` |
| 3062 `TraceKeyCompromised` | 2132 `TraceKeyCompromised` |
| 3063 `RevealPenaltyActive` | 2133 `TraceRevealPenalty` |
| 3064 `TraceRevealedLate` | 2069 `TraceStale` |
| any other | 2066 `TraceMismatch` |

The issues proposed treasury codes 93–96, but those were already assigned
(`OpNotReady`, `OpExpired`, `NoPendingOp`, `BelowExitFloor`), so the new
treasury variants are appended at the end of the ADR 0006 treasury range
(2130–2133). The mapping previously compared
against the pre-ADR-0006 registry code `10`; it now matches `3010`.
