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
