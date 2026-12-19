# Changelog

## 0.1.3

- New versioned events: `DefaultBreakerSet`, `DefaultBreakerV2Set`,
  `DefaultOracleBucketSet`, `DefaultRedeemHorizonSet`, `DefaultLpExpirySet`,
  `MarketResolverCancelled`, `ResolverProposalCancelled`,
  `TreasuryProposalCancelled` (issue #494).
- `PoolRemainderClaimedV1` is now published next to `PoolRemainderClaimed` at
  both claim sites.

## 0.1.2

- #351: `finalize_receipt` and `close_deadlines`, and the `FinalizeReceipt` type.
- Regenerated from source: the committed bindings had drifted from the contract.
- New functions since the last release: `accept_market_resolver`,
  `breaker_check`, `breaker_config_v2`, `cancel_market_resolver`,
  `close_deadlines`, `extend_market_ttl`, `finalize_preview`,
  `finalize_receipt`, `grow_oracle`, `market_resolver`,
  `propose_market_resolver`, `set_default_breaker_v2`, `set_default_lp_expiry`,
  `set_default_oracle_bucket`, `snapshot_legacy_resolver`, `sweep_terms`,
  `twap_between`, `would_trip_sell`.

## 0.1.1

Add Error::CollateralShortfall (code 32) for inbound collateral balance-delta verification on create_market and uy (#137).

## 0.1.0

Initial versioned interface manifest and semantic compatibility baseline.

## Unreleased

- Added lifecycle and closure views, closed-position zeroing, closed-market
  transfer guards, batch `Closed` skips, and permissionless position purging.
