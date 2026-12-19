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
