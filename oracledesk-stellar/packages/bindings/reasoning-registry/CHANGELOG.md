# Changelog

## 0.3.1

Additive interface change (#504, #505, #506, #509); existing methods and error
codes are unchanged.

- Commit-reveal entrypoints are now exported: `commit_trace`,
  `commit_chained_trace`, `reveal_trace`, `get_trace_commit`,
  `agent_missed_reveal_count`, and the new `reveal_chained_trace`.
- Missed-reveal penalty: `mark_reveal_missed`, `set_missed_reveal_limit`,
  `missed_reveal_limit`, `forgive_missed_reveals`, `is_trace_revealed_late`,
  `is_commit_chained`; events `MissedRevealsForgiven`, `MissedRevealLimitSet`.
- Separate availability flag history: `trace_flag_window` (`FlagWindow`),
  `trace_availability_flags`, `get_availability_flag`. `trace_flags` now pages
  by absolute sequence over a 16-slot ring.
- Errors 3061-3066 (`TraceAgentRevoked`, `TraceKeyCompromised`,
  `RevealPenaltyActive`, `TraceRevealedLate`, `RevealWindowOpen`,
  `AlreadyMarkedMissed`).

## 0.3.0

- Regenerated from source: the committed bindings had drifted from the contract.

Breaking interface changes (from `interface-manifest check`):

- fn availability_reporter: return type changed

## 0.2.0

- Added the `#325` delegated availability reporter interface:
  `set_availability_reporter`, `availability_reporter`, `report_unavailable`
  and `clear_unavailable`, the `AvailabilityReporterSet` event, the
  `Availability*` data keys, and errors 3057-3059. This is an additive
  interface change; existing methods and error codes are unchanged.

- Regenerated from source; the committed bindings had drifted from the
  contract (functions, types and errors already changed on `develop` now
  appear), which is part of why this is a breaking release.
- #322: trace actions are validated against live market and resolver state.
  New errors `MarketClosed` (3050), `MarketNotFinal` (3051),
  `NotMarketCreator` (3052), `NotResolutionSigner` (3053), `MarketNotClosed`
  (3054), `UnknownOtherAction` (3055), `LimitExceeded` (3056). New admin
  `set_action_grace`, `set_other_action`; views `action_grace`,
  `is_trace_late`, `other_action_rule`, `other_actions`; type `OtherRule`.
  **Breaking:** `TraceVerdict` gains `Late`, and `Other(Symbol)` actions must
  now be allow-listed before they can be published.

Breaking interface changes (from `interface-manifest check`):

- fn agent_trace_at: arg "seq" renamed to "index" at position 1
- fn publish_chained_trace: arg "action" retyped
- fn publish_trace: arg "action" retyped
- type DataKey: removed
- type Trace: definition changed
- error Error: definition changed
- event TracePublished: definition changed

## 0.1.0

Initial versioned interface manifest and semantic compatibility baseline.
