import { Buffer } from "buffer";
import { Address } from "@stellar/stellar-sdk";
import {
  AssembledTransaction,
  Client as ContractClient,
  ClientOptions as ContractClientOptions,
  MethodOptions,
  Result,
  Spec as ContractSpec,
} from "@stellar/stellar-sdk/contract";
import type {
  u32,
  i32,
  u64,
  i64,
  u128,
  i128,
  u256,
  i256,
  Option,
  Timepoint,
  Duration,
} from "@stellar/stellar-sdk/contract";
export * from "@stellar/stellar-sdk";
export * as contract from "@stellar/stellar-sdk/contract";
export * as rpc from "@stellar/stellar-sdk/rpc";

if (typeof window !== "undefined") {
  //@ts-ignore Buffer exists
  window.Buffer = window.Buffer || Buffer;
}




export type Outcome = {tag: "Yes", values: void} | {tag: "No", values: void};


export interface PriceData {
  price: i128;
  timestamp: u64;
}

export type OracleAsset = {tag: "Stellar", values: readonly [string]} | {tag: "Other", values: readonly [string]};


export interface PriceConfig {
  asset: OracleAsset;
  direction: PriceDirection;
  max_staleness: u64;
  reflector: string;
  threshold: i128;
}


export interface SignerConfig {
  dispute_window: u64;
  signers: Array<string>;
  threshold: u32;
}

export type PriceDirection = {tag: "Above", values: void} | {tag: "AtOrAbove", values: void} | {tag: "Below", values: void} | {tag: "AtOrBelow", values: void};




export const Errors = {
  1001: {message:"NotInitialized"},
  1002: {message:"Unauthorized"},
  1003: {message:"InvalidConfig"},
  1004: {message:"MarketAlreadyConfigured"},
  1005: {message:"MarketNotConfigured"},
  1006: {message:"WrongMode"},
  1007: {message:"MarketNotClosed"},
  1008: {message:"PriceUnavailable"},
  1009: {message:"StalePrice"},
  1010: {message:"InvalidPrice"},
  1011: {message:"NotSigner"},
  1012: {message:"AlreadyAttested"},
  1013: {message:"ThresholdNotReached"},
  1014: {message:"DisputeActive"},
  1015: {message:"DisputeWindowOpen"},
  1016: {message:"NoProposal"},
  1017: {message:"AlreadyFinalized"},
  1018: {message:"SpecHashMismatch"},
  1019: {message:"DeadlineNotReached"},
  1020: {message:"ResolutionAvailable"},
  1021: {message:"DomainMismatch"},
  1022: {message:"StaleRound"},
  1023: {message:"TooManySignatures"},
  1024: {message:"DisputeWindowClosed"},
  1025: {message:"NoDispute"},
  1026: {message:"CommitteeNotFound"},
  1027: {message:"RotationPending"},
  1028: {message:"RotationNotReady"},
  1029: {message:"RotationBoundExceeded"},
  1030: {message:"DuplicateMember"},
  1031: {message:"CommitteeTooLarge"},
  1032: {message:"EvidenceDisabled"},
  1033: {message:"EvidenceRequired"},
  1034: {message:"EvidenceNotFound"},
  1035: {message:"EvidenceAuthorMismatch"},
  1036: {message:"EvidenceMarketMismatch"},
  1037: {message:"EvidenceTooEarly"},
  1038: {message:"EvidenceAlreadyUsed"},
  1039: {message:"GuardianNotAllowed"},
  1040: {message:"TooManyCancels"},
  1041: {message:"SnapshotExists"},
  /**
   * `accept_admin`/`cancel_admin_transfer` called with nothing proposed.
   */
  1042: {message:"NoPendingAdmin"},
  /**
   * A proposed admin handover was not accepted within its `expires_at`.
   */
  1043: {message:"PendingAdminExpired"},
  /**
   * #149: a bounty operation ran before `set_bounty_token`.
   */
  1044: {message:"BountyTokenNotSet"},
  /**
   * #149: bounty amounts must be positive.
   */
  1045: {message:"InvalidBounty"},
  /**
   * #149: bounties are funded only before the market's `close_time`.
   */
  1046: {message:"BountyFundingClosed"},
  /**
   * #149: a market's escrow has one funder; any other address can neither
   * top it up nor reclaim it.
   */
  1047: {message:"BountyFunderMismatch"},
  /**
   * #149: no bounty was funded for this market.
   */
  1048: {message:"NoBounty"},
  /**
   * #149: a bounty can be reclaimed only once the market is final.
   */
  1049: {message:"BountyNotFinal"},
  /**
   * #514: a new funder's first contribution is below the minimum.
   */
  1057: {message:"BountyBelowMinimum"},
  /**
   * #514: the per-market funder cap has been reached.
   */
  1058: {message:"BountyFundersFull"},
  /**
   * #344: a guardian act is already scheduled for this market.
   */
  1050: {message:"GuardianActPending"},
  /**
   * #344: no guardian act is scheduled for this market.
   */
  1051: {message:"NoPendingGuardianAct"},
  /**
   * #344: the scheduled act's `eta` has not been reached.
   */
  1052: {message:"GuardianActNotReady"},
  /**
   * #344: `accept_guardian`/`cancel_guardian_transfer` with nothing proposed.
   */
  1053: {message:"NoPendingGuardian"},
  /**
   * #344: the guardian proposal expired.
   */
  1054: {message:"PendingGuardianExpired"},
  /**
   * #344: the caller is not a member of the veto committee.
   */
  1055: {message:"NotVetoMember"},
  /**
   * #344: this member already vetoed the scheduled act.
   */
  1056: {message:"AlreadyVetoed"},
  1101: {message:"MarketCoreMarketNotFound"},
  1102: {message:"MarketCoreNotFinal"},
  1103: {message:"MarketCoreMarketNotOpen"},
  1104: {message:"MarketCoreMarketClosed"},
  1105: {message:"MarketCoreInsufficientLiquidity"},
  1106: {message:"MarketCoreInsufficientShares"},
  1107: {message:"MarketCoreAlreadyClaimed"},
  1108: {message:"MarketCoreNothingToRedeem"},
  1109: {message:"MarketCoreInvalidAmount"},
  1110: {message:"MarketCoreOverflow"},
  1111: {message:"MarketCoreSlippageExceeded"},
  1112: {message:"MarketCoreCallFailed"},
  1113: {message:"RegistryCallFailed"},
  /**
   * market-core `NotClosedYet`: `resolve` before the market's `close_time`.
   */
  1114: {message:"MarketCoreNotClosedYet"},
  /**
   * market-core `NotInitialized`: `resolve`/`void_market`/`get_config`
   * on a core with no resolver wired.
   */
  1115: {message:"MarketCoreNotInitialized"}
}

/**
 * The escalation authority's ruling. `Invalid` voids the market.
 */
export type Verdict = {tag: "Yes", values: void} | {tag: "No", values: void} | {tag: "Invalid", values: void};

export type RuleKind = {tag: "Price", values: void} | {tag: "Signers", values: void} | {tag: "WeightedKeys", values: void} | {tag: "SignersDisputable", values: void} | {tag: "Committee", values: void} | {tag: "Hybrid", values: void} | {tag: "ScaledPrice", values: void} | {tag: "Twap", values: void};

/**
 * Which kind of resolution rule a market has *revealed*, as read by
 * [`Resolver::spec_kind`]. `ResolutionState` cannot tell "revealed" from "not
 * revealed": a revealed price or signer market still reads `Unconfigured`
 * until it is finalized, disputed or reset, so the kind is derived from which
 * spec entry exists (#273).
 */
export type SpecKind = {tag: "None", values: void} | {tag: "Price", values: void} | {tag: "ScaledPrice", values: void} | {tag: "Twap", values: void} | {tag: "Signers", values: void} | {tag: "Disputable", values: void} | {tag: "WeightedKeys", values: void} | {tag: "Committee", values: void} | {tag: "Hybrid", values: void} | {tag: "HybridV2", values: void};

/**
 * One TWAP grid slot's answer (issue #321): the record the feed returned for
 * the slot query, or `Missing` when it returned none. Stored by
 * `snapshot_twap_samples` and replayed by `twap_outcome` in place of a live
 * read, so stored and live slots are interchangeable.
 */
export type TwapSlot = {tag: "Missing", values: void} | {tag: "Record", values: readonly [PriceData]};




/**
 * Reusable committee managed by an admin under time-locked rotation rules.
 */
export interface Committee {
  admin: string;
  epoch: u32;
  members: Array<string>;
  rotation_delay: u64;
  threshold: u32;
}


/**
 * #514: multi-funder bounty pool state.
 */
export interface BountyPool {
  funders: u32;
  status: BountyStatus;
  total: i128;
}

/**
 * Which resolution path a market was on when it expired.
 */
export type ExpiryMode = {tag: "Unrevealed", values: void} | {tag: "Price", values: void} | {tag: "Signers", values: void};


/**
 * Time-weighted-average price rule (issue #27). The market settles on the
 * average of the feed's records over a window ending at `close_time`
 * instead of a single print: a manipulated or anomalous close record can no
 * longer decide the market on its own. Like the legacy [`PriceConfig`] (and
 * unlike [`ScaledPriceConfig`], issue #26) the `threshold` is in
 * feed-native units — the TWAP is a raw-price average — and the committed
 * comparison applies to the floored average (see `twap_outcome` and ADR
 * 0001). `min_samples`/`max_gap` encode how much of the window the feed
 * must actually have filled: resolution is rejected (`StalePrice`) below
 * `min_samples` present records or when any gap — window start to first
 * sample, consecutive samples, or last sample to `close_time` — exceeds
 * `max_gap`.
 * 
 * Same canonical-home note as [`ScaledPriceConfig`]: this is a
 * resolver-local type committing through a domain-tagged preimage
 * ([`twap_spec_hash`]) because PR #176 froze `oracledesk-types`'
 * `ResolutionSpec` as the shared enum router 
 */
export interface TwapConfig {
  asset: OracleAsset;
  direction: PriceDirection;
  max_gap: u64;
  min_samples: u32;
  reflector: string;
  threshold: i128;
  window: u64;
}


/**
 * #344: guardian acts on markets with `sets_minted >= threshold_sets` are
 * delayed by `delay_secs` and can be vetoed by `committee_id`'s threshold.
 */
export interface VetoConfig {
  committee_id: u64;
  delay_secs: u64;
  threshold_sets: i128;
}


/**
 * #344: who may act as guardian. A committee guardian is a committee of the
 * resolver's own registry and acts with `threshold` of its current members.
 */
export type GuardianRef = {tag: "Address", values: readonly [string]} | {tag: "Committee", values: readonly [u64]};


/**
 * Everything the treasury's pre-trade resolvability check needs, in one
 * cross-contract call (#273).
 */
export interface TradeStatus {
  /**
 * market-core `close_time`.
 */
close_time: u64;
  /**
 * `close_time + RESOLUTION_GRACE_SECS`: when `expire_market` becomes callable.
 */
deadline: u64;
  /**
 * A signer proposal is pending (its dispute window may be open).
 */
open_proposal: boolean;
  spec: SpecKind;
  state: ResolutionState;
}

/**
 * #514: aggregate bounty pool for a market. `status` tracks whether the pool
 * is still open to refunds, already paid to a finalizer, or refundable.
 */
export type BountyStatus = {tag: "Open", values: void} | {tag: "Paid", values: void} | {tag: "Refundable", values: void};


/**
 * A proposed admin handover (#62). Absent when no transfer is pending.
 */
export interface PendingAdmin {
  address: string;
  expires_at: u64;
}



/**
 * A price read pinned by [`Resolver::snapshot_price`] so resolution survives
 * the oracle aging the `close_time` record out of its history.
 */
export interface PriceSnapshot {
  data: PriceData;
  taken_at: u64;
  taken_by: string;
}


/**
 * Evidence policy governing whether attestation evidence is required.
 */
export type EvidencePolicy = {tag: "Disabled", values: void} | {tag: "Optional", values: void} | {tag: "Required", values: void};

/**
 * Reason code constraining guardian interventions.
 */
export type GuardianReason = {tag: "UnrevealedSpec", values: void} | {tag: "OracleUnavailable", values: void} | {tag: "SignersStalled", values: void} | {tag: "DisputeUpheld", values: void};

/**
 * What part, if any, an address (or one of its registered Ed25519 keys)
 * plays in resolving a market, as reported by [`Resolver::resolution_role`]
 * (issue #322). The reasoning registry uses it to accept `Resolve` traces
 * only from a market's resolution signers.
 */
export type ResolutionRole = {tag: "None", values: void} | {tag: "Signer", values: void} | {tag: "CommitteeMember", values: readonly [u32]} | {tag: "WeightedKey", values: readonly [u32]} | {tag: "Guardian", values: void};


/**
 * The grid record and feed decimals pinned for a [`ScaledPriceConfig`]
 * market by `snapshot_price` (issue #321). Pinning `feed_decimals` means a
 * feed that later changes `decimals()` cannot alter the rescaled comparison.
 */
export interface ScaledSnapshot {
  data: PriceData;
  feed_decimals: u32;
  taken_at: u64;
  taken_by: string;
}






/**
 * What a signer attests to. Resolver-local so market-core's `Outcome` (and
 * the vendored `market_core.wasm`) never gains an `Invalid` variant: an
 * `Invalid` proposal finalizes through market-core's `void_market` instead
 * of `resolve`. Never part of a `ResolutionSpec`, so commitment hashes are
 * unaffected (ADR 0001).
 */
export type AttestedOutcome = {tag: "Yes", values: void} | {tag: "No", values: void} | {tag: "Invalid", values: void};

export type GuardianActKind = {tag: "Void", values: void} | {tag: "CancelProposal", values: void} | {tag: "SettleDispute", values: void};


/**
 * #344: a proposed guardian change, accepted by the guardian-elect.
 */
export interface PendingGuardian {
  expires_at: u64;
  guardian: GuardianRef;
}

export type ResolutionState = {tag: "Unconfigured", values: void} | {tag: "SignersPending", values: void} | {tag: "Finalized", values: void} | {tag: "Expired", values: void} | {tag: "Disputed", values: void} | {tag: "HybridPricePending", values: void} | {tag: "HybridFallbackOpen", values: void};










/**
 * Decimal-explicit price rule (issue #26, goal 2). Unlike the legacy
 * [`PriceConfig`] — re-exported here from `oracledesk-types`, whose
 * `threshold` is in *feed-native units* and is compared to the raw feed
 * price with no scaling, so every committed legacy hash and meaning is
 * unchanged (ADR 0001) — this struct records
 * `threshold_decimals`, and resolution rescales both the threshold and the
 * feed price to `max(feed_decimals, threshold_decimals)` with checked
 * arithmetic before comparing. A creator who means "$0.20" commits
 * `threshold = 20`, `threshold_decimals = 2` instead of guessing the feed's
 * scale.
 * 
 * `PriceConfig` and `SignerConfig` deliberately do **not** appear here:
 * PR #176 made `contracts/oracledesk-types` their canonical home and this
 * crate re-exports them (see the `pub use` at the top of this file), so a
 * `resolution_hash` commitment never depends on which crate declared the
 * type. [`ScaledPriceConfig`] stays resolver-local for now for the same
 * reason ADR 0001 can state its append-only rule so precisely 
 */
export interface ScaledPriceConfig {
  asset: OracleAsset;
  direction: PriceDirection;
  max_staleness: u64;
  reflector: string;
  threshold: i128;
  threshold_decimals: u32;
}





/**
 * Guardian action type emitted for audit trails.
 */
export type GuardianActionKind = {tag: "Void", values: void} | {tag: "CancelProposal", values: void};


/**
 * #344: a scheduled guardian act on a large market.
 */
export interface PendingGuardianAct {
  eta: u64;
  kind: GuardianActKind;
  reason: GuardianReason;
  scheduled_at: u64;
  /**
 * The ruling of a `SettleDispute` act; `Invalid` (unused) otherwise.
 */
verdict: Verdict;
  vetoes: u32;
}



/**
 * Stored link connecting an attestation to a reasoning registry trace.
 * `outcome` was a market-core `Outcome` before `Invalid` attestations; the
 * two enums encode `Yes`/`No` identically, so earlier entries still decode.
 */
export interface AttestationEvidence {
  attested_at: u64;
  outcome: AttestedOutcome;
  signer: string;
  trace_hash: Buffer;
  trace_id: u64;
}












/**
 * Who rules on a dispute.
 */
export type Escalation = {tag: "Guardian", values: void} | {tag: "Committee", values: readonly [Array<string>, u32]};


export interface WeightedKey {
  /**
 * Raw Ed25519 public key. For a `G...` account address this is
 * `StrKey.decodeEd25519PublicKey(address)`; `C...` addresses have none.
 */
pubkey: Buffer;
  weight: u32;
}


/**
 * Binds a market to a reusable committee registry subject to rotation bounds.
 */
export interface CommitteeRef {
  committee_id: u64;
  dispute_window: u64;
  max_rotation_delta: u32;
  min_epoch: u32;
}


/**
 * Dual-path resolution mode: price feed first, falling back to signers.
 */
export interface HybridConfig {
  fallback: SignerConfig;
  fallback_after: u64;
  price: PriceConfig;
}


/**
 * Extended hybrid mode: price feed first, falling back to any attested
 * authority after `fallback_after` seconds past `close_time`.
 * 
 * A separate struct (not an in-place update to `HybridConfig`) because
 * `HybridConfig` is consensus-critical — existing commitment hashes must
 * continue to verify.
 */
export interface HybridConfigV2 {
  fallback: FallbackAuthority;
  fallback_after: u64;
  price: PriceConfig;
}

/**
 * The full resolution rule a market's `resolution_hash` commits to. Hashing
 * this (rather than the bare `PriceConfig`/`SignerConfig`) keeps the two
 * modes in disjoint hash spaces even if their field encodings could
 * otherwise collide. See `docs/adr/0001-resolution-commitment.md`.
 */
export type ResolutionSpec = {tag: "Price", values: readonly [PriceConfig]} | {tag: "Signers", values: readonly [SignerConfig]} | {tag: "WeightedKeys", values: readonly [WeightedKeyConfig]} | {tag: "SignersDisputable", values: readonly [DisputableSignerConfig]} | {tag: "Committee", values: readonly [CommitteeRef]} | {tag: "Hybrid", values: readonly [HybridConfig]} | {tag: "HybridV2", values: readonly [HybridConfigV2]};


/**
 * Versioned commitment envelope. Unlike a bare [`ResolutionSpec`] it binds the
 * network and the market-core instance, and carries a creator-chosen `salt`
 * that makes a pre-reveal brute-force of the (low-entropy) rule infeasible.
 */
export interface ResolutionSpecV2 {
  market_core: string;
  /**
 * `sha256(network passphrase)`, i.e. `env.ledger().network_id()`.
 */
network_id: Buffer;
  rule: ResolutionSpec;
  salt: Buffer;
  version: u32;
}

/**
 * Richer fallback authority for `HybridV2`: any attested resolution mode
 * that can produce a quorum, not just bare signers.
 * 
 * Variants are intentionally additive and appended after `Signers` so that
 * existing discriminant positions are stable (Soroban encodes as positional).
 */
export type FallbackAuthority = {tag: "Signers", values: readonly [SignerConfig]} | {tag: "Committee", values: readonly [CommitteeRef]} | {tag: "WeightedKeys", values: readonly [WeightedKeyConfig]};


export interface WeightedKeyConfig {
  dispute_window: u64;
  signers: Array<WeightedKey>;
  /**
 * Total weight that must sign one outcome. Choose it above half the total
 * weight so two outcomes can never both reach it.
 */
weight_threshold: u32;
}


/**
 * Attested resolution whose proposal can be challenged with a bond during
 * the dispute window. Hashed as `ResolutionSpec::SignersDisputable`, a
 * separate variant, so existing `Signers` commitments are unaffected.
 */
export interface DisputableSignerConfig {
  /**
 * Collateral escrowed by `dispute`; must be positive.
 */
dispute_bond: i128;
  dispute_window: u64;
  escalation: Escalation;
  /**
 * Seconds after a dispute opens before anyone may void it unresolved.
 */
escalation_timeout: u64;
  signers: Array<string>;
  threshold: u32;
}

export interface Client {
  /**
   * Construct and simulate a admin transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  admin: (options?: MethodOptions) => Promise<AssembledTransaction<Result<string>>>

  /**
   * Construct and simulate a state transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Pure view: no TTL extensions. The instance and the market's entries
   * are kept alive by the mutating entrypoints above, so a view-only
   * simulation stays read-only.
   */
  state: ({market_id}: {market_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<ResolutionState>>

  /**
   * Construct and simulate a attest transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Records `signer`'s vote for `outcome` (allowed only once `close_time`
   * has passed). `Invalid` claims the question is unanswerable; an
   * `Invalid` proposal finalizes by voiding the market.
   * 
   * Split votes: every outcome, `Invalid` included, has its own counter,
   * and a signer is deduplicated per `(outcome, signer)`, so one signer may
   * attest several outcomes (existing behaviour, extended to `Invalid`).
   * The first outcome to reach threshold becomes the proposal and later
   * `Yes`/`No` quorums never move it. The one exception: `Invalid` reaching
   * threshold replaces a pending `Yes`/`No` proposal and restarts the
   * dispute window, because a quorum saying the question cannot be
   * answered outranks an answer to it. An `Invalid` proposal is never
   * replaced. (Requiring `Invalid` to beat every other count is a possible
   * follow-up.)
   */
  attest: ({market_id, signer, outcome}: {market_id: u64, signer: string, outcome: AttestedOutcome}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a dispute transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Challenges the current proposal of a `SignersDisputable` market while
   * its dispute window is still open (strictly before `proposed_at +
   * dispute_window`, the instant `finalize_signers` becomes callable). The
   * disputer escrows `dispute_bond` of the collateral token, which freezes
   * finalization until the escalation authority rules or
   * `escalation_timeout` lapses. `alternative` is the outcome the disputer
   * claims is correct (`None`: the market is invalid); it only informs the
   * ruling and must differ from the proposal (so `None` is rejected for an
   * `Invalid` proposal). The disputer may also be a proposing signer.
   */
  dispute: ({market_id, disputer, alternative}: {market_id: u64, disputer: string, alternative: Option<Outcome>}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a guardian transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The global guardian; `None` means the admin acts as guardian.
   */
  guardian: (options?: MethodOptions) => Promise<AssembledTransaction<Option<GuardianRef>>>

  /**
   * Construct and simulate a snapshot transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The price pinned by `snapshot_price`, if any.
   */
  snapshot: ({market_id}: {market_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Option<PriceSnapshot>>>

  /**
   * Construct and simulate a rule_kind transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  rule_kind: ({market_id}: {market_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Option<RuleKind>>>

  /**
   * Construct and simulate a spec_kind transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Which kind of rule `market_id` has revealed (`SpecKind::None` before any
   * reveal). Existence checks only (`has`), so the read footprint stays
   * minimal; a missing or archived entry reads as `None`, it never panics.
   * Needed because `state()` stays `Unconfigured` for a revealed price or
   * signer market (#273).
   */
  spec_kind: ({market_id}: {market_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<SpecKind>>

  /**
   * Construct and simulate a twap_grid transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The grid period pinned for a TWAP market, if any.
   */
  twap_grid: ({market_id}: {market_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Option<u32>>>

  /**
   * Construct and simulate a bounty_pool transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Pure view: total bounty pool for a market, if any.
   */
  bounty_pool: ({market_id}: {market_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Option<BountyPool>>>

  /**
   * Construct and simulate a evidence_at transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Reads the evidence citation at `index` for `market_id`.
   */
  evidence_at: ({market_id, index}: {market_id: u64, index: u32}, options?: MethodOptions) => Promise<AssembledTransaction<Result<AttestationEvidence>>>

  /**
   * Construct and simulate a fund_bounty transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * #149/#514: escrows `amount` of the bounty token for `market_id`. Anyone may
   * fund a market before its `close_time`. Multiple funders are supported;
   * each funder can top up. First contribution must meet the minimum.
   */
  fund_bounty: ({funder, market_id, amount}: {funder: string, market_id: u64, amount: i128}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a market_core transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  market_core: (options?: MethodOptions) => Promise<AssembledTransaction<string>>

  /**
   * Construct and simulate a veto_config transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  veto_config: (options?: MethodOptions) => Promise<AssembledTransaction<Option<VetoConfig>>>

  /**
   * Construct and simulate a accept_admin transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  accept_admin: (options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a bounty_share transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Pure view: a funder's share in a market bounty pool.
   */
  bounty_share: ({market_id, funder}: {market_id: u64, funder: string}, options?: MethodOptions) => Promise<AssembledTransaction<i128>>

  /**
   * Construct and simulate a cancel_count transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Total proposal cancellations executed by the guardian for `market_id`.
   */
  cancel_count: ({market_id}: {market_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<u32>>

  /**
   * Construct and simulate a resolve_twap transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Resolves a [`TwapConfig`] market (issue #27). Same lifecycle as
   * `resolve_price` (closed, not terminal), and markets already revealed
   * as TWAP also resolve through `resolve_price`, which dispatches here.
   * Non-TWAP markets are `WrongMode`.
   */
  resolve_twap: ({market_id}: {market_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Result<Outcome>>>

  /**
   * Construct and simulate a trade_status transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The spec kind, resolution state, deadline and proposal flag in one read:
   * one cross-contract call from the treasury instead of four. Reads
   * market-core's `close_time` once. A pure view: it does not extend any TTL
   * (so a simulation stays read-only), unlike `instance_get`.
   */
  trade_status: ({market_id}: {market_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Result<TradeStatus>>>

  /**
   * Construct and simulate a twap_samples transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The TWAP grid samples stored by `snapshot_twap_samples`, keyed by slot
   * timestamp.
   */
  twap_samples: ({market_id}: {market_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Map<u64, TwapSlot>>>

  /**
   * Construct and simulate a current_round transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Current attestation round of a weighted-key market; the `round`
   * argument of `submit_signatures` and part of every signed message.
   */
  current_round: ({market_id}: {market_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<u32>>

  /**
   * Construct and simulate a expire_market transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Permissionless liveness fallback: once `resolution_deadline` has passed,
   * anyone may void a market that is still unresolved, so collateral is
   * never locked behind a missing reveal, a dead feed or silent signers.
   * 
   * Resolution is preferred over voiding. A price market whose feed is
   * valid right now is *resolved* instead (so a stalled caller can never
   * force a void on a resolvable market), and a market with a pending
   * signer proposal is refused with `ResolutionAvailable` until
   * `finalize_signers` settles it.
   */
  expire_market: ({market_id}: {market_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a get_committee transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Reads committee state and extends its storage TTL.
   */
  get_committee: ({committee_id}: {committee_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Result<Committee>>>

  /**
   * Construct and simulate a open_fallback transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Opens fallback signer attestation in a hybrid market if the feed failed past the deadline.
   */
  open_fallback: ({market_id}: {market_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a pending_admin transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The pending admin proposal, including its expiry, if one exists.
   */
  pending_admin: (options?: MethodOptions) => Promise<AssembledTransaction<Option<PendingAdmin>>>

  /**
   * Construct and simulate a preview_price transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The feed's newest observation (`lastprice`) for the market's committed
   * asset: a read-only health check for keepers before calling
   * `resolve_price`. Resolution never consults it (issue #26): a live
   * `lastprice` can be fresher than `close_time`, and the historical grid
   * lookup is the only settlement source. A trapping feed or a feed with
   * no record is `PriceUnavailable`; signer-mode markets are `WrongMode`.
   */
  preview_price: ({market_id}: {market_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Result<PriceData>>>

  /**
   * Construct and simulate a propose_admin transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Starts a two-step handover of the admin role. The new admin must call
   * `accept_admin` itself, so a typo cannot hand control to an address
   * nobody holds.
   */
  propose_admin: ({new_admin}: {new_admin: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a resolve_price transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  resolve_price: ({market_id}: {market_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Result<Outcome>>>

  /**
   * Construct and simulate a evidence_count transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Total evidence citations recorded for `market_id`.
   */
  evidence_count: ({market_id}: {market_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<u32>>

  /**
   * Construct and simulate a expire_dispute transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Permissionless fallback when the escalation authority never rules:
   * `escalation_timeout` after the dispute opened, the bond is refunded and
   * the market is voided, so neither side wins by default.
   */
  expire_dispute: ({market_id}: {market_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a reclaim_bounty transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * #514: returns an unpaid bounty share to `funder` once the market is final.
   * If the market finalized without a `_for` payout, the pool is lazily flipped
   * to `Refundable`. Returns the amount refunded (0 if already paid out).
   */
  reclaim_bounty: ({funder, market_id}: {funder: string, market_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Result<i128>>>

  /**
   * Construct and simulate a settle_dispute transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Guardian escalation: the admin rules on an open dispute.
   */
  settle_dispute: ({market_id, verdict}: {market_id: u64, verdict: Verdict}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a snapshot_price transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Pins the committed feed's price for `close_time` in resolver storage,
   * so `resolve_price` still works after the oracle's bounded history has
   * aged that record out (SEP-40 `price(asset, timestamp)` returns `None`
   * outside the retained window). Permissionless: `caller` only authorizes
   * being recorded as `taken_by`.
   * 
   * Callable any time after `close_time` while the market is unresolved,
   * but in practice it must run within the oracle's retention window (see
   * `docs/architecture.md`, "Oracle history retention"). The first valid
   * snapshot wins (`SnapshotExists` afterwards): for a fixed
   * `(asset, close_time)` the answer is deterministic, and freezing it
   * deliberately prefers determinism over an oracle later rewriting
   * history. A price `resolve_price` would reject is never stored.
   * 
   * Issue #321: `PriceScaled` markets are supported too. Their snapshot
   * ([`ScaledSnapshot`], under its own key) pins the grid record *and* the
   * feed's `decimals()` read in the same call, so a later decimals change
   * cannot alter the rescaled comparison. TWAP 
   */
  snapshot_price: ({market_id, caller}: {market_id: u64, caller: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<PriceData>>>

  /**
   * Construct and simulate a accept_guardian transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The guardian-elect accepts (an address guardian authorizing itself).
   */
  accept_guardian: (options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a cancel_proposal transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Guardian action: withdraws an unfinalized signer proposal during the dispute window
   * subject to a rate limit of MAX_CANCELS_PER_MARKET.
   * 
   * Works the same for an `Invalid` proposal. Only the proposal is removed:
   * attestations and per-outcome counts stay, so the next attestation that
   * brings any outcome to threshold (for example a further `Yes` once
   * `Yes` already has quorum) proposes again.
   */
  cancel_proposal: ({market_id, reason}: {market_id: u64, reason: GuardianReason}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a cancel_rotation transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Cancels a pending rotation for a committee (admin only).
   */
  cancel_rotation: ({committee_id}: {committee_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a evidence_config transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Reads the currently configured evidence settings, if any.
   */
  evidence_config: (options?: MethodOptions) => Promise<AssembledTransaction<Option<readonly [string, EvidencePolicy]>>>

  /**
   * Construct and simulate a market_guardian transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The guardian snapshotted when `market_id` was revealed; `None` for
   * markets revealed before a guardian was set (they use the global one).
   */
  market_guardian: ({market_id}: {market_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Option<GuardianRef>>>

  /**
   * Construct and simulate a resolution_role transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Read-only membership view (issue #322): the role `who` (or any of its
   * Ed25519 `keys`, for weighted-key markets) has in resolving
   * `market_id`. Checks `SignerConfig.signers` for Signers, Disputable and
   * the hybrid signer fallback, the bound committee epoch's members for
   * committee markets (the would-be pin before the first attestation), and
   * the weighted key set for weighted markets. Membership wins over the
   * guardian role; the resolver admin is otherwise `Guardian`. At most
   * `MAX_WEIGHTED_SIGNERS` keys are inspected. Writes nothing, including
   * TTL bumps.
   */
  resolution_role: ({market_id, who, keys}: {market_id: u64, who: string, keys: Array<Buffer>}, options?: MethodOptions) => Promise<AssembledTransaction<ResolutionRole>>

  /**
   * Construct and simulate a scaled_snapshot transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The record and decimals pinned for a scaled market by `snapshot_price`.
   */
  scaled_snapshot: ({market_id}: {market_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Option<ScaledSnapshot>>>

  /**
   * Construct and simulate a set_veto_config transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Admin (through the timelock, ADR 0008): sets or clears the veto
   * configuration for guardian acts on large markets.
   */
  set_veto_config: ({config}: {config: Option<VetoConfig>}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a create_committee transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Creates a reusable committee with an admin, member set, threshold, and time-lock delay.
   * The named `admin` must authorise creation (#304): without this gate anyone could
   * create a committee claiming any address as its admin, consuming sequential ids and
   * filling instance storage at zero cost beyond fees.
   */
  create_committee: ({admin, members, threshold, rotation_delay}: {admin: string, members: Array<string>, threshold: u32, rotation_delay: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Result<u64>>>

  /**
   * Construct and simulate a execute_rotation transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Permissionlessly executes a matured rotation for a committee, bumping its epoch.
   */
  execute_rotation: ({committee_id}: {committee_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Result<u32>>>

  /**
   * Construct and simulate a finalize_signers transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Settles the pending proposal once its dispute window has elapsed:
   * `Yes`/`No` resolve the market, `Invalid` voids it (and emits
   * `CommitteeVoided`). market-core's `void_market` has no `close_time`
   * guard, but every attestation path requires `now >= close_time` before
   * any write, so no proposal (and no void) can exist before close.
   */
  finalize_signers: ({market_id}: {market_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Result<AttestedOutcome>>>

  /**
   * Construct and simulate a guardian_options transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Returns the guardian reason codes valid for `market_id` right now.
   */
  guardian_options: ({market_id}: {market_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Array<GuardianReason>>>

  /**
   * Construct and simulate a pending_guardian transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  pending_guardian: (options?: MethodOptions) => Promise<AssembledTransaction<Option<PendingGuardian>>>

  /**
   * Construct and simulate a propose_guardian transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Admin: proposes a new guardian, who must accept within 7 days.
   */
  propose_guardian: ({guardian}: {guardian: GuardianRef}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a propose_rotation transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Proposes a new member set and threshold for a committee, executable after rotation_delay.
   */
  propose_rotation: ({committee_id, members, threshold}: {committee_id: u64, members: Array<string>, threshold: u32}, options?: MethodOptions) => Promise<AssembledTransaction<Result<u64>>>

  /**
   * Construct and simulate a register_spec_v2 transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Reveals a rule committed to through a [`ResolutionSpecV2`] envelope.
   * The envelope must name this network and this resolver's market-core
   * (`DomainMismatch`), use a non-zero salt and the current `version`
   * (`InvalidConfig`), and hash to the market's commitment
   * (`SpecHashMismatch`). The inner rule is then validated and stored
   * exactly as the legacy entrypoints do.
   */
  register_spec_v2: ({market_id, spec}: {market_id: u64, spec: ResolutionSpecV2}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a set_bounty_token transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * #149: records the token that resolution bounties are escrowed in. It
   * must be market-core's collateral token, so bounties and market
   * collateral share one asset. Because the only accepted value is the
   * collateral address, this setter cannot repoint existing escrow at a
   * different token, and no entrypoint lets an admin withdraw escrow.
   */
  set_bounty_token: ({token}: {token: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a signature_weight transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Accumulated weight for `outcome` in `round` across both message
   * versions (issue #326).
   */
  signature_weight: ({market_id, round, outcome}: {market_id: u64, round: u32, outcome: AttestedOutcome}, options?: MethodOptions) => Promise<AssembledTransaction<u32>>

  /**
   * Construct and simulate a disable_attest_v1 transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * One-way switch that retires the v1 attestation message (issue #326):
   * afterwards `submit_signatures` returns `WrongMode` and only
   * `submit_signatures_v2` is accepted. Admin only; in deployment the
   * admin is the governance timelock, so the switch is itself delayed.
   * There is deliberately no way to turn v1 back on.
   */
  disable_attest_v1: (options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a escalation_attest transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Committee escalation: each member votes once; the first verdict to
   * gather `k` votes settles the dispute.
   */
  escalation_attest: ({market_id, member, verdict}: {market_id: u64, member: string, verdict: Verdict}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a resolve_price_for transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * #149: [`Resolver::resolve_price`] that pays the market's bounty to
   * `caller`. The payout happens in the same invocation that makes the
   * market final, so a call that fails also pays nothing.
   */
  resolve_price_for: ({caller, market_id}: {caller: string, market_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Result<Outcome>>>

  /**
   * Construct and simulate a settle_dispute_v2 transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * #344: `settle_dispute` for a committee guardian.
   */
  settle_dispute_v2: ({market_id, verdict, signers}: {market_id: u64, verdict: Verdict, signers: Array<string>}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a submit_signatures transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Counts Ed25519 signatures from a weighted committee. Permissionless: the
   * signatures, not the submitter, carry the authority. Each signature is
   * over the message built by `attestation_message`; non-members and keys
   * that already signed this round (for either outcome) are skipped, and a
   * single invalid signature aborts the whole batch, so submitters should
   * pre-filter with a verifier. Once the accumulated weight for `outcome`
   * first reaches the threshold a proposal is recorded and the dispute
   * window starts; later calls never move it.
   */
  submit_signatures: ({market_id, outcome, round, sigs}: {market_id: u64, outcome: Outcome, round: u32, sigs: Array<readonly [Buffer, Buffer]>}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a veto_guardian_act transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * A veto-committee member vetoes the market's scheduled guardian act.
   * At the committee threshold the act is cancelled.
   */
  veto_guardian_act: ({market_id, member}: {market_id: u64, member: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a accept_guardian_v2 transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The guardian-elect accepts; a committee needs threshold `signers`.
   */
  accept_guardian_v2: ({signers}: {signers: Array<string>}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a attest_v1_disabled transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Whether `disable_attest_v1` has run.
   */
  attest_v1_disabled: (options?: MethodOptions) => Promise<AssembledTransaction<boolean>>

  /**
   * Construct and simulate a cancel_proposal_v2 transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * #344: `cancel_proposal` for a committee guardian, whose `signers`
   * (each authorizing) must meet the committee threshold.
   */
  cancel_proposal_v2: ({market_id, reason, signers}: {market_id: u64, reason: GuardianReason, signers: Array<string>}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a claim_dispute_bond transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Pays a settled dispute's bond to its payee (the disputer, or the
   * market-core treasury when the proposal was upheld). Permissionless.
   */
  claim_dispute_bond: ({market_id}: {market_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a register_twap_spec transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Reveals a time-weighted-average price rule committed to as
   * `sha256(TWAP_SPEC_DOMAIN || XDR(TwapConfig))` (issue #27). Same
   * commit/reveal flow as [`register_scaled_price_spec`], with two
   * differences. First, the static validation
   * ([`validate_twap_rule`]): `window > 0`, `min_samples >= 2`,
   * `max_gap` in `(0, window]`, `threshold >= 0`. Second, feasibility is
   * checked *against the live feed*: the grid period only exists
   * on-chain, so registration calls `resolution()` on the configured
   * reflector and rejects `window / resolution > MAX_TWAP_SAMPLES` or
   * `min_samples > window / resolution` with `InvalidConfig`. This makes
   * the reflector required reachable at registration (a trapping feed
   * gives `PriceUnavailable`) — deliberate: an unresolvable TWAP market
   * is caught at reveal time, not at close.
   */
  register_twap_spec: ({market_id, spec}: {market_id: u64, spec: TwapConfig}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a pin_committee_epoch transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * #297: Permissionlessly pins the committee epoch for a market to the
   * epoch in force at `close_time`. Can be called by keepers right after
   * close, before any rotation lands. Idempotent: if already pinned, the
   * existing pin is kept. Must not run before close_time.
   */
  pin_committee_epoch: ({market_id}: {market_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Result<readonly [u64, u32]>>>

  /**
   * Construct and simulate a register_price_spec transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Reveals the resolution rule committed to at market creation. Anyone
   * may call this (there is no admin gate) because the only thing that
   * makes a spec acceptable is that it hashes to `market.resolution_hash`
   * — the commitment, not the caller, is the authority. Fails if a spec
   * was already registered for this market.
   */
  register_price_spec: ({market_id, spec}: {market_id: u64, spec: PriceConfig}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a resolution_deadline transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * When `expire_market` becomes callable for `market_id`: `close_time` plus
   * [`RESOLUTION_GRACE_SECS`]. Needs only market-core's `close_time`, so it
   * is known before (and without) a spec reveal.
   */
  resolution_deadline: ({market_id}: {market_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Result<u64>>>

  /**
   * Construct and simulate a set_evidence_config transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Configures the reasoning registry contract address and evidence policy (admin only).
   */
  set_evidence_config: ({registry, policy}: {registry: string, policy: EvidencePolicy}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a attest_with_evidence transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Attests to an outcome backed by an on-chain reasoning trace in reasoning-registry.
   */
  attest_with_evidence: ({market_id, signer, outcome, trace_id}: {market_id: u64, signer: string, outcome: AttestedOutcome, trace_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a committee_members_at transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * #297: View returning the members and threshold for a committee at a
   * specific epoch, from the `MemberAt` snapshot.
   */
  committee_members_at: ({committee_id, epoch}: {committee_id: u64, epoch: u32}, options?: MethodOptions) => Promise<AssembledTransaction<Result<readonly [Array<string>, u32]>>>

  /**
   * Construct and simulate a execute_guardian_act transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Permissionless after `eta`: re-checks the act's reason and performs
   * it. Returns `false` (and drops the act) if the reason no longer holds,
   * e.g. the feed recovered or the proposal is gone.
   */
  execute_guardian_act: ({market_id}: {market_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Result<boolean>>>

  /**
   * Construct and simulate a finalize_signers_for transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * #149: [`Resolver::finalize_signers`] that pays the market's bounty to
   * `caller`, with the same single-invocation guarantee as
   * [`Resolver::resolve_price_for`].
   */
  finalize_signers_for: ({caller, market_id}: {caller: string, market_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Result<AttestedOutcome>>>

  /**
   * Construct and simulate a guardian_void_market transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Guardian action: voids a market subject to verified on-chain reason codes and grace periods.
   */
  guardian_void_market: ({market_id, reason}: {market_id: u64, reason: GuardianReason}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a pending_guardian_act transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  pending_guardian_act: ({market_id}: {market_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Option<PendingGuardianAct>>>

  /**
   * Construct and simulate a register_hybrid_spec transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Registers a hybrid resolution specification (price feed with attested fallback).
   */
  register_hybrid_spec: ({market_id, spec}: {market_id: u64, spec: HybridConfig}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a register_signer_spec transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * See `register_price_spec` — same commit/reveal rule, signer mode.
   */
  register_signer_spec: ({market_id, spec}: {market_id: u64, spec: SignerConfig}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a submit_signatures_v2 transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Version 2 of [`Resolver::submit_signatures`] (issue #326): the signed
   * message is built by `attestation_message_v2`, whose outcome byte can
   * encode [`AttestedOutcome::Invalid`], so a weighted committee can void a
   * market whose question turned out to be unanswerable.
   * 
   * Same preconditions as v1. A key signs at most once per round across
   * every outcome *and* both message versions (no equivocation); v1 and v2
   * signatures for the same Yes/No outcome in one round add up. An
   * `Invalid` weight crossing the threshold displaces a pending Yes/No
   * proposal once, the same rule address-based signers follow. A v1
   * signature submitted here (or a v2 one to `submit_signatures`) fails
   * verification and aborts the batch, so pre-verify off-chain.
   */
  submit_signatures_v2: ({market_id, outcome, round, sigs}: {market_id: u64, outcome: AttestedOutcome, round: u32, sigs: Array<readonly [Buffer, Buffer]>}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a cancel_admin_transfer transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  cancel_admin_transfer: (options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a snapshot_twap_samples transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Permissionless TWAP sample snapshot (issue #321). Records the answers
   * of up to `min(max_reads, MAX_TWAP_SNAPSHOT_READS)` not-yet-stored grid
   * slots whose timestamp has already passed, so a TWAP market still
   * resolves after the feed's bounded history has aged its oldest records
   * out. `caller` only authorizes being recorded as the snapshotter.
   * 
   * - Allowed before close for slots already in the past: their answer is
   * final.
   * - Slots are read oldest first, because the oldest records age out of
   * the feed first.
   * - A record is validated as resolution would (`price > 0` else
   * `InvalidPrice`, `timestamp <= close_time` else `StalePrice`) and must
   * not be newer than its slot query (`StalePrice`); an invalid record
   * aborts the call and is never stored.
   * - "No record" is stored as `Missing` only once `slot_ts <= now - res`,
   * so a record that is about to be published is not frozen as absent.
   * - Markets revealed before the grid pin existed freeze the live
   * `resolution()` into `TwapGrid` on the first call.
   * 
   * Storing the correct answer early
   */
  snapshot_twap_samples: ({market_id, caller, max_reads}: {market_id: u64, caller: string, max_reads: u32}, options?: MethodOptions) => Promise<AssembledTransaction<Result<u32>>>

  /**
   * Construct and simulate a market_committee_epoch transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * #297: View returning the pinned (committee_id, epoch) for a market, or
   * `None` if not yet pinned.
   */
  market_committee_epoch: ({market_id}: {market_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Option<readonly [u64, u32]>>>

  /**
   * Construct and simulate a accept_market_core_role transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  accept_market_core_role: (options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a guardian_void_market_v2 transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * #344: `guardian_void_market` for a committee guardian.
   */
  guardian_void_market_v2: ({market_id, reason, signers}: {market_id: u64, reason: GuardianReason, signers: Array<string>}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a register_committee_spec transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Registers a reusable committee specification for `market_id`.
   */
  register_committee_spec: ({market_id, spec}: {market_id: u64, spec: CommitteeRef}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a register_hybrid_v2_spec transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Registers a hybrid V2 resolution specification (price feed with richer fallback).
   * 
   * Unlike `register_hybrid_spec`, the fallback can be a committee or a
   * weighted-key group, not only bare signers (issue #314).
   */
  register_hybrid_v2_spec: ({market_id, spec}: {market_id: u64, spec: HybridConfigV2}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a cancel_guardian_transfer transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  cancel_guardian_transfer: (options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a register_disputable_spec transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * See `register_price_spec` — same commit/reveal rule, signer mode whose
   * proposals can be challenged with a bond (see `dispute`).
   */
  register_disputable_spec: ({market_id, spec}: {market_id: u64, spec: DisputableSignerConfig}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a consent_resolver_migration transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Consent to migrate one market from this resolver to a newly wired resolver.
   * The market-core migration only succeeds while this resolver's address
   * authorizes the market-core call, so this entrypoint provides governance
   * acknowledgement from the resolver admin.
   */
  consent_resolver_migration: ({market_id, new_resolver}: {market_id: u64, new_resolver: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a register_scaled_price_spec transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Reveals a decimal-explicit price rule committed to as
   * `sha256(SCALED_SPEC_DOMAIN || XDR(ScaledPriceConfig))` (issue #26).
   * Same commit/reveal flow as [`register_price_spec`];
   * `threshold_decimals` above [`MAX_THRESHOLD_DECIMALS`] is
   * `InvalidConfig` (no `i128` scale factor exists that large). The
   * preimage is its own domain-tagged space rather than a
   * `ResolutionSpec` variant because PR #176 moved that enum to
   * `oracledesk-types` (edited only via maintainer follow-up; see ADR
   * 0001) — every existing `Price` / `Signers` / V2 commitment stays
   * byte-for-byte valid either way.
   */
  register_scaled_price_spec: ({market_id, spec}: {market_id: u64, spec: ScaledPriceConfig}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a register_weighted_key_spec transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * See `register_price_spec` — same commit/reveal rule, weighted Ed25519
   * committee that signs off-chain and is verified by `submit_signatures`.
   */
  register_weighted_key_spec: ({market_id, spec}: {market_id: u64, spec: WeightedKeyConfig}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

}
export class Client extends ContractClient {
  static async deploy<T = Client>(
        /** Constructor/Initialization Args for the contract's `__constructor` method */
        {admin, market_core}: {admin: string, market_core: string},
    /** Options for initializing a Client as well as for calling a method, with extras specific to deploying. */
    options: MethodOptions &
      Omit<ContractClientOptions, "contractId"> & {
        /** The hash of the Wasm blob, which must already be installed on-chain. */
        wasmHash: Buffer | string;
        /** Salt used to generate the contract's ID. Passed through to {@link Operation.createCustomContract}. Default: random. */
        salt?: Buffer | Uint8Array;
        /** The format used to decode `wasmHash`, if it's provided as a string. */
        format?: "hex" | "base64";
      }
  ): Promise<AssembledTransaction<T>> {
    return ContractClient.deploy({admin, market_core}, options)
  }
  constructor(public readonly options: ContractClientOptions) {
    super(
      new ContractSpec([ "AAAAAgAAAAAAAAAAAAAAB091dGNvbWUAAAAAAgAAAAAAAAAAAAAAA1llcwAAAAAAAAAAAAAAAAJObwAA",
        "AAAAAQAAAAAAAAAAAAAACVByaWNlRGF0YQAAAAAAAAIAAAAAAAAABXByaWNlAAAAAAAACwAAAAAAAAAJdGltZXN0YW1wAAAAAAAABg==",
        "AAAAAgAAAAAAAAAAAAAAC09yYWNsZUFzc2V0AAAAAAIAAAABAAAAAAAAAAdTdGVsbGFyAAAAAAEAAAATAAAAAQAAAAAAAAAFT3RoZXIAAAAAAAABAAAAEQ==",
        "AAAAAQAAAAAAAAAAAAAAC1ByaWNlQ29uZmlnAAAAAAUAAAAAAAAABWFzc2V0AAAAAAAH0AAAAAtPcmFjbGVBc3NldAAAAAAAAAAACWRpcmVjdGlvbgAAAAAAB9AAAAAOUHJpY2VEaXJlY3Rpb24AAAAAAAAAAAANbWF4X3N0YWxlbmVzcwAAAAAAAAYAAAAAAAAACXJlZmxlY3RvcgAAAAAAABMAAAAAAAAACXRocmVzaG9sZAAAAAAAAAs=",
        "AAAAAQAAAAAAAAAAAAAADFNpZ25lckNvbmZpZwAAAAMAAAAAAAAADmRpc3B1dGVfd2luZG93AAAAAAAGAAAAAAAAAAdzaWduZXJzAAAAA+oAAAATAAAAAAAAAAl0aHJlc2hvbGQAAAAAAAAE",
        "AAAAAgAAAAAAAAAAAAAADlByaWNlRGlyZWN0aW9uAAAAAAAEAAAAAAAAAAAAAAAFQWJvdmUAAAAAAAAAAAAAAAAAAAlBdE9yQWJvdmUAAAAAAAAAAAAAAAAAAAVCZWxvdwAAAAAAAAAAAAAAAAAACUF0T3JCZWxvdwAAAA==",
        "AAAABQAAAAAAAAAAAAAAEEFkbWluVHJhbnNmZXJyZWQAAAABAAAAEWFkbWluX3RyYW5zZmVycmVkAAAAAAAAAgAAAAAAAAADb2xkAAAAABMAAAAAAAAAAAAAAANuZXcAAAAAEwAAAAAAAAAC",
        "AAAABQAAAAAAAAAAAAAAFUFkbWluVHJhbnNmZXJQcm9wb3NlZAAAAAAAAAEAAAAXYWRtaW5fdHJhbnNmZXJfcHJvcG9zZWQAAAAAAQAAAAAAAAAJbmV3X2FkbWluAAAAAAAAEwAAAAAAAAAC",
        "AAAABQAAAAAAAAAAAAAAFkFkbWluVHJhbnNmZXJDYW5jZWxsZWQAAAAAAAEAAAAYYWRtaW5fdHJhbnNmZXJfY2FuY2VsbGVkAAAAAAAAAAI=",
        "AAAABAAAAAAAAAAAAAAABUVycm9yAAAAAAAASQAAAAAAAAAOTm90SW5pdGlhbGl6ZWQAAAAAA+kAAAAAAAAADFVuYXV0aG9yaXplZAAAA+oAAAAAAAAADUludmFsaWRDb25maWcAAAAAAAPrAAAAAAAAABdNYXJrZXRBbHJlYWR5Q29uZmlndXJlZAAAAAPsAAAAAAAAABNNYXJrZXROb3RDb25maWd1cmVkAAAAA+0AAAAAAAAACVdyb25nTW9kZQAAAAAAA+4AAAAAAAAAD01hcmtldE5vdENsb3NlZAAAAAPvAAAAAAAAABBQcmljZVVuYXZhaWxhYmxlAAAD8AAAAAAAAAAKU3RhbGVQcmljZQAAAAAD8QAAAAAAAAAMSW52YWxpZFByaWNlAAAD8gAAAAAAAAAJTm90U2lnbmVyAAAAAAAD8wAAAAAAAAAPQWxyZWFkeUF0dGVzdGVkAAAAA/QAAAAAAAAAE1RocmVzaG9sZE5vdFJlYWNoZWQAAAAD9QAAAAAAAAANRGlzcHV0ZUFjdGl2ZQAAAAAAA/YAAAAAAAAAEURpc3B1dGVXaW5kb3dPcGVuAAAAAAAD9wAAAAAAAAAKTm9Qcm9wb3NhbAAAAAAD+AAAAAAAAAAQQWxyZWFkeUZpbmFsaXplZAAAA/kAAAAAAAAAEFNwZWNIYXNoTWlzbWF0Y2gAAAP6AAAAAAAAABJEZWFkbGluZU5vdFJlYWNoZWQAAAAAA/sAAAAAAAAAE1Jlc29sdXRpb25BdmFpbGFibGUAAAAD/AAAAAAAAAAORG9tYWluTWlzbWF0Y2gAAAAAA/0AAAAAAAAAClN0YWxlUm91bmQAAAAAA/4AAAAAAAAAEVRvb01hbnlTaWduYXR1cmVzAAAAAAAD/wAAAAAAAAATRGlzcHV0ZVdpbmRvd0Nsb3NlZAAAAAQAAAAAAAAAAAlOb0Rpc3B1dGUAAAAAAAQBAAAAAAAAABFDb21taXR0ZWVOb3RGb3VuZAAAAAAABAIAAAAAAAAAD1JvdGF0aW9uUGVuZGluZwAAAAQDAAAAAAAAABBSb3RhdGlvbk5vdFJlYWR5AAAEBAAAAAAAAAAVUm90YXRpb25Cb3VuZEV4Y2VlZGVkAAAAAAAEBQAAAAAAAAAPRHVwbGljYXRlTWVtYmVyAAAABAYAAAAAAAAAEUNvbW1pdHRlZVRvb0xhcmdlAAAAAAAEBwAAAAAAAAAQRXZpZGVuY2VEaXNhYmxlZAAABAgAAAAAAAAAEEV2aWRlbmNlUmVxdWlyZWQAAAQJAAAAAAAAABBFdmlkZW5jZU5vdEZvdW5kAAAECgAAAAAAAAAWRXZpZGVuY2VBdXRob3JNaXNtYXRjaAAAAAAECwAAAAAAAAAWRXZpZGVuY2VNYXJrZXRNaXNtYXRjaAAAAAAEDAAAAAAAAAAQRXZpZGVuY2VUb29FYXJseQAABA0AAAAAAAAAE0V2aWRlbmNlQWxyZWFkeVVzZWQAAAAEDgAAAAAAAAASR3VhcmRpYW5Ob3RBbGxvd2VkAAAAAAQPAAAAAAAAAA5Ub29NYW55Q2FuY2VscwAAAAAEEAAAAAAAAAAOU25hcHNob3RFeGlzdHMAAAAABBEAAABEYGFjY2VwdF9hZG1pbmAvYGNhbmNlbF9hZG1pbl90cmFuc2ZlcmAgY2FsbGVkIHdpdGggbm90aGluZyBwcm9wb3NlZC4AAAAOTm9QZW5kaW5nQWRtaW4AAAAABBIAAABDQSBwcm9wb3NlZCBhZG1pbiBoYW5kb3ZlciB3YXMgbm90IGFjY2VwdGVkIHdpdGhpbiBpdHMgYGV4cGlyZXNfYXRgLgAAAAATUGVuZGluZ0FkbWluRXhwaXJlZAAAAAQTAAAANyMxNDk6IGEgYm91bnR5IG9wZXJhdGlvbiByYW4gYmVmb3JlIGBzZXRfYm91bnR5X3Rva2VuYC4AAAAAEUJvdW50eVRva2VuTm90U2V0AAAAAAAEFAAAACYjMTQ5OiBib3VudHkgYW1vdW50cyBtdXN0IGJlIHBvc2l0aXZlLgAAAAAADUludmFsaWRCb3VudHkAAAAAAAQVAAAAQCMxNDk6IGJvdW50aWVzIGFyZSBmdW5kZWQgb25seSBiZWZvcmUgdGhlIG1hcmtldCdzIGBjbG9zZV90aW1lYC4AAAATQm91bnR5RnVuZGluZ0Nsb3NlZAAAAAQWAAAAXyMxNDk6IGEgbWFya2V0J3MgZXNjcm93IGhhcyBvbmUgZnVuZGVyOyBhbnkgb3RoZXIgYWRkcmVzcyBjYW4gbmVpdGhlcgp0b3AgaXQgdXAgbm9yIHJlY2xhaW0gaXQuAAAAABRCb3VudHlGdW5kZXJNaXNtYXRjaAAABBcAAAArIzE0OTogbm8gYm91bnR5IHdhcyBmdW5kZWQgZm9yIHRoaXMgbWFya2V0LgAAAAAITm9Cb3VudHkAAAQYAAAAPiMxNDk6IGEgYm91bnR5IGNhbiBiZSByZWNsYWltZWQgb25seSBvbmNlIHRoZSBtYXJrZXQgaXMgZmluYWwuAAAAAAAOQm91bnR5Tm90RmluYWwAAAAABBkAAAA9IzUxNDogYSBuZXcgZnVuZGVyJ3MgZmlyc3QgY29udHJpYnV0aW9uIGlzIGJlbG93IHRoZSBtaW5pbXVtLgAAAAAAABJCb3VudHlCZWxvd01pbmltdW0AAAAABCEAAAAxIzUxNDogdGhlIHBlci1tYXJrZXQgZnVuZGVyIGNhcCBoYXMgYmVlbiByZWFjaGVkLgAAAAAAABFCb3VudHlGdW5kZXJzRnVsbAAAAAAABCIAAAA6IzM0NDogYSBndWFyZGlhbiBhY3QgaXMgYWxyZWFkeSBzY2hlZHVsZWQgZm9yIHRoaXMgbWFya2V0LgAAAAAAEkd1YXJkaWFuQWN0UGVuZGluZwAAAAAEGgAAADMjMzQ0OiBubyBndWFyZGlhbiBhY3QgaXMgc2NoZWR1bGVkIGZvciB0aGlzIG1hcmtldC4AAAAAFE5vUGVuZGluZ0d1YXJkaWFuQWN0AAAEGwAAADUjMzQ0OiB0aGUgc2NoZWR1bGVkIGFjdCdzIGBldGFgIGhhcyBub3QgYmVlbiByZWFjaGVkLgAAAAAAABNHdWFyZGlhbkFjdE5vdFJlYWR5AAAABBwAAABJIzM0NDogYGFjY2VwdF9ndWFyZGlhbmAvYGNhbmNlbF9ndWFyZGlhbl90cmFuc2ZlcmAgd2l0aCBub3RoaW5nIHByb3Bvc2VkLgAAAAAAABFOb1BlbmRpbmdHdWFyZGlhbgAAAAAABB0AAAAkIzM0NDogdGhlIGd1YXJkaWFuIHByb3Bvc2FsIGV4cGlyZWQuAAAAFlBlbmRpbmdHdWFyZGlhbkV4cGlyZWQAAAAABB4AAAA3IzM0NDogdGhlIGNhbGxlciBpcyBub3QgYSBtZW1iZXIgb2YgdGhlIHZldG8gY29tbWl0dGVlLgAAAAANTm90VmV0b01lbWJlcgAAAAAABB8AAAAzIzM0NDogdGhpcyBtZW1iZXIgYWxyZWFkeSB2ZXRvZWQgdGhlIHNjaGVkdWxlZCBhY3QuAAAAAA1BbHJlYWR5VmV0b2VkAAAAAAAEIAAAAAAAAAAYTWFya2V0Q29yZU1hcmtldE5vdEZvdW5kAAAETQAAAAAAAAASTWFya2V0Q29yZU5vdEZpbmFsAAAAAAROAAAAAAAAABdNYXJrZXRDb3JlTWFya2V0Tm90T3BlbgAAAARPAAAAAAAAABZNYXJrZXRDb3JlTWFya2V0Q2xvc2VkAAAAAARQAAAAAAAAAB9NYXJrZXRDb3JlSW5zdWZmaWNpZW50TGlxdWlkaXR5AAAABFEAAAAAAAAAHE1hcmtldENvcmVJbnN1ZmZpY2llbnRTaGFyZXMAAARSAAAAAAAAABhNYXJrZXRDb3JlQWxyZWFkeUNsYWltZWQAAARTAAAAAAAAABlNYXJrZXRDb3JlTm90aGluZ1RvUmVkZWVtAAAAAAAEVAAAAAAAAAAXTWFya2V0Q29yZUludmFsaWRBbW91bnQAAAAEVQAAAAAAAAASTWFya2V0Q29yZU92ZXJmbG93AAAAAARWAAAAAAAAABpNYXJrZXRDb3JlU2xpcHBhZ2VFeGNlZWRlZAAAAAAEVwAAAAAAAAAUTWFya2V0Q29yZUNhbGxGYWlsZWQAAARYAAAAAAAAABJSZWdpc3RyeUNhbGxGYWlsZWQAAAAABFkAAABHbWFya2V0LWNvcmUgYE5vdENsb3NlZFlldGA6IGByZXNvbHZlYCBiZWZvcmUgdGhlIG1hcmtldCdzIGBjbG9zZV90aW1lYC4AAAAAFk1hcmtldENvcmVOb3RDbG9zZWRZZXQAAAAABFoAAABkbWFya2V0LWNvcmUgYE5vdEluaXRpYWxpemVkYDogYHJlc29sdmVgL2B2b2lkX21hcmtldGAvYGdldF9jb25maWdgCm9uIGEgY29yZSB3aXRoIG5vIHJlc29sdmVyIHdpcmVkLgAAABhNYXJrZXRDb3JlTm90SW5pdGlhbGl6ZWQAAARb",
        "AAAAAAAAAAAAAAAFYWRtaW4AAAAAAAAAAAAAAQAAA+kAAAATAAAAAw==",
        "AAAAAAAAAKBQdXJlIHZpZXc6IG5vIFRUTCBleHRlbnNpb25zLiBUaGUgaW5zdGFuY2UgYW5kIHRoZSBtYXJrZXQncyBlbnRyaWVzCmFyZSBrZXB0IGFsaXZlIGJ5IHRoZSBtdXRhdGluZyBlbnRyeXBvaW50cyBhYm92ZSwgc28gYSB2aWV3LW9ubHkKc2ltdWxhdGlvbiBzdGF5cyByZWFkLW9ubHkuAAAABXN0YXRlAAAAAAAAAQAAAAAAAAAJbWFya2V0X2lkAAAAAAAABgAAAAEAAAfQAAAAD1Jlc29sdXRpb25TdGF0ZQA=",
        "AAAAAgAAAD5UaGUgZXNjYWxhdGlvbiBhdXRob3JpdHkncyBydWxpbmcuIGBJbnZhbGlkYCB2b2lkcyB0aGUgbWFya2V0LgAAAAAAAAAAAAdWZXJkaWN0AAAAAAMAAAAAAAAAAAAAAANZZXMAAAAAAAAAAAAAAAACTm8AAAAAAAAAAAAAAAAAB0ludmFsaWQA",
        "AAAAAAAAAy1SZWNvcmRzIGBzaWduZXJgJ3Mgdm90ZSBmb3IgYG91dGNvbWVgIChhbGxvd2VkIG9ubHkgb25jZSBgY2xvc2VfdGltZWAKaGFzIHBhc3NlZCkuIGBJbnZhbGlkYCBjbGFpbXMgdGhlIHF1ZXN0aW9uIGlzIHVuYW5zd2VyYWJsZTsgYW4KYEludmFsaWRgIHByb3Bvc2FsIGZpbmFsaXplcyBieSB2b2lkaW5nIHRoZSBtYXJrZXQuCgpTcGxpdCB2b3RlczogZXZlcnkgb3V0Y29tZSwgYEludmFsaWRgIGluY2x1ZGVkLCBoYXMgaXRzIG93biBjb3VudGVyLAphbmQgYSBzaWduZXIgaXMgZGVkdXBsaWNhdGVkIHBlciBgKG91dGNvbWUsIHNpZ25lcilgLCBzbyBvbmUgc2lnbmVyIG1heQphdHRlc3Qgc2V2ZXJhbCBvdXRjb21lcyAoZXhpc3RpbmcgYmVoYXZpb3VyLCBleHRlbmRlZCB0byBgSW52YWxpZGApLgpUaGUgZmlyc3Qgb3V0Y29tZSB0byByZWFjaCB0aHJlc2hvbGQgYmVjb21lcyB0aGUgcHJvcG9zYWwgYW5kIGxhdGVyCmBZZXNgL2BOb2AgcXVvcnVtcyBuZXZlciBtb3ZlIGl0LiBUaGUgb25lIGV4Y2VwdGlvbjogYEludmFsaWRgIHJlYWNoaW5nCnRocmVzaG9sZCByZXBsYWNlcyBhIHBlbmRpbmcgYFllc2AvYE5vYCBwcm9wb3NhbCBhbmQgcmVzdGFydHMgdGhlCmRpc3B1dGUgd2luZG93LCBiZWNhdXNlIGEgcXVvcnVtIHNheWluZyB0aGUgcXVlc3Rpb24gY2Fubm90IGJlCmFuc3dlcmVkIG91dHJhbmtzIGFuIGFuc3dlciB0byBpdC4gQW4gYEludmFsaWRgIHByb3Bvc2FsIGlzIG5ldmVyCnJlcGxhY2VkLiAoUmVxdWlyaW5nIGBJbnZhbGlkYCB0byBiZWF0IGV2ZXJ5IG90aGVyIGNvdW50IGlzIGEgcG9zc2libGUKZm9sbG93LXVwLikAAAAAAAAGYXR0ZXN0AAAAAAADAAAAAAAAAAltYXJrZXRfaWQAAAAAAAAGAAAAAAAAAAZzaWduZXIAAAAAABMAAAAAAAAAB291dGNvbWUAAAAH0AAAAA9BdHRlc3RlZE91dGNvbWUAAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAgAAAAAAAAAAAAAACFJ1bGVLaW5kAAAACAAAAAAAAAAAAAAABVByaWNlAAAAAAAAAAAAAAAAAAAHU2lnbmVycwAAAAAAAAAAAAAAAAxXZWlnaHRlZEtleXMAAAAAAAAAAAAAABFTaWduZXJzRGlzcHV0YWJsZQAAAAAAAAAAAAAAAAAACUNvbW1pdHRlZQAAAAAAAAAAAAAAAAAABkh5YnJpZAAAAAAAAAAAAAAAAAALU2NhbGVkUHJpY2UAAAAAAAAAAAAAAAAEVHdhcA==",
        "AAAAAgAAATtXaGljaCBraW5kIG9mIHJlc29sdXRpb24gcnVsZSBhIG1hcmtldCBoYXMgKnJldmVhbGVkKiwgYXMgcmVhZCBieQpbYFJlc29sdmVyOjpzcGVjX2tpbmRgXS4gYFJlc29sdXRpb25TdGF0ZWAgY2Fubm90IHRlbGwgInJldmVhbGVkIiBmcm9tICJub3QKcmV2ZWFsZWQiOiBhIHJldmVhbGVkIHByaWNlIG9yIHNpZ25lciBtYXJrZXQgc3RpbGwgcmVhZHMgYFVuY29uZmlndXJlZGAKdW50aWwgaXQgaXMgZmluYWxpemVkLCBkaXNwdXRlZCBvciByZXNldCwgc28gdGhlIGtpbmQgaXMgZGVyaXZlZCBmcm9tIHdoaWNoCnNwZWMgZW50cnkgZXhpc3RzICgjMjczKS4AAAAAAAAAAAhTcGVjS2luZAAAAAoAAAAAAAAAKk5vIHNwZWMgaGFzIGJlZW4gcmV2ZWFsZWQgZm9yIHRoaXMgbWFya2V0LgAAAAAABE5vbmUAAAAAAAAAAAAAAAVQcmljZQAAAAAAAAAAAAAAAAAAC1NjYWxlZFByaWNlAAAAAAAAAAAAAAAABFR3YXAAAAAAAAAAAAAAAAdTaWduZXJzAAAAAAAAAAAAAAAACkRpc3B1dGFibGUAAAAAAAAAAAAAAAAADFdlaWdodGVkS2V5cwAAAAAAAAAAAAAACUNvbW1pdHRlZQAAAAAAAAAAAABIQSBoeWJyaWQgcHJpY2UtdGhlbi1zaWduZXJzIG1hcmtldCwgYmVmb3JlIGFuZCBhZnRlciBpdHMgZmFsbGJhY2sgb3BlbnMuAAAABkh5YnJpZAAAAAAAAAAAAEVFeHRlbmRlZCBoeWJyaWQgd2l0aCBjb21taXR0ZWUgb3Igd2VpZ2h0ZWQta2V5IGZhbGxiYWNrIChpc3N1ZSAjMzE0KS4AAAAAAAAISHlicmlkVjI=",
        "AAAAAgAAAQZPbmUgVFdBUCBncmlkIHNsb3QncyBhbnN3ZXIgKGlzc3VlICMzMjEpOiB0aGUgcmVjb3JkIHRoZSBmZWVkIHJldHVybmVkIGZvcgp0aGUgc2xvdCBxdWVyeSwgb3IgYE1pc3NpbmdgIHdoZW4gaXQgcmV0dXJuZWQgbm9uZS4gU3RvcmVkIGJ5CmBzbmFwc2hvdF90d2FwX3NhbXBsZXNgIGFuZCByZXBsYXllZCBieSBgdHdhcF9vdXRjb21lYCBpbiBwbGFjZSBvZiBhIGxpdmUKcmVhZCwgc28gc3RvcmVkIGFuZCBsaXZlIHNsb3RzIGFyZSBpbnRlcmNoYW5nZWFibGUuAAAAAAAAAAAACFR3YXBTbG90AAAAAgAAAAAAAAAAAAAAB01pc3NpbmcAAAAAAQAAAAAAAAAGUmVjb3JkAAAAAAABAAAH0AAAAAlQcmljZURhdGEAAAA=",
        "AAAAAAAAAmBDaGFsbGVuZ2VzIHRoZSBjdXJyZW50IHByb3Bvc2FsIG9mIGEgYFNpZ25lcnNEaXNwdXRhYmxlYCBtYXJrZXQgd2hpbGUKaXRzIGRpc3B1dGUgd2luZG93IGlzIHN0aWxsIG9wZW4gKHN0cmljdGx5IGJlZm9yZSBgcHJvcG9zZWRfYXQgKwpkaXNwdXRlX3dpbmRvd2AsIHRoZSBpbnN0YW50IGBmaW5hbGl6ZV9zaWduZXJzYCBiZWNvbWVzIGNhbGxhYmxlKS4gVGhlCmRpc3B1dGVyIGVzY3Jvd3MgYGRpc3B1dGVfYm9uZGAgb2YgdGhlIGNvbGxhdGVyYWwgdG9rZW4sIHdoaWNoIGZyZWV6ZXMKZmluYWxpemF0aW9uIHVudGlsIHRoZSBlc2NhbGF0aW9uIGF1dGhvcml0eSBydWxlcyBvcgpgZXNjYWxhdGlvbl90aW1lb3V0YCBsYXBzZXMuIGBhbHRlcm5hdGl2ZWAgaXMgdGhlIG91dGNvbWUgdGhlIGRpc3B1dGVyCmNsYWltcyBpcyBjb3JyZWN0IChgTm9uZWA6IHRoZSBtYXJrZXQgaXMgaW52YWxpZCk7IGl0IG9ubHkgaW5mb3JtcyB0aGUKcnVsaW5nIGFuZCBtdXN0IGRpZmZlciBmcm9tIHRoZSBwcm9wb3NhbCAoc28gYE5vbmVgIGlzIHJlamVjdGVkIGZvciBhbgpgSW52YWxpZGAgcHJvcG9zYWwpLiBUaGUgZGlzcHV0ZXIgbWF5IGFsc28gYmUgYSBwcm9wb3Npbmcgc2lnbmVyLgAAAAdkaXNwdXRlAAAAAAMAAAAAAAAACW1hcmtldF9pZAAAAAAAAAYAAAAAAAAACGRpc3B1dGVyAAAAEwAAAAAAAAALYWx0ZXJuYXRpdmUAAAAD6AAAB9AAAAAHT3V0Y29tZQAAAAABAAAD6QAAAAIAAAAD",
        "AAAABQAAAAAAAAAAAAAACEF0dGVzdGVkAAAAAQAAAAhhdHRlc3RlZAAAAAUAAAAAAAAACW1hcmtldF9pZAAAAAAAAAYAAAABAAAAAAAAAAZzaWduZXIAAAAAABMAAAABAAAAAAAAAAdvdXRjb21lAAAAB9AAAAAPQXR0ZXN0ZWRPdXRjb21lAAAAAAAAAAAAAAAACHRyYWNlX2lkAAAD6AAAAAYAAAAAAAAAAAAAAAVjb3VudAAAAAAAAAQAAAAAAAAAAg==",
        "AAAABQAAAAAAAAAAAAAACERpc3B1dGVkAAAAAQAAAAhkaXNwdXRlZAAAAAQAAAAAAAAACW1hcmtldF9pZAAAAAAAAAYAAAABAAAAAAAAAAhkaXNwdXRlcgAAABMAAAAAAAAAAAAAAARib25kAAAACwAAAAAAAABJV2hhdCB0aGUgZGlzcHV0ZXIgY2xhaW1zIGlzIGNvcnJlY3Q7IGBOb25lYCBjbGFpbXMgdGhlIG1hcmtldCBpcyBpbnZhbGlkLgAAAAAAAAthbHRlcm5hdGl2ZQAAAAPoAAAH0AAAAAdPdXRjb21lAAAAAAAAAAAC",
        "AAAAAQAAAEhSZXVzYWJsZSBjb21taXR0ZWUgbWFuYWdlZCBieSBhbiBhZG1pbiB1bmRlciB0aW1lLWxvY2tlZCByb3RhdGlvbiBydWxlcy4AAAAAAAAACUNvbW1pdHRlZQAAAAAAAAUAAAAAAAAABWFkbWluAAAAAAAAEwAAAAAAAAAFZXBvY2gAAAAAAAAEAAAAAAAAAAdtZW1iZXJzAAAAA+oAAAATAAAAAAAAAA5yb3RhdGlvbl9kZWxheQAAAAAABgAAAAAAAAAJdGhyZXNob2xkAAAAAAAABA==",
        "AAAAAAAAAD1UaGUgZ2xvYmFsIGd1YXJkaWFuOyBgTm9uZWAgbWVhbnMgdGhlIGFkbWluIGFjdHMgYXMgZ3VhcmRpYW4uAAAAAAAACGd1YXJkaWFuAAAAAAAAAAEAAAPoAAAH0AAAAAtHdWFyZGlhblJlZgA=",
        "AAAAAAAAAC1UaGUgcHJpY2UgcGlubmVkIGJ5IGBzbmFwc2hvdF9wcmljZWAsIGlmIGFueS4AAAAAAAAIc25hcHNob3QAAAABAAAAAAAAAAltYXJrZXRfaWQAAAAAAAAGAAAAAQAAA+gAAAfQAAAADVByaWNlU25hcHNob3QAAAA=",
        "AAAAAQAAACUjNTE0OiBtdWx0aS1mdW5kZXIgYm91bnR5IHBvb2wgc3RhdGUuAAAAAAAAAAAAAApCb3VudHlQb29sAAAAAAADAAAAAAAAAAdmdW5kZXJzAAAAAAQAAAAAAAAABnN0YXR1cwAAAAAH0AAAAAxCb3VudHlTdGF0dXMAAAAAAAAABXRvdGFsAAAAAAAACw==",
        "AAAAAgAAADZXaGljaCByZXNvbHV0aW9uIHBhdGggYSBtYXJrZXQgd2FzIG9uIHdoZW4gaXQgZXhwaXJlZC4AAAAAAAAAAAAKRXhwaXJ5TW9kZQAAAAAAAwAAAAAAAAAAAAAAClVucmV2ZWFsZWQAAAAAAAAAAAAAAAAABVByaWNlAAAAAAAAAAAAAAAAAAAHU2lnbmVycwA=",
        "AAAAAQAABABUaW1lLXdlaWdodGVkLWF2ZXJhZ2UgcHJpY2UgcnVsZSAoaXNzdWUgIzI3KS4gVGhlIG1hcmtldCBzZXR0bGVzIG9uIHRoZQphdmVyYWdlIG9mIHRoZSBmZWVkJ3MgcmVjb3JkcyBvdmVyIGEgd2luZG93IGVuZGluZyBhdCBgY2xvc2VfdGltZWAKaW5zdGVhZCBvZiBhIHNpbmdsZSBwcmludDogYSBtYW5pcHVsYXRlZCBvciBhbm9tYWxvdXMgY2xvc2UgcmVjb3JkIGNhbiBubwpsb25nZXIgZGVjaWRlIHRoZSBtYXJrZXQgb24gaXRzIG93bi4gTGlrZSB0aGUgbGVnYWN5IFtgUHJpY2VDb25maWdgXSAoYW5kCnVubGlrZSBbYFNjYWxlZFByaWNlQ29uZmlnYF0sIGlzc3VlICMyNikgdGhlIGB0aHJlc2hvbGRgIGlzIGluCmZlZWQtbmF0aXZlIHVuaXRzIOKAlCB0aGUgVFdBUCBpcyBhIHJhdy1wcmljZSBhdmVyYWdlIOKAlCBhbmQgdGhlIGNvbW1pdHRlZApjb21wYXJpc29uIGFwcGxpZXMgdG8gdGhlIGZsb29yZWQgYXZlcmFnZSAoc2VlIGB0d2FwX291dGNvbWVgIGFuZCBBRFIKMDAwMSkuIGBtaW5fc2FtcGxlc2AvYG1heF9nYXBgIGVuY29kZSBob3cgbXVjaCBvZiB0aGUgd2luZG93IHRoZSBmZWVkCm11c3QgYWN0dWFsbHkgaGF2ZSBmaWxsZWQ6IHJlc29sdXRpb24gaXMgcmVqZWN0ZWQgKGBTdGFsZVByaWNlYCkgYmVsb3cKYG1pbl9zYW1wbGVzYCBwcmVzZW50IHJlY29yZHMgb3Igd2hlbiBhbnkgZ2FwIOKAlCB3aW5kb3cgc3RhcnQgdG8gZmlyc3QKc2FtcGxlLCBjb25zZWN1dGl2ZSBzYW1wbGVzLCBvciBsYXN0IHNhbXBsZSB0byBgY2xvc2VfdGltZWAg4oCUIGV4Y2VlZHMKYG1heF9nYXBgLgoKU2FtZSBjYW5vbmljYWwtaG9tZSBub3RlIGFzIFtgU2NhbGVkUHJpY2VDb25maWdgXTogdGhpcyBpcyBhCnJlc29sdmVyLWxvY2FsIHR5cGUgY29tbWl0dGluZyB0aHJvdWdoIGEgZG9tYWluLXRhZ2dlZCBwcmVpbWFnZQooW2B0d2FwX3NwZWNfaGFzaGBdKSBiZWNhdXNlIFBSICMxNzYgZnJvemUgYG9yYWNsZWRlc2stdHlwZXNgJwpgUmVzb2x1dGlvblNwZWNgIGFzIHRoZSBzaGFyZWQgZW51bSByb3V0ZXIgAAAAAAAAAApUd2FwQ29uZmlnAAAAAAAHAAAAAAAAAAVhc3NldAAAAAAAB9AAAAALT3JhY2xlQXNzZXQAAAAAAAAAAAlkaXJlY3Rpb24AAAAAAAfQAAAADlByaWNlRGlyZWN0aW9uAAAAAAAAAAAAB21heF9nYXAAAAAABgAAAAAAAAALbWluX3NhbXBsZXMAAAAABAAAAAAAAAAJcmVmbGVjdG9yAAAAAAAAEwAAAAAAAAAJdGhyZXNob2xkAAAAAAAACwAAAAAAAAAGd2luZG93AAAAAAAG",
        "AAAAAQAAAJAjMzQ0OiBndWFyZGlhbiBhY3RzIG9uIG1hcmtldHMgd2l0aCBgc2V0c19taW50ZWQgPj0gdGhyZXNob2xkX3NldHNgIGFyZQpkZWxheWVkIGJ5IGBkZWxheV9zZWNzYCBhbmQgY2FuIGJlIHZldG9lZCBieSBgY29tbWl0dGVlX2lkYCdzIHRocmVzaG9sZC4AAAAAAAAAClZldG9Db25maWcAAAAAAAMAAAAAAAAADGNvbW1pdHRlZV9pZAAAAAYAAAAAAAAACmRlbGF5X3NlY3MAAAAAAAYAAAAAAAAADnRocmVzaG9sZF9zZXRzAAAAAAAL",
        "AAAAAAAAAAAAAAAJcnVsZV9raW5kAAAAAAAAAQAAAAAAAAAJbWFya2V0X2lkAAAAAAAABgAAAAEAAAPoAAAH0AAAAAhSdWxlS2luZA==",
        "AAAAAAAAAS9XaGljaCBraW5kIG9mIHJ1bGUgYG1hcmtldF9pZGAgaGFzIHJldmVhbGVkIChgU3BlY0tpbmQ6Ok5vbmVgIGJlZm9yZSBhbnkKcmV2ZWFsKS4gRXhpc3RlbmNlIGNoZWNrcyBvbmx5IChgaGFzYCksIHNvIHRoZSByZWFkIGZvb3RwcmludCBzdGF5cwptaW5pbWFsOyBhIG1pc3Npbmcgb3IgYXJjaGl2ZWQgZW50cnkgcmVhZHMgYXMgYE5vbmVgLCBpdCBuZXZlciBwYW5pY3MuCk5lZWRlZCBiZWNhdXNlIGBzdGF0ZSgpYCBzdGF5cyBgVW5jb25maWd1cmVkYCBmb3IgYSByZXZlYWxlZCBwcmljZSBvcgpzaWduZXIgbWFya2V0ICgjMjczKS4AAAAACXNwZWNfa2luZAAAAAAAAAEAAAAAAAAACW1hcmtldF9pZAAAAAAAAAYAAAABAAAH0AAAAAhTcGVjS2luZA==",
        "AAAAAAAAADFUaGUgZ3JpZCBwZXJpb2QgcGlubmVkIGZvciBhIFRXQVAgbWFya2V0LCBpZiBhbnkuAAAAAAAACXR3YXBfZ3JpZAAAAAAAAAEAAAAAAAAACW1hcmtldF9pZAAAAAAAAAYAAAABAAAD6AAAAAQ=",
        "AAAABQAAAEEjMTQ5OiBhIG1hcmtldCdzIGJvdW50eSB3YXMgcGFpZCB0byB0aGUgY2FsbGVyIHRoYXQgZmluYWxpemVkIGl0LgAAAAAAAAAAAAAKQm91bnR5UGFpZAAAAAAAAQAAAAtib3VudHlfcGFpZAAAAAADAAAAAAAAAAltYXJrZXRfaWQAAAAAAAAGAAAAAQAAAAAAAAAGY2FsbGVyAAAAAAATAAAAAAAAAAAAAAAGYW1vdW50AAAAAAALAAAAAAAAAAI=",
        "AAAAAgAAAJMjMzQ0OiB3aG8gbWF5IGFjdCBhcyBndWFyZGlhbi4gQSBjb21taXR0ZWUgZ3VhcmRpYW4gaXMgYSBjb21taXR0ZWUgb2YgdGhlCnJlc29sdmVyJ3Mgb3duIHJlZ2lzdHJ5IGFuZCBhY3RzIHdpdGggYHRocmVzaG9sZGAgb2YgaXRzIGN1cnJlbnQgbWVtYmVycy4AAAAAAAAAAAtHdWFyZGlhblJlZgAAAAACAAAAAQAAAAAAAAAHQWRkcmVzcwAAAAABAAAAEwAAAAEAAAAAAAAACUNvbW1pdHRlZQAAAAAAAAEAAAAG",
        "AAAAAQAAAGFFdmVyeXRoaW5nIHRoZSB0cmVhc3VyeSdzIHByZS10cmFkZSByZXNvbHZhYmlsaXR5IGNoZWNrIG5lZWRzLCBpbiBvbmUKY3Jvc3MtY29udHJhY3QgY2FsbCAoIzI3MykuAAAAAAAAAAAAAAtUcmFkZVN0YXR1cwAAAAAFAAAAGW1hcmtldC1jb3JlIGBjbG9zZV90aW1lYC4AAAAAAAAKY2xvc2VfdGltZQAAAAAABgAAAExgY2xvc2VfdGltZSArIFJFU09MVVRJT05fR1JBQ0VfU0VDU2A6IHdoZW4gYGV4cGlyZV9tYXJrZXRgIGJlY29tZXMgY2FsbGFibGUuAAAACGRlYWRsaW5lAAAABgAAAD5BIHNpZ25lciBwcm9wb3NhbCBpcyBwZW5kaW5nIChpdHMgZGlzcHV0ZSB3aW5kb3cgbWF5IGJlIG9wZW4pLgAAAAAADW9wZW5fcHJvcG9zYWwAAAAAAAABAAAAAAAAAARzcGVjAAAH0AAAAAhTcGVjS2luZAAAAAAAAAAFc3RhdGUAAAAAAAfQAAAAD1Jlc29sdXRpb25TdGF0ZQA=",
        "AAAAAgAAAJAjNTE0OiBhZ2dyZWdhdGUgYm91bnR5IHBvb2wgZm9yIGEgbWFya2V0LiBgc3RhdHVzYCB0cmFja3Mgd2hldGhlciB0aGUgcG9vbAppcyBzdGlsbCBvcGVuIHRvIHJlZnVuZHMsIGFscmVhZHkgcGFpZCB0byBhIGZpbmFsaXplciwgb3IgcmVmdW5kYWJsZS4AAAAAAAAADEJvdW50eVN0YXR1cwAAAAMAAAAAAAAAAAAAAARPcGVuAAAAAAAAAAAAAAAEUGFpZAAAAAAAAAAAAAAAClJlZnVuZGFibGUAAA==",
        "AAAAAQAAAERBIHByb3Bvc2VkIGFkbWluIGhhbmRvdmVyICgjNjIpLiBBYnNlbnQgd2hlbiBubyB0cmFuc2ZlciBpcyBwZW5kaW5nLgAAAAAAAAAMUGVuZGluZ0FkbWluAAAAAgAAAAAAAAAHYWRkcmVzcwAAAAATAAAAAAAAAApleHBpcmVzX2F0AAAAAAAG",
        "AAAAAAAAADJQdXJlIHZpZXc6IHRvdGFsIGJvdW50eSBwb29sIGZvciBhIG1hcmtldCwgaWYgYW55LgAAAAAAC2JvdW50eV9wb29sAAAAAAEAAAAAAAAACW1hcmtldF9pZAAAAAAAAAYAAAABAAAD6AAAB9AAAAAKQm91bnR5UG9vbAAA",
        "AAAAAAAAADdSZWFkcyB0aGUgZXZpZGVuY2UgY2l0YXRpb24gYXQgYGluZGV4YCBmb3IgYG1hcmtldF9pZGAuAAAAAAtldmlkZW5jZV9hdAAAAAACAAAAAAAAAAltYXJrZXRfaWQAAAAAAAAGAAAAAAAAAAVpbmRleAAAAAAAAAQAAAABAAAD6QAAB9AAAAATQXR0ZXN0YXRpb25FdmlkZW5jZQAAAAAD",
        "AAAAAAAAANQjMTQ5LyM1MTQ6IGVzY3Jvd3MgYGFtb3VudGAgb2YgdGhlIGJvdW50eSB0b2tlbiBmb3IgYG1hcmtldF9pZGAuIEFueW9uZSBtYXkKZnVuZCBhIG1hcmtldCBiZWZvcmUgaXRzIGBjbG9zZV90aW1lYC4gTXVsdGlwbGUgZnVuZGVycyBhcmUgc3VwcG9ydGVkOwplYWNoIGZ1bmRlciBjYW4gdG9wIHVwLiBGaXJzdCBjb250cmlidXRpb24gbXVzdCBtZWV0IHRoZSBtaW5pbXVtLgAAAAtmdW5kX2JvdW50eQAAAAADAAAAAAAAAAZmdW5kZXIAAAAAABMAAAAAAAAACW1hcmtldF9pZAAAAAAAAAYAAAAAAAAABmFtb3VudAAAAAAACwAAAAEAAAPpAAAAAgAAAAM=",
        "AAAAAAAAAAAAAAALbWFya2V0X2NvcmUAAAAAAAAAAAEAAAAT",
        "AAAAAAAAAAAAAAALdmV0b19jb25maWcAAAAAAAAAAAEAAAPoAAAH0AAAAApWZXRvQ29uZmlnAAA=",
        "AAAABQAAAEojMTQ5OiBhIG1hcmtldCdzIGJvdW50eSB3YXMgZXNjcm93ZWQgKGB0b3RhbGAgaXMgdGhlIGVzY3JvdyBhZnRlciB0b3AtdXApLgAAAAAAAAAAAAxCb3VudHlGdW5kZWQAAAABAAAADWJvdW50eV9mdW5kZWQAAAAAAAAEAAAAAAAAAAltYXJrZXRfaWQAAAAAAAAGAAAAAQAAAAAAAAAGZnVuZGVyAAAAAAATAAAAAAAAAAAAAAAGYW1vdW50AAAAAAALAAAAAAAAAAAAAAAFdG90YWwAAAAAAAALAAAAAAAAAAI=",
        "AAAAAQAAAIdBIHByaWNlIHJlYWQgcGlubmVkIGJ5IFtgUmVzb2x2ZXI6OnNuYXBzaG90X3ByaWNlYF0gc28gcmVzb2x1dGlvbiBzdXJ2aXZlcwp0aGUgb3JhY2xlIGFnaW5nIHRoZSBgY2xvc2VfdGltZWAgcmVjb3JkIG91dCBvZiBpdHMgaGlzdG9yeS4AAAAAAAAAAA1QcmljZVNuYXBzaG90AAAAAAAAAwAAAAAAAAAEZGF0YQAAB9AAAAAJUHJpY2VEYXRhAAAAAAAAAAAAAAh0YWtlbl9hdAAAAAYAAAAAAAAACHRha2VuX2J5AAAAEw==",
        "AAAAAAAAAAAAAAAMYWNjZXB0X2FkbWluAAAAAAAAAAEAAAPpAAAAAgAAAAM=",
        "AAAAAAAAADRQdXJlIHZpZXc6IGEgZnVuZGVyJ3Mgc2hhcmUgaW4gYSBtYXJrZXQgYm91bnR5IHBvb2wuAAAADGJvdW50eV9zaGFyZQAAAAIAAAAAAAAACW1hcmtldF9pZAAAAAAAAAYAAAAAAAAABmZ1bmRlcgAAAAAAEwAAAAEAAAAL",
        "AAAAAAAAAEZUb3RhbCBwcm9wb3NhbCBjYW5jZWxsYXRpb25zIGV4ZWN1dGVkIGJ5IHRoZSBndWFyZGlhbiBmb3IgYG1hcmtldF9pZGAuAAAAAAAMY2FuY2VsX2NvdW50AAAAAQAAAAAAAAAJbWFya2V0X2lkAAAAAAAABgAAAAEAAAAE",
        "AAAAAAAAAOtSZXNvbHZlcyBhIFtgVHdhcENvbmZpZ2BdIG1hcmtldCAoaXNzdWUgIzI3KS4gU2FtZSBsaWZlY3ljbGUgYXMKYHJlc29sdmVfcHJpY2VgIChjbG9zZWQsIG5vdCB0ZXJtaW5hbCksIGFuZCBtYXJrZXRzIGFscmVhZHkgcmV2ZWFsZWQKYXMgVFdBUCBhbHNvIHJlc29sdmUgdGhyb3VnaCBgcmVzb2x2ZV9wcmljZWAsIHdoaWNoIGRpc3BhdGNoZXMgaGVyZS4KTm9uLVRXQVAgbWFya2V0cyBhcmUgYFdyb25nTW9kZWAuAAAAAAxyZXNvbHZlX3R3YXAAAAABAAAAAAAAAAltYXJrZXRfaWQAAAAAAAAGAAAAAQAAA+kAAAfQAAAAB091dGNvbWUAAAAAAw==",
        "AAAAAAAAAQxUaGUgc3BlYyBraW5kLCByZXNvbHV0aW9uIHN0YXRlLCBkZWFkbGluZSBhbmQgcHJvcG9zYWwgZmxhZyBpbiBvbmUgcmVhZDoKb25lIGNyb3NzLWNvbnRyYWN0IGNhbGwgZnJvbSB0aGUgdHJlYXN1cnkgaW5zdGVhZCBvZiBmb3VyLiBSZWFkcwptYXJrZXQtY29yZSdzIGBjbG9zZV90aW1lYCBvbmNlLiBBIHB1cmUgdmlldzogaXQgZG9lcyBub3QgZXh0ZW5kIGFueSBUVEwKKHNvIGEgc2ltdWxhdGlvbiBzdGF5cyByZWFkLW9ubHkpLCB1bmxpa2UgYGluc3RhbmNlX2dldGAuAAAADHRyYWRlX3N0YXR1cwAAAAEAAAAAAAAACW1hcmtldF9pZAAAAAAAAAYAAAABAAAD6QAAB9AAAAALVHJhZGVTdGF0dXMAAAAAAw==",
        "AAAAAAAAAFFUaGUgVFdBUCBncmlkIHNhbXBsZXMgc3RvcmVkIGJ5IGBzbmFwc2hvdF90d2FwX3NhbXBsZXNgLCBrZXllZCBieSBzbG90CnRpbWVzdGFtcC4AAAAAAAAMdHdhcF9zYW1wbGVzAAAAAQAAAAAAAAAJbWFya2V0X2lkAAAAAAAABgAAAAEAAAPsAAAABgAAB9AAAAAIVHdhcFNsb3Q=",
        "AAAABQAAAAAAAAAAAAAADU1hcmtldEV4cGlyZWQAAAAAAAABAAAADm1hcmtldF9leHBpcmVkAAAAAAAEAAAAAAAAAAltYXJrZXRfaWQAAAAAAAAGAAAAAQAAAAAAAAAKY2xvc2VfdGltZQAAAAAABgAAAAAAAAAAAAAACGRlYWRsaW5lAAAABgAAAAAAAAAAAAAABG1vZGUAAAfQAAAACkV4cGlyeU1vZGUAAAAAAAAAAAAC",
        "AAAAAgAAAENFdmlkZW5jZSBwb2xpY3kgZ292ZXJuaW5nIHdoZXRoZXIgYXR0ZXN0YXRpb24gZXZpZGVuY2UgaXMgcmVxdWlyZWQuAAAAAAAAAAAORXZpZGVuY2VQb2xpY3kAAAAAAAMAAAAAAAAAAAAAAAhEaXNhYmxlZAAAAAAAAAAAAAAACE9wdGlvbmFsAAAAAAAAAAAAAAAIUmVxdWlyZWQ=",
        "AAAAAgAAADBSZWFzb24gY29kZSBjb25zdHJhaW5pbmcgZ3VhcmRpYW4gaW50ZXJ2ZW50aW9ucy4AAAAAAAAADkd1YXJkaWFuUmVhc29uAAAAAAAEAAAAAAAAADZQYXN0IGNsb3NlX3RpbWUgKyBSRVZFQUxfR1JBQ0VfU0VDUywgbm8gc3BlYyByZXZlYWxlZC4AAAAAAA5VbnJldmVhbGVkU3BlYwAAAAAAAAAAAFFQcmljZSBtb2RlLCBwYXN0IGNsb3NlX3RpbWUgKyBPUkFDTEVfR1JBQ0VfU0VDUywgcHJpY2UgZmVlZCB1bmF2YWlsYWJsZSBvciBzdGFsZS4AAAAAAAART3JhY2xlVW5hdmFpbGFibGUAAAAAAAAAAAAAPlNpZ25lciBtb2RlLCBwYXN0IGNsb3NlX3RpbWUgKyBTSUdORVJfR1JBQ0VfU0VDUywgbm8gcHJvcG9zYWwuAAAAAAAOU2lnbmVyc1N0YWxsZWQAAAAAAAAAAAA3UHJvcG9zYWwgZXhpc3RzIGFuZCBkaXNwdXRlIHdpbmRvdyBpcyBjdXJyZW50bHkgYWN0aXZlLgAAAAANRGlzcHV0ZVVwaGVsZAAAAA==",
        "AAAAAgAAAQBXaGF0IHBhcnQsIGlmIGFueSwgYW4gYWRkcmVzcyAob3Igb25lIG9mIGl0cyByZWdpc3RlcmVkIEVkMjU1MTkga2V5cykKcGxheXMgaW4gcmVzb2x2aW5nIGEgbWFya2V0LCBhcyByZXBvcnRlZCBieSBbYFJlc29sdmVyOjpyZXNvbHV0aW9uX3JvbGVgXQooaXNzdWUgIzMyMikuIFRoZSByZWFzb25pbmcgcmVnaXN0cnkgdXNlcyBpdCB0byBhY2NlcHQgYFJlc29sdmVgIHRyYWNlcwpvbmx5IGZyb20gYSBtYXJrZXQncyByZXNvbHV0aW9uIHNpZ25lcnMuAAAAAAAAAA5SZXNvbHV0aW9uUm9sZQAAAAAABQAAAAAAAAAAAAAABE5vbmUAAAAAAAAAW0xpc3RlZCBpbiB0aGUgbWFya2V0J3MgYFNpZ25lckNvbmZpZ2AgKFNpZ25lcnMsIERpc3B1dGFibGUsIG9yIGEKaHlicmlkJ3Mgc2lnbmVyIGZhbGxiYWNrKS4AAAAABlNpZ25lcgAAAAAAAQAAADJNZW1iZXIgb2YgdGhlIGNvbW1pdHRlZSBlcG9jaCBib3VuZCB0byB0aGUgbWFya2V0LgAAAAAAD0NvbW1pdHRlZU1lbWJlcgAAAAABAAAABAAAAAEAAABYT25lIG9mIHRoZSBzdXBwbGllZCBrZXlzIGlzIGluIHRoZSBtYXJrZXQncyB3ZWlnaHRlZC1rZXkgc2V0OyBjYXJyaWVzCnRoYXQga2V5J3Mgd2VpZ2h0LgAAAAtXZWlnaHRlZEtleQAAAAABAAAABAAAAAAAAABHVGhlIHJlc29sdmVyIGFkbWluIChndWFyZGlhbiksIGZvciBtYXJrZXRzIHdoZXJlIGB3aG9gIGlzIG5vdCBhIHNpZ25lci4AAAAACEd1YXJkaWFu",
        "AAAAAQAAANhUaGUgZ3JpZCByZWNvcmQgYW5kIGZlZWQgZGVjaW1hbHMgcGlubmVkIGZvciBhIFtgU2NhbGVkUHJpY2VDb25maWdgXQptYXJrZXQgYnkgYHNuYXBzaG90X3ByaWNlYCAoaXNzdWUgIzMyMSkuIFBpbm5pbmcgYGZlZWRfZGVjaW1hbHNgIG1lYW5zIGEKZmVlZCB0aGF0IGxhdGVyIGNoYW5nZXMgYGRlY2ltYWxzKClgIGNhbm5vdCBhbHRlciB0aGUgcmVzY2FsZWQgY29tcGFyaXNvbi4AAAAAAAAADlNjYWxlZFNuYXBzaG90AAAAAAAEAAAAAAAAAARkYXRhAAAH0AAAAAlQcmljZURhdGEAAAAAAAAAAAAADWZlZWRfZGVjaW1hbHMAAAAAAAAEAAAAAAAAAAh0YWtlbl9hdAAAAAYAAAAAAAAACHRha2VuX2J5AAAAEw==",
        "AAAAAAAAAAAAAAANX19jb25zdHJ1Y3RvcgAAAAAAAAIAAAAAAAAABWFkbWluAAAAAAAAEwAAAAAAAAALbWFya2V0X2NvcmUAAAAAEwAAAAA=",
        "AAAAAAAAAIFDdXJyZW50IGF0dGVzdGF0aW9uIHJvdW5kIG9mIGEgd2VpZ2h0ZWQta2V5IG1hcmtldDsgdGhlIGByb3VuZGAKYXJndW1lbnQgb2YgYHN1Ym1pdF9zaWduYXR1cmVzYCBhbmQgcGFydCBvZiBldmVyeSBzaWduZWQgbWVzc2FnZS4AAAAAAAANY3VycmVudF9yb3VuZAAAAAAAAAEAAAAAAAAACW1hcmtldF9pZAAAAAAAAAYAAAABAAAABA==",
        "AAAAAAAAAfdQZXJtaXNzaW9ubGVzcyBsaXZlbmVzcyBmYWxsYmFjazogb25jZSBgcmVzb2x1dGlvbl9kZWFkbGluZWAgaGFzIHBhc3NlZCwKYW55b25lIG1heSB2b2lkIGEgbWFya2V0IHRoYXQgaXMgc3RpbGwgdW5yZXNvbHZlZCwgc28gY29sbGF0ZXJhbCBpcwpuZXZlciBsb2NrZWQgYmVoaW5kIGEgbWlzc2luZyByZXZlYWwsIGEgZGVhZCBmZWVkIG9yIHNpbGVudCBzaWduZXJzLgoKUmVzb2x1dGlvbiBpcyBwcmVmZXJyZWQgb3ZlciB2b2lkaW5nLiBBIHByaWNlIG1hcmtldCB3aG9zZSBmZWVkIGlzCnZhbGlkIHJpZ2h0IG5vdyBpcyAqcmVzb2x2ZWQqIGluc3RlYWQgKHNvIGEgc3RhbGxlZCBjYWxsZXIgY2FuIG5ldmVyCmZvcmNlIGEgdm9pZCBvbiBhIHJlc29sdmFibGUgbWFya2V0KSwgYW5kIGEgbWFya2V0IHdpdGggYSBwZW5kaW5nCnNpZ25lciBwcm9wb3NhbCBpcyByZWZ1c2VkIHdpdGggYFJlc29sdXRpb25BdmFpbGFibGVgIHVudGlsCmBmaW5hbGl6ZV9zaWduZXJzYCBzZXR0bGVzIGl0LgAAAAANZXhwaXJlX21hcmtldAAAAAAAAAEAAAAAAAAACW1hcmtldF9pZAAAAAAAAAYAAAABAAAD6QAAAAIAAAAD",
        "AAAAAAAAADJSZWFkcyBjb21taXR0ZWUgc3RhdGUgYW5kIGV4dGVuZHMgaXRzIHN0b3JhZ2UgVFRMLgAAAAAADWdldF9jb21taXR0ZWUAAAAAAAABAAAAAAAAAAxjb21taXR0ZWVfaWQAAAAGAAAAAQAAA+kAAAfQAAAACUNvbW1pdHRlZQAAAAAAAAM=",
        "AAAAAAAAAFpPcGVucyBmYWxsYmFjayBzaWduZXIgYXR0ZXN0YXRpb24gaW4gYSBoeWJyaWQgbWFya2V0IGlmIHRoZSBmZWVkIGZhaWxlZCBwYXN0IHRoZSBkZWFkbGluZS4AAAAAAA1vcGVuX2ZhbGxiYWNrAAAAAAAAAQAAAAAAAAAJbWFya2V0X2lkAAAAAAAABgAAAAEAAAPpAAAAAgAAAAM=",
        "AAAAAAAAAEBUaGUgcGVuZGluZyBhZG1pbiBwcm9wb3NhbCwgaW5jbHVkaW5nIGl0cyBleHBpcnksIGlmIG9uZSBleGlzdHMuAAAADXBlbmRpbmdfYWRtaW4AAAAAAAAAAAAAAQAAA+gAAAfQAAAADFBlbmRpbmdBZG1pbg==",
        "AAAAAAAAAZRUaGUgZmVlZCdzIG5ld2VzdCBvYnNlcnZhdGlvbiAoYGxhc3RwcmljZWApIGZvciB0aGUgbWFya2V0J3MgY29tbWl0dGVkCmFzc2V0OiBhIHJlYWQtb25seSBoZWFsdGggY2hlY2sgZm9yIGtlZXBlcnMgYmVmb3JlIGNhbGxpbmcKYHJlc29sdmVfcHJpY2VgLiBSZXNvbHV0aW9uIG5ldmVyIGNvbnN1bHRzIGl0IChpc3N1ZSAjMjYpOiBhIGxpdmUKYGxhc3RwcmljZWAgY2FuIGJlIGZyZXNoZXIgdGhhbiBgY2xvc2VfdGltZWAsIGFuZCB0aGUgaGlzdG9yaWNhbCBncmlkCmxvb2t1cCBpcyB0aGUgb25seSBzZXR0bGVtZW50IHNvdXJjZS4gQSB0cmFwcGluZyBmZWVkIG9yIGEgZmVlZCB3aXRoCm5vIHJlY29yZCBpcyBgUHJpY2VVbmF2YWlsYWJsZWA7IHNpZ25lci1tb2RlIG1hcmtldHMgYXJlIGBXcm9uZ01vZGVgLgAAAA1wcmV2aWV3X3ByaWNlAAAAAAAAAQAAAAAAAAAJbWFya2V0X2lkAAAAAAAABgAAAAEAAAPpAAAH0AAAAAlQcmljZURhdGEAAAAAAAAD",
        "AAAAAAAAAJZTdGFydHMgYSB0d28tc3RlcCBoYW5kb3ZlciBvZiB0aGUgYWRtaW4gcm9sZS4gVGhlIG5ldyBhZG1pbiBtdXN0IGNhbGwKYGFjY2VwdF9hZG1pbmAgaXRzZWxmLCBzbyBhIHR5cG8gY2Fubm90IGhhbmQgY29udHJvbCB0byBhbiBhZGRyZXNzCm5vYm9keSBob2xkcy4AAAAAAA1wcm9wb3NlX2FkbWluAAAAAAAAAQAAAAAAAAAJbmV3X2FkbWluAAAAAAAAEwAAAAEAAAPpAAAAAgAAAAM=",
        "AAAAAAAAAAAAAAANcmVzb2x2ZV9wcmljZQAAAAAAAAEAAAAAAAAACW1hcmtldF9pZAAAAAAAAAYAAAABAAAD6QAAB9AAAAAHT3V0Y29tZQAAAAAD",
        "AAAABQAAAC8jMTQ5OiBhbiB1bnBhaWQgYm91bnR5IHdlbnQgYmFjayB0byBpdHMgZnVuZGVyLgAAAAAAAAAADkJvdW50eVJlZnVuZGVkAAAAAAABAAAAD2JvdW50eV9yZWZ1bmRlZAAAAAADAAAAAAAAAAltYXJrZXRfaWQAAAAAAAAGAAAAAQAAAAAAAAAGZnVuZGVyAAAAAAATAAAAAAAAAAAAAAAGYW1vdW50AAAAAAALAAAAAAAAAAI=",
        "AAAABQAAAgBgZGlzcHV0ZXJfd29uYCBpcyB0cnVlIHdoZW4gdGhlIGJvbmQgcmV0dXJucyB0byB0aGUgZGlzcHV0ZXIgYmVjYXVzZSB0aGUKcnVsaW5nIG92ZXJ0dXJuZWQgdGhlIHByb3Bvc2FsLiBBIHRpbWVvdXQgKGBleHBpcmVfZGlzcHV0ZWApIGFsc28gcmVmdW5kcwp0aGUgYm9uZCBidXQgaXMgcmVwb3J0ZWQgYXMgYHZlcmRpY3Q6IEludmFsaWQsIGRpc3B1dGVyX3dvbjogZmFsc2VgLiBUaGF0CnBhaXIgYWxzbyBkZXNjcmliZXMgYSBydWxpbmcgb2YgYEludmFsaWRgIHRoYXQgdXBob2xkcyBhbiBgSW52YWxpZGAKcHJvcG9zYWw7IHRoZSB0d28gZGlmZmVyIGluIHRoZSBib25kJ3MgcGF5ZWUgKGRpc3B1dGVyIG9uIHRpbWVvdXQsCm1hcmtldC1jb3JlIHRyZWFzdXJ5IHdoZW4gdXBoZWxkKSwgcmVhZGFibGUgZnJvbSB0aGUgYERpc3B1dGVgIGVudHJ5CnVudGlsIGBjbGFpbV9kaXNwdXRlX2JvbmRgIHJ1bnMuIGBwYXlvdXRgIGlzIHRoZSBlc2Nyb3dlZCBib25kLCBjbGFpbWFibGUKYnkgaXRzIHBheWVlLgAAAAAAAAAORGlzcHV0ZVNldHRsZWQAAAAAAAEAAAAPZGlzcHV0ZV9zZXR0bGVkAAAAAAQAAAAAAAAACW1hcmtldF9pZAAAAAAAAAYAAAABAAAAAAAAAAd2ZXJkaWN0AAAAB9AAAAAHVmVyZGljdAAAAAAAAAAAAAAAAAxkaXNwdXRlcl93b24AAAABAAAAAAAAAAAAAAAGcGF5b3V0AAAAAAALAAAAAAAAAAI=",
        "AAAABQAAAAAAAAAAAAAADkZhbGxiYWNrT3BlbmVkAAAAAAABAAAAD2ZhbGxiYWNrX29wZW5lZAAAAAADAAAAAAAAAAltYXJrZXRfaWQAAAAAAAAGAAAAAQAAAAAAAAAJb3BlbmVkX2F0AAAAAAAABgAAAAAAAAAAAAAACmxhc3RfZXJyb3IAAAAAAAQAAAAAAAAAAg==",
        "AAAABQAAAAAAAAAAAAAADkd1YXJkaWFuQWN0aW9uAAAAAAABAAAAD2d1YXJkaWFuX2FjdGlvbgAAAAAEAAAAAAAAAAltYXJrZXRfaWQAAAAAAAAGAAAAAQAAAAAAAAAGYWN0aW9uAAAAAAfQAAAAEkd1YXJkaWFuQWN0aW9uS2luZAAAAAAAAAAAAAAAAAAGcmVhc29uAAAAAAfQAAAADkd1YXJkaWFuUmVhc29uAAAAAAAAAAAAAAAAAAJhdAAAAAAABgAAAAAAAAAC",
        "AAAABQAAARlFbWl0dGVkIGFsb25nc2lkZSB0aGUgW2BQcmljZVJlc29sdXRpb25gXS9bYFByaWNlUmVzb2x1dGlvblYyYF0gcGFpciBmb3IKYSBbYFR3YXBDb25maWdgXSBzZXR0bGVtZW50IChpc3N1ZSAjMjcpOiB0aGUgZmxvb3JlZCB0aW1lLXdlaWdodGVkCmF2ZXJhZ2UsIGhvdyBtYW55IGdyaWQgcmVjb3JkcyBhbnN3ZXJlZCwgYW5kIHRoZSBvbGRlc3QvbmV3ZXN0IHNhbXBsZQp0aW1lc3RhbXBzLiBOZXcgZXZlbnQgdHlwZSwgc28gZXhpc3RpbmcgaW5kZXhlciBkZWNvZGVycyBhcmUgdW50b3VjaGVkLgAAAAAAAAAAAAAOVHdhcFJlc29sdXRpb24AAAAAAAEAAAAPdHdhcF9yZXNvbHV0aW9uAAAAAAYAAAAAAAAACW1hcmtldF9pZAAAAAAAAAYAAAABAAAAAAAAAAR0d2FwAAAACwAAAAAAAAAAAAAAB3NhbXBsZXMAAAAABAAAAAAAAAAAAAAACGZpcnN0X3RzAAAABgAAAAAAAAAAAAAAB2xhc3RfdHMAAAAABgAAAAAAAAAAAAAAB291dGNvbWUAAAAH0AAAAAdPdXRjb21lAAAAAAAAAAAC",
        "AAAAAgAAATdXaGF0IGEgc2lnbmVyIGF0dGVzdHMgdG8uIFJlc29sdmVyLWxvY2FsIHNvIG1hcmtldC1jb3JlJ3MgYE91dGNvbWVgIChhbmQKdGhlIHZlbmRvcmVkIGBtYXJrZXRfY29yZS53YXNtYCkgbmV2ZXIgZ2FpbnMgYW4gYEludmFsaWRgIHZhcmlhbnQ6IGFuCmBJbnZhbGlkYCBwcm9wb3NhbCBmaW5hbGl6ZXMgdGhyb3VnaCBtYXJrZXQtY29yZSdzIGB2b2lkX21hcmtldGAgaW5zdGVhZApvZiBgcmVzb2x2ZWAuIE5ldmVyIHBhcnQgb2YgYSBgUmVzb2x1dGlvblNwZWNgLCBzbyBjb21taXRtZW50IGhhc2hlcyBhcmUKdW5hZmZlY3RlZCAoQURSIDAwMDEpLgAAAAAAAAAAD0F0dGVzdGVkT3V0Y29tZQAAAAADAAAAAAAAAAAAAAADWWVzAAAAAAAAAAAAAAAAAk5vAAAAAAAAAAAAR1RoZSBxdWVzdGlvbiBpcyBhbWJpZ3VvdXMgb3IgdW5hbnN3ZXJhYmxlOyBmaW5hbGl6aW5nIHZvaWRzIHRoZSBtYXJrZXQuAAAAAAdJbnZhbGlkAA==",
        "AAAAAgAAAAAAAAAAAAAAD0d1YXJkaWFuQWN0S2luZAAAAAADAAAAAAAAAAAAAAAEVm9pZAAAAAAAAAAAAAAADkNhbmNlbFByb3Bvc2FsAAAAAAAAAAAAAAAAAA1TZXR0bGVEaXNwdXRlAAAA",
        "AAAAAQAAAEEjMzQ0OiBhIHByb3Bvc2VkIGd1YXJkaWFuIGNoYW5nZSwgYWNjZXB0ZWQgYnkgdGhlIGd1YXJkaWFuLWVsZWN0LgAAAAAAAAAAAAAPUGVuZGluZ0d1YXJkaWFuAAAAAAIAAAAAAAAACmV4cGlyZXNfYXQAAAAAAAYAAAAAAAAACGd1YXJkaWFuAAAH0AAAAAtHdWFyZGlhblJlZgA=",
        "AAAAAgAAAAAAAAAAAAAAD1Jlc29sdXRpb25TdGF0ZQAAAAAHAAAAAAAAAAAAAAAMVW5jb25maWd1cmVkAAAAAAAAAAAAAAAOU2lnbmVyc1BlbmRpbmcAAAAAAAAAAAAAAAAACUZpbmFsaXplZAAAAAAAAAAAAABEVm9pZGVkIGJ5IFtgUmVzb2x2ZXI6OmV4cGlyZV9tYXJrZXRgXSBhZnRlciB0aGUgcmVzb2x1dGlvbiBkZWFkbGluZS4AAAAHRXhwaXJlZAAAAAAAAAAAQkEgYm9uZGVkIGRpc3B1dGUgaXMgb3BlbjsgZmluYWxpemF0aW9uIGlzIGZyb3plbiB1bnRpbCBpdCBzZXR0bGVzLgAAAAAACERpc3B1dGVkAAAAAAAAAAAAAAASSHlicmlkUHJpY2VQZW5kaW5nAAAAAAAAAAAAAAAAABJIeWJyaWRGYWxsYmFja09wZW4AAA==",
        "AAAAAAAAADJUb3RhbCBldmlkZW5jZSBjaXRhdGlvbnMgcmVjb3JkZWQgZm9yIGBtYXJrZXRfaWRgLgAAAAAADmV2aWRlbmNlX2NvdW50AAAAAAABAAAAAAAAAAltYXJrZXRfaWQAAAAAAAAGAAAAAQAAAAQ=",
        "AAAAAAAAAMFQZXJtaXNzaW9ubGVzcyBmYWxsYmFjayB3aGVuIHRoZSBlc2NhbGF0aW9uIGF1dGhvcml0eSBuZXZlciBydWxlczoKYGVzY2FsYXRpb25fdGltZW91dGAgYWZ0ZXIgdGhlIGRpc3B1dGUgb3BlbmVkLCB0aGUgYm9uZCBpcyByZWZ1bmRlZCBhbmQKdGhlIG1hcmtldCBpcyB2b2lkZWQsIHNvIG5laXRoZXIgc2lkZSB3aW5zIGJ5IGRlZmF1bHQuAAAAAAAADmV4cGlyZV9kaXNwdXRlAAAAAAABAAAAAAAAAAltYXJrZXRfaWQAAAAAAAAGAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAAAAANwjNTE0OiByZXR1cm5zIGFuIHVucGFpZCBib3VudHkgc2hhcmUgdG8gYGZ1bmRlcmAgb25jZSB0aGUgbWFya2V0IGlzIGZpbmFsLgpJZiB0aGUgbWFya2V0IGZpbmFsaXplZCB3aXRob3V0IGEgYF9mb3JgIHBheW91dCwgdGhlIHBvb2wgaXMgbGF6aWx5IGZsaXBwZWQKdG8gYFJlZnVuZGFibGVgLiBSZXR1cm5zIHRoZSBhbW91bnQgcmVmdW5kZWQgKDAgaWYgYWxyZWFkeSBwYWlkIG91dCkuAAAADnJlY2xhaW1fYm91bnR5AAAAAAACAAAAAAAAAAZmdW5kZXIAAAAAABMAAAAAAAAACW1hcmtldF9pZAAAAAAAAAYAAAABAAAD6QAAAAsAAAAD",
        "AAAAAAAAADhHdWFyZGlhbiBlc2NhbGF0aW9uOiB0aGUgYWRtaW4gcnVsZXMgb24gYW4gb3BlbiBkaXNwdXRlLgAAAA5zZXR0bGVfZGlzcHV0ZQAAAAAAAgAAAAAAAAAJbWFya2V0X2lkAAAAAAAABgAAAAAAAAAHdmVyZGljdAAAAAfQAAAAB1ZlcmRpY3QAAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAAAABABQaW5zIHRoZSBjb21taXR0ZWQgZmVlZCdzIHByaWNlIGZvciBgY2xvc2VfdGltZWAgaW4gcmVzb2x2ZXIgc3RvcmFnZSwKc28gYHJlc29sdmVfcHJpY2VgIHN0aWxsIHdvcmtzIGFmdGVyIHRoZSBvcmFjbGUncyBib3VuZGVkIGhpc3RvcnkgaGFzCmFnZWQgdGhhdCByZWNvcmQgb3V0IChTRVAtNDAgYHByaWNlKGFzc2V0LCB0aW1lc3RhbXApYCByZXR1cm5zIGBOb25lYApvdXRzaWRlIHRoZSByZXRhaW5lZCB3aW5kb3cpLiBQZXJtaXNzaW9ubGVzczogYGNhbGxlcmAgb25seSBhdXRob3JpemVzCmJlaW5nIHJlY29yZGVkIGFzIGB0YWtlbl9ieWAuCgpDYWxsYWJsZSBhbnkgdGltZSBhZnRlciBgY2xvc2VfdGltZWAgd2hpbGUgdGhlIG1hcmtldCBpcyB1bnJlc29sdmVkLApidXQgaW4gcHJhY3RpY2UgaXQgbXVzdCBydW4gd2l0aGluIHRoZSBvcmFjbGUncyByZXRlbnRpb24gd2luZG93IChzZWUKYGRvY3MvYXJjaGl0ZWN0dXJlLm1kYCwgIk9yYWNsZSBoaXN0b3J5IHJldGVudGlvbiIpLiBUaGUgZmlyc3QgdmFsaWQKc25hcHNob3Qgd2lucyAoYFNuYXBzaG90RXhpc3RzYCBhZnRlcndhcmRzKTogZm9yIGEgZml4ZWQKYChhc3NldCwgY2xvc2VfdGltZSlgIHRoZSBhbnN3ZXIgaXMgZGV0ZXJtaW5pc3RpYywgYW5kIGZyZWV6aW5nIGl0CmRlbGliZXJhdGVseSBwcmVmZXJzIGRldGVybWluaXNtIG92ZXIgYW4gb3JhY2xlIGxhdGVyIHJld3JpdGluZwpoaXN0b3J5LiBBIHByaWNlIGByZXNvbHZlX3ByaWNlYCB3b3VsZCByZWplY3QgaXMgbmV2ZXIgc3RvcmVkLgoKSXNzdWUgIzMyMTogYFByaWNlU2NhbGVkYCBtYXJrZXRzIGFyZSBzdXBwb3J0ZWQgdG9vLiBUaGVpciBzbmFwc2hvdAooW2BTY2FsZWRTbmFwc2hvdGBdLCB1bmRlciBpdHMgb3duIGtleSkgcGlucyB0aGUgZ3JpZCByZWNvcmQgKmFuZCogdGhlCmZlZWQncyBgZGVjaW1hbHMoKWAgcmVhZCBpbiB0aGUgc2FtZSBjYWxsLCBzbyBhIGxhdGVyIGRlY2ltYWxzIGNoYW5nZQpjYW5ub3QgYWx0ZXIgdGhlIHJlc2NhbGVkIGNvbXBhcmlzb24uIFRXQVAgAAAADnNuYXBzaG90X3ByaWNlAAAAAAACAAAAAAAAAAltYXJrZXRfaWQAAAAAAAAGAAAAAAAAAAZjYWxsZXIAAAAAABMAAAABAAAD6QAAB9AAAAAJUHJpY2VEYXRhAAAAAAAAAw==",
        "AAAABQAAAI9BIHNpZ25lciBjb21taXR0ZWUgZmluYWxpemVkIGFuIGBJbnZhbGlkYCBwcm9wb3NhbCBhbmQgdm9pZGVkIHRoZSBtYXJrZXQuCkRpc3Rpbmd1aXNoZXMgY29tbWl0dGVlIHZvaWRzIGZyb20gYEd1YXJkaWFuQWN0aW9uIHsgYWN0aW9uOiBWb2lkIH1gLgAAAAAAAAAAD0NvbW1pdHRlZVZvaWRlZAAAAAABAAAAEGNvbW1pdHRlZV92b2lkZWQAAAADAAAAAAAAAAltYXJrZXRfaWQAAAAAAAAGAAAAAQAAAAAAAAAMZmluYWxpemVkX2F0AAAABgAAAAAAAAAAAAAADWludmFsaWRfY291bnQAAAAAAAAEAAAAAAAAAAI=",
        "AAAABQAAAFkjMzQ0OiB0aGUgZ3VhcmRpYW4tZWxlY3QgYWNjZXB0ZWQuIGBvbGRgIGlzIGBOb25lYCB3aGVuIHRoZSBhZG1pbiB3YXMKYWN0aW5nIGFzIGd1YXJkaWFuLgAAAAAAAAAAAAAPR3VhcmRpYW5DaGFuZ2VkAAAAAAEAAAAQZ3VhcmRpYW5fY2hhbmdlZAAAAAIAAAAAAAAAA29sZAAAAAPoAAAH0AAAAAtHdWFyZGlhblJlZgAAAAAAAAAAAAAAAANuZXcAAAAH0AAAAAtHdWFyZGlhblJlZgAAAAAAAAAAAg==",
        "AAAABQAAAAAAAAAAAAAAD1ByaWNlUmVzb2x1dGlvbgAAAAABAAAAEHByaWNlX3Jlc29sdXRpb24AAAAEAAAAAAAAAAltYXJrZXRfaWQAAAAAAAAGAAAAAQAAAAAAAAAFcHJpY2UAAAAAAAALAAAAAAAAAAAAAAAPcHJpY2VfdGltZXN0YW1wAAAAAAYAAAAAAAAAAAAAAAdvdXRjb21lAAAAB9AAAAAHT3V0Y29tZQAAAAAAAAAAAg==",
        "AAAAAAAAAERUaGUgZ3VhcmRpYW4tZWxlY3QgYWNjZXB0cyAoYW4gYWRkcmVzcyBndWFyZGlhbiBhdXRob3JpemluZyBpdHNlbGYpLgAAAA9hY2NlcHRfZ3VhcmRpYW4AAAAAAAAAAAEAAAPpAAAAAgAAAAM=",
        "AAAAAAAAAYJHdWFyZGlhbiBhY3Rpb246IHdpdGhkcmF3cyBhbiB1bmZpbmFsaXplZCBzaWduZXIgcHJvcG9zYWwgZHVyaW5nIHRoZSBkaXNwdXRlIHdpbmRvdwpzdWJqZWN0IHRvIGEgcmF0ZSBsaW1pdCBvZiBNQVhfQ0FOQ0VMU19QRVJfTUFSS0VULgoKV29ya3MgdGhlIHNhbWUgZm9yIGFuIGBJbnZhbGlkYCBwcm9wb3NhbC4gT25seSB0aGUgcHJvcG9zYWwgaXMgcmVtb3ZlZDoKYXR0ZXN0YXRpb25zIGFuZCBwZXItb3V0Y29tZSBjb3VudHMgc3RheSwgc28gdGhlIG5leHQgYXR0ZXN0YXRpb24gdGhhdApicmluZ3MgYW55IG91dGNvbWUgdG8gdGhyZXNob2xkIChmb3IgZXhhbXBsZSBhIGZ1cnRoZXIgYFllc2Agb25jZQpgWWVzYCBhbHJlYWR5IGhhcyBxdW9ydW0pIHByb3Bvc2VzIGFnYWluLgAAAAAAD2NhbmNlbF9wcm9wb3NhbAAAAAACAAAAAAAAAAltYXJrZXRfaWQAAAAAAAAGAAAAAAAAAAZyZWFzb24AAAAAB9AAAAAOR3VhcmRpYW5SZWFzb24AAAAAAAEAAAPpAAAAAgAAAAM=",
        "AAAAAAAAADhDYW5jZWxzIGEgcGVuZGluZyByb3RhdGlvbiBmb3IgYSBjb21taXR0ZWUgKGFkbWluIG9ubHkpLgAAAA9jYW5jZWxfcm90YXRpb24AAAAAAQAAAAAAAAAMY29tbWl0dGVlX2lkAAAABgAAAAEAAAPpAAAAAgAAAAM=",
        "AAAAAAAAADlSZWFkcyB0aGUgY3VycmVudGx5IGNvbmZpZ3VyZWQgZXZpZGVuY2Ugc2V0dGluZ3MsIGlmIGFueS4AAAAAAAAPZXZpZGVuY2VfY29uZmlnAAAAAAAAAAABAAAD6AAAA+0AAAACAAAAEwAAB9AAAAAORXZpZGVuY2VQb2xpY3kAAA==",
        "AAAAAAAAAIhUaGUgZ3VhcmRpYW4gc25hcHNob3R0ZWQgd2hlbiBgbWFya2V0X2lkYCB3YXMgcmV2ZWFsZWQ7IGBOb25lYCBmb3IKbWFya2V0cyByZXZlYWxlZCBiZWZvcmUgYSBndWFyZGlhbiB3YXMgc2V0ICh0aGV5IHVzZSB0aGUgZ2xvYmFsIG9uZSkuAAAAD21hcmtldF9ndWFyZGlhbgAAAAABAAAAAAAAAAltYXJrZXRfaWQAAAAAAAAGAAAAAQAAA+gAAAfQAAAAC0d1YXJkaWFuUmVmAA==",
        "AAAAAAAAAilSZWFkLW9ubHkgbWVtYmVyc2hpcCB2aWV3IChpc3N1ZSAjMzIyKTogdGhlIHJvbGUgYHdob2AgKG9yIGFueSBvZiBpdHMKRWQyNTUxOSBga2V5c2AsIGZvciB3ZWlnaHRlZC1rZXkgbWFya2V0cykgaGFzIGluIHJlc29sdmluZwpgbWFya2V0X2lkYC4gQ2hlY2tzIGBTaWduZXJDb25maWcuc2lnbmVyc2AgZm9yIFNpZ25lcnMsIERpc3B1dGFibGUgYW5kCnRoZSBoeWJyaWQgc2lnbmVyIGZhbGxiYWNrLCB0aGUgYm91bmQgY29tbWl0dGVlIGVwb2NoJ3MgbWVtYmVycyBmb3IKY29tbWl0dGVlIG1hcmtldHMgKHRoZSB3b3VsZC1iZSBwaW4gYmVmb3JlIHRoZSBmaXJzdCBhdHRlc3RhdGlvbiksIGFuZAp0aGUgd2VpZ2h0ZWQga2V5IHNldCBmb3Igd2VpZ2h0ZWQgbWFya2V0cy4gTWVtYmVyc2hpcCB3aW5zIG92ZXIgdGhlCmd1YXJkaWFuIHJvbGU7IHRoZSByZXNvbHZlciBhZG1pbiBpcyBvdGhlcndpc2UgYEd1YXJkaWFuYC4gQXQgbW9zdApgTUFYX1dFSUdIVEVEX1NJR05FUlNgIGtleXMgYXJlIGluc3BlY3RlZC4gV3JpdGVzIG5vdGhpbmcsIGluY2x1ZGluZwpUVEwgYnVtcHMuAAAAAAAAD3Jlc29sdXRpb25fcm9sZQAAAAADAAAAAAAAAAltYXJrZXRfaWQAAAAAAAAGAAAAAAAAAAN3aG8AAAAAEwAAAAAAAAAEa2V5cwAAA+oAAAPuAAAAIAAAAAEAAAfQAAAADlJlc29sdXRpb25Sb2xlAAA=",
        "AAAAAAAAAEdUaGUgcmVjb3JkIGFuZCBkZWNpbWFscyBwaW5uZWQgZm9yIGEgc2NhbGVkIG1hcmtldCBieSBgc25hcHNob3RfcHJpY2VgLgAAAAAPc2NhbGVkX3NuYXBzaG90AAAAAAEAAAAAAAAACW1hcmtldF9pZAAAAAAAAAYAAAABAAAD6AAAB9AAAAAOU2NhbGVkU25hcHNob3QAAA==",
        "AAAAAAAAAHFBZG1pbiAodGhyb3VnaCB0aGUgdGltZWxvY2ssIEFEUiAwMDA4KTogc2V0cyBvciBjbGVhcnMgdGhlIHZldG8KY29uZmlndXJhdGlvbiBmb3IgZ3VhcmRpYW4gYWN0cyBvbiBsYXJnZSBtYXJrZXRzLgAAAAAAAA9zZXRfdmV0b19jb25maWcAAAAAAQAAAAAAAAAGY29uZmlnAAAAAAPoAAAH0AAAAApWZXRvQ29uZmlnAAAAAAABAAAD6QAAAAIAAAAD",
        "AAAABQAAAEMjNTE0OiBhIGJvdW50eSBwb29sIGJlY2FtZSByZWZ1bmRhYmxlIChubyBwdXNoIHRyYW5zZmVyIHBlcmZvcm1lZCkuAAAAAAAAAAAQQm91bnR5UmVmdW5kYWJsZQAAAAEAAAARYm91bnR5X3JlZnVuZGFibGUAAAAAAAACAAAAAAAAAAltYXJrZXRfaWQAAAAAAAAGAAAAAQAAAAAAAAAFdG90YWwAAAAAAAALAAAAAAAAAAI=",
        "AAAABQAAAAAAAAAAAAAAEENvbW1pdHRlZUNyZWF0ZWQAAAABAAAAEWNvbW1pdHRlZV9jcmVhdGVkAAAAAAAABAAAAAAAAAAMY29tbWl0dGVlX2lkAAAABgAAAAEAAAAAAAAABWFkbWluAAAAAAAAEwAAAAAAAAAAAAAACXRocmVzaG9sZAAAAAAAAAQAAAAAAAAAAAAAAAdtZW1iZXJzAAAAA+oAAAATAAAAAAAAAAI=",
        "AAAABQAAAAAAAAAAAAAAEFByaWNlU25hcHNob3R0ZWQAAAABAAAAEXByaWNlX3NuYXBzaG90dGVkAAAAAAAABAAAAAAAAAAJbWFya2V0X2lkAAAAAAAABgAAAAEAAAAAAAAABXByaWNlAAAAAAAACwAAAAAAAAAAAAAAD3ByaWNlX3RpbWVzdGFtcAAAAAAGAAAAAAAAAAAAAAAIdGFrZW5fYnkAAAATAAAAAAAAAAI=",
        "AAAABQAAAAAAAAAAAAAAEFJvdGF0aW9uRXhlY3V0ZWQAAAABAAAAEXJvdGF0aW9uX2V4ZWN1dGVkAAAAAAAAAgAAAAAAAAAMY29tbWl0dGVlX2lkAAAABgAAAAEAAAAAAAAABWVwb2NoAAAAAAAABAAAAAAAAAAC",
        "AAAABQAAAAAAAAAAAAAAEFJvdGF0aW9uUHJvcG9zZWQAAAABAAAAEXJvdGF0aW9uX3Byb3Bvc2VkAAAAAAAAAgAAAAAAAAAMY29tbWl0dGVlX2lkAAAABgAAAAEAAAAAAAAADWV4ZWN1dGFibGVfYXQAAAAAAAAGAAAAAAAAAAI=",
        "AAAAAQAAA/5EZWNpbWFsLWV4cGxpY2l0IHByaWNlIHJ1bGUgKGlzc3VlICMyNiwgZ29hbCAyKS4gVW5saWtlIHRoZSBsZWdhY3kKW2BQcmljZUNvbmZpZ2BdIOKAlCByZS1leHBvcnRlZCBoZXJlIGZyb20gYG9yYWNsZWRlc2stdHlwZXNgLCB3aG9zZQpgdGhyZXNob2xkYCBpcyBpbiAqZmVlZC1uYXRpdmUgdW5pdHMqIGFuZCBpcyBjb21wYXJlZCB0byB0aGUgcmF3IGZlZWQKcHJpY2Ugd2l0aCBubyBzY2FsaW5nLCBzbyBldmVyeSBjb21taXR0ZWQgbGVnYWN5IGhhc2ggYW5kIG1lYW5pbmcgaXMKdW5jaGFuZ2VkIChBRFIgMDAwMSkg4oCUIHRoaXMgc3RydWN0IHJlY29yZHMKYHRocmVzaG9sZF9kZWNpbWFsc2AsIGFuZCByZXNvbHV0aW9uIHJlc2NhbGVzIGJvdGggdGhlIHRocmVzaG9sZCBhbmQgdGhlCmZlZWQgcHJpY2UgdG8gYG1heChmZWVkX2RlY2ltYWxzLCB0aHJlc2hvbGRfZGVjaW1hbHMpYCB3aXRoIGNoZWNrZWQKYXJpdGhtZXRpYyBiZWZvcmUgY29tcGFyaW5nLiBBIGNyZWF0b3Igd2hvIG1lYW5zICIkMC4yMCIgY29tbWl0cwpgdGhyZXNob2xkID0gMjBgLCBgdGhyZXNob2xkX2RlY2ltYWxzID0gMmAgaW5zdGVhZCBvZiBndWVzc2luZyB0aGUgZmVlZCdzCnNjYWxlLgoKYFByaWNlQ29uZmlnYCBhbmQgYFNpZ25lckNvbmZpZ2AgZGVsaWJlcmF0ZWx5IGRvICoqbm90KiogYXBwZWFyIGhlcmU6ClBSICMxNzYgbWFkZSBgY29udHJhY3RzL29yYWNsZWRlc2stdHlwZXNgIHRoZWlyIGNhbm9uaWNhbCBob21lIGFuZCB0aGlzCmNyYXRlIHJlLWV4cG9ydHMgdGhlbSAoc2VlIHRoZSBgcHViIHVzZWAgYXQgdGhlIHRvcCBvZiB0aGlzIGZpbGUpLCBzbyBhCmByZXNvbHV0aW9uX2hhc2hgIGNvbW1pdG1lbnQgbmV2ZXIgZGVwZW5kcyBvbiB3aGljaCBjcmF0ZSBkZWNsYXJlZCB0aGUKdHlwZS4gW2BTY2FsZWRQcmljZUNvbmZpZ2BdIHN0YXlzIHJlc29sdmVyLWxvY2FsIGZvciBub3cgZm9yIHRoZSBzYW1lCnJlYXNvbiBBRFIgMDAwMSBjYW4gc3RhdGUgaXRzIGFwcGVuZC1vbmx5IHJ1bGUgc28gcHJlY2lzZWx5IAAAAAAAAAAAABFTY2FsZWRQcmljZUNvbmZpZwAAAAAAAAYAAAAAAAAABWFzc2V0AAAAAAAH0AAAAAtPcmFjbGVBc3NldAAAAAAAAAAACWRpcmVjdGlvbgAAAAAAB9AAAAAOUHJpY2VEaXJlY3Rpb24AAAAAAAAAAAANbWF4X3N0YWxlbmVzcwAAAAAAAAYAAAAAAAAACXJlZmxlY3RvcgAAAAAAABMAAAAAAAAACXRocmVzaG9sZAAAAAAAAAsAAAAAAAAAEnRocmVzaG9sZF9kZWNpbWFscwAAAAAABA==",
        "AAAAAAAAAS5DcmVhdGVzIGEgcmV1c2FibGUgY29tbWl0dGVlIHdpdGggYW4gYWRtaW4sIG1lbWJlciBzZXQsIHRocmVzaG9sZCwgYW5kIHRpbWUtbG9jayBkZWxheS4KVGhlIG5hbWVkIGBhZG1pbmAgbXVzdCBhdXRob3Jpc2UgY3JlYXRpb24gKCMzMDQpOiB3aXRob3V0IHRoaXMgZ2F0ZSBhbnlvbmUgY291bGQKY3JlYXRlIGEgY29tbWl0dGVlIGNsYWltaW5nIGFueSBhZGRyZXNzIGFzIGl0cyBhZG1pbiwgY29uc3VtaW5nIHNlcXVlbnRpYWwgaWRzIGFuZApmaWxsaW5nIGluc3RhbmNlIHN0b3JhZ2UgYXQgemVybyBjb3N0IGJleW9uZCBmZWVzLgAAAAAAEGNyZWF0ZV9jb21taXR0ZWUAAAAEAAAAAAAAAAVhZG1pbgAAAAAAABMAAAAAAAAAB21lbWJlcnMAAAAD6gAAABMAAAAAAAAACXRocmVzaG9sZAAAAAAAAAQAAAAAAAAADnJvdGF0aW9uX2RlbGF5AAAAAAAGAAAAAQAAA+kAAAAGAAAAAw==",
        "AAAAAAAAAFBQZXJtaXNzaW9ubGVzc2x5IGV4ZWN1dGVzIGEgbWF0dXJlZCByb3RhdGlvbiBmb3IgYSBjb21taXR0ZWUsIGJ1bXBpbmcgaXRzIGVwb2NoLgAAABBleGVjdXRlX3JvdGF0aW9uAAAAAQAAAAAAAAAMY29tbWl0dGVlX2lkAAAABgAAAAEAAAPpAAAABAAAAAM=",
        "AAAAAAAAAUhTZXR0bGVzIHRoZSBwZW5kaW5nIHByb3Bvc2FsIG9uY2UgaXRzIGRpc3B1dGUgd2luZG93IGhhcyBlbGFwc2VkOgpgWWVzYC9gTm9gIHJlc29sdmUgdGhlIG1hcmtldCwgYEludmFsaWRgIHZvaWRzIGl0IChhbmQgZW1pdHMKYENvbW1pdHRlZVZvaWRlZGApLiBtYXJrZXQtY29yZSdzIGB2b2lkX21hcmtldGAgaGFzIG5vIGBjbG9zZV90aW1lYApndWFyZCwgYnV0IGV2ZXJ5IGF0dGVzdGF0aW9uIHBhdGggcmVxdWlyZXMgYG5vdyA+PSBjbG9zZV90aW1lYCBiZWZvcmUKYW55IHdyaXRlLCBzbyBubyBwcm9wb3NhbCAoYW5kIG5vIHZvaWQpIGNhbiBleGlzdCBiZWZvcmUgY2xvc2UuAAAAEGZpbmFsaXplX3NpZ25lcnMAAAABAAAAAAAAAAltYXJrZXRfaWQAAAAAAAAGAAAAAQAAA+kAAAfQAAAAD0F0dGVzdGVkT3V0Y29tZQAAAAAD",
        "AAAAAAAAAEJSZXR1cm5zIHRoZSBndWFyZGlhbiByZWFzb24gY29kZXMgdmFsaWQgZm9yIGBtYXJrZXRfaWRgIHJpZ2h0IG5vdy4AAAAAABBndWFyZGlhbl9vcHRpb25zAAAAAQAAAAAAAAAJbWFya2V0X2lkAAAAAAAABgAAAAEAAAPqAAAH0AAAAA5HdWFyZGlhblJlYXNvbgAA",
        "AAAAAAAAAAAAAAAQcGVuZGluZ19ndWFyZGlhbgAAAAAAAAABAAAD6AAAB9AAAAAPUGVuZGluZ0d1YXJkaWFuAA==",
        "AAAAAAAAAD5BZG1pbjogcHJvcG9zZXMgYSBuZXcgZ3VhcmRpYW4sIHdobyBtdXN0IGFjY2VwdCB3aXRoaW4gNyBkYXlzLgAAAAAAEHByb3Bvc2VfZ3VhcmRpYW4AAAABAAAAAAAAAAhndWFyZGlhbgAAB9AAAAALR3VhcmRpYW5SZWYAAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAAAAAFlQcm9wb3NlcyBhIG5ldyBtZW1iZXIgc2V0IGFuZCB0aHJlc2hvbGQgZm9yIGEgY29tbWl0dGVlLCBleGVjdXRhYmxlIGFmdGVyIHJvdGF0aW9uX2RlbGF5LgAAAAAAABBwcm9wb3NlX3JvdGF0aW9uAAAAAwAAAAAAAAAMY29tbWl0dGVlX2lkAAAABgAAAAAAAAAHbWVtYmVycwAAAAPqAAAAEwAAAAAAAAAJdGhyZXNob2xkAAAAAAAABAAAAAEAAAPpAAAABgAAAAM=",
        "AAAAAAAAAWlSZXZlYWxzIGEgcnVsZSBjb21taXR0ZWQgdG8gdGhyb3VnaCBhIFtgUmVzb2x1dGlvblNwZWNWMmBdIGVudmVsb3BlLgpUaGUgZW52ZWxvcGUgbXVzdCBuYW1lIHRoaXMgbmV0d29yayBhbmQgdGhpcyByZXNvbHZlcidzIG1hcmtldC1jb3JlCihgRG9tYWluTWlzbWF0Y2hgKSwgdXNlIGEgbm9uLXplcm8gc2FsdCBhbmQgdGhlIGN1cnJlbnQgYHZlcnNpb25gCihgSW52YWxpZENvbmZpZ2ApLCBhbmQgaGFzaCB0byB0aGUgbWFya2V0J3MgY29tbWl0bWVudAooYFNwZWNIYXNoTWlzbWF0Y2hgKS4gVGhlIGlubmVyIHJ1bGUgaXMgdGhlbiB2YWxpZGF0ZWQgYW5kIHN0b3JlZApleGFjdGx5IGFzIHRoZSBsZWdhY3kgZW50cnlwb2ludHMgZG8uAAAAAAAAEHJlZ2lzdGVyX3NwZWNfdjIAAAACAAAAAAAAAAltYXJrZXRfaWQAAAAAAAAGAAAAAAAAAARzcGVjAAAH0AAAABBSZXNvbHV0aW9uU3BlY1YyAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAAAAAUwjMTQ5OiByZWNvcmRzIHRoZSB0b2tlbiB0aGF0IHJlc29sdXRpb24gYm91bnRpZXMgYXJlIGVzY3Jvd2VkIGluLiBJdAptdXN0IGJlIG1hcmtldC1jb3JlJ3MgY29sbGF0ZXJhbCB0b2tlbiwgc28gYm91bnRpZXMgYW5kIG1hcmtldApjb2xsYXRlcmFsIHNoYXJlIG9uZSBhc3NldC4gQmVjYXVzZSB0aGUgb25seSBhY2NlcHRlZCB2YWx1ZSBpcyB0aGUKY29sbGF0ZXJhbCBhZGRyZXNzLCB0aGlzIHNldHRlciBjYW5ub3QgcmVwb2ludCBleGlzdGluZyBlc2Nyb3cgYXQgYQpkaWZmZXJlbnQgdG9rZW4sIGFuZCBubyBlbnRyeXBvaW50IGxldHMgYW4gYWRtaW4gd2l0aGRyYXcgZXNjcm93LgAAABBzZXRfYm91bnR5X3Rva2VuAAAAAQAAAAAAAAAFdG9rZW4AAAAAAAATAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAAAAAFZBY2N1bXVsYXRlZCB3ZWlnaHQgZm9yIGBvdXRjb21lYCBpbiBgcm91bmRgIGFjcm9zcyBib3RoIG1lc3NhZ2UKdmVyc2lvbnMgKGlzc3VlICMzMjYpLgAAAAAAEHNpZ25hdHVyZV93ZWlnaHQAAAADAAAAAAAAAAltYXJrZXRfaWQAAAAAAAAGAAAAAAAAAAVyb3VuZAAAAAAAAAQAAAAAAAAAB291dGNvbWUAAAAH0AAAAA9BdHRlc3RlZE91dGNvbWUAAAAAAQAAAAQ=",
        "AAAABQAAAEUjMzQ0OiBvbmUgdmV0byB2b3RlOyBgY2FuY2VsbGVkYCBvbmNlIHRoZSBjb21taXR0ZWUgdGhyZXNob2xkIGlzIG1ldC4AAAAAAAAAAAAAEUd1YXJkaWFuQWN0VmV0b2VkAAAAAAAAAQAAABNndWFyZGlhbl9hY3RfdmV0b2VkAAAAAAQAAAAAAAAACW1hcmtldF9pZAAAAAAAAAYAAAABAAAAAAAAAAZtZW1iZXIAAAAAABMAAAAAAAAAAAAAAAZ2ZXRvZXMAAAAAAAQAAAAAAAAAAAAAAAljYW5jZWxsZWQAAAAAAAABAAAAAAAAAAI=",
        "AAAABQAAAMJgUHJpY2VSZXNvbHV0aW9uYCBwbHVzIHdoZXRoZXIgdGhlIHByaWNlIGNhbWUgZnJvbSBhIHN0b3JlZApbYFByaWNlU25hcHNob3RgXS4gQm90aCBhcmUgZW1pdHRlZCBmb3Igb25lIHJlbGVhc2Ugc28gaW5kZXhlcnMgZGVjb2RpbmcKYFByaWNlUmVzb2x1dGlvbmAga2VlcCB3b3JraW5nIHdoaWxlIHRoZXkgbW92ZSB0byB0aGlzIGV2ZW50LgAAAAAAAAAAABFQcmljZVJlc29sdXRpb25WMgAAAAAAAAEAAAATcHJpY2VfcmVzb2x1dGlvbl92MgAAAAAFAAAAAAAAAAltYXJrZXRfaWQAAAAAAAAGAAAAAQAAAAAAAAAFcHJpY2UAAAAAAAALAAAAAAAAAAAAAAAPcHJpY2VfdGltZXN0YW1wAAAAAAYAAAAAAAAAAAAAAAdvdXRjb21lAAAAB9AAAAAHT3V0Y29tZQAAAAAAAAAAAAAAAA1mcm9tX3NuYXBzaG90AAAAAAAAAQAAAAAAAAAC",
        "AAAABQAAAAAAAAAAAAAAEVJvdGF0aW9uQ2FuY2VsbGVkAAAAAAAAAQAAABJyb3RhdGlvbl9jYW5jZWxsZWQAAAAAAAEAAAAAAAAADGNvbW1pdHRlZV9pZAAAAAYAAAABAAAAAg==",
        "AAAABQAAAAAAAAAAAAAAEVZldG9Db25maWdDaGFuZ2VkAAAAAAAAAQAAABN2ZXRvX2NvbmZpZ19jaGFuZ2VkAAAAAAEAAAAAAAAABmNvbmZpZwAAAAAD6AAAB9AAAAAKVmV0b0NvbmZpZwAAAAAAAAAAAAI=",
        "AAAAAgAAAC5HdWFyZGlhbiBhY3Rpb24gdHlwZSBlbWl0dGVkIGZvciBhdWRpdCB0cmFpbHMuAAAAAAAAAAAAEkd1YXJkaWFuQWN0aW9uS2luZAAAAAAAAgAAAAAAAAAAAAAABFZvaWQAAAAAAAAAAAAAAA5DYW5jZWxQcm9wb3NhbAAA",
        "AAAAAQAAADEjMzQ0OiBhIHNjaGVkdWxlZCBndWFyZGlhbiBhY3Qgb24gYSBsYXJnZSBtYXJrZXQuAAAAAAAAAAAAABJQZW5kaW5nR3VhcmRpYW5BY3QAAAAAAAYAAAAAAAAAA2V0YQAAAAAGAAAAAAAAAARraW5kAAAH0AAAAA9HdWFyZGlhbkFjdEtpbmQAAAAAAAAAAAZyZWFzb24AAAAAB9AAAAAOR3VhcmRpYW5SZWFzb24AAAAAAAAAAAAMc2NoZWR1bGVkX2F0AAAABgAAAEJUaGUgcnVsaW5nIG9mIGEgYFNldHRsZURpc3B1dGVgIGFjdDsgYEludmFsaWRgICh1bnVzZWQpIG90aGVyd2lzZS4AAAAAAAd2ZXJkaWN0AAAAB9AAAAAHVmVyZGljdAAAAAAAAAAABnZldG9lcwAAAAAABA==",
        "AAAAAAAAATZPbmUtd2F5IHN3aXRjaCB0aGF0IHJldGlyZXMgdGhlIHYxIGF0dGVzdGF0aW9uIG1lc3NhZ2UgKGlzc3VlICMzMjYpOgphZnRlcndhcmRzIGBzdWJtaXRfc2lnbmF0dXJlc2AgcmV0dXJucyBgV3JvbmdNb2RlYCBhbmQgb25seQpgc3VibWl0X3NpZ25hdHVyZXNfdjJgIGlzIGFjY2VwdGVkLiBBZG1pbiBvbmx5OyBpbiBkZXBsb3ltZW50IHRoZQphZG1pbiBpcyB0aGUgZ292ZXJuYW5jZSB0aW1lbG9jaywgc28gdGhlIHN3aXRjaCBpcyBpdHNlbGYgZGVsYXllZC4KVGhlcmUgaXMgZGVsaWJlcmF0ZWx5IG5vIHdheSB0byB0dXJuIHYxIGJhY2sgb24uAAAAAAARZGlzYWJsZV9hdHRlc3RfdjEAAAAAAAAAAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAAAAAGhDb21taXR0ZWUgZXNjYWxhdGlvbjogZWFjaCBtZW1iZXIgdm90ZXMgb25jZTsgdGhlIGZpcnN0IHZlcmRpY3QgdG8KZ2F0aGVyIGBrYCB2b3RlcyBzZXR0bGVzIHRoZSBkaXNwdXRlLgAAABFlc2NhbGF0aW9uX2F0dGVzdAAAAAAAAAMAAAAAAAAACW1hcmtldF9pZAAAAAAAAAYAAAAAAAAABm1lbWJlcgAAAAAAEwAAAAAAAAAHdmVyZGljdAAAAAfQAAAAB1ZlcmRpY3QAAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAAAAALsjMTQ5OiBbYFJlc29sdmVyOjpyZXNvbHZlX3ByaWNlYF0gdGhhdCBwYXlzIHRoZSBtYXJrZXQncyBib3VudHkgdG8KYGNhbGxlcmAuIFRoZSBwYXlvdXQgaGFwcGVucyBpbiB0aGUgc2FtZSBpbnZvY2F0aW9uIHRoYXQgbWFrZXMgdGhlCm1hcmtldCBmaW5hbCwgc28gYSBjYWxsIHRoYXQgZmFpbHMgYWxzbyBwYXlzIG5vdGhpbmcuAAAAABFyZXNvbHZlX3ByaWNlX2ZvcgAAAAAAAAIAAAAAAAAABmNhbGxlcgAAAAAAEwAAAAAAAAAJbWFya2V0X2lkAAAAAAAABgAAAAEAAAPpAAAH0AAAAAdPdXRjb21lAAAAAAM=",
        "AAAAAAAAADAjMzQ0OiBgc2V0dGxlX2Rpc3B1dGVgIGZvciBhIGNvbW1pdHRlZSBndWFyZGlhbi4AAAARc2V0dGxlX2Rpc3B1dGVfdjIAAAAAAAADAAAAAAAAAAltYXJrZXRfaWQAAAAAAAAGAAAAAAAAAAd2ZXJkaWN0AAAAB9AAAAAHVmVyZGljdAAAAAAAAAAAB3NpZ25lcnMAAAAD6gAAABMAAAABAAAD6QAAAAIAAAAD",
        "AAAAAAAAAhRDb3VudHMgRWQyNTUxOSBzaWduYXR1cmVzIGZyb20gYSB3ZWlnaHRlZCBjb21taXR0ZWUuIFBlcm1pc3Npb25sZXNzOiB0aGUKc2lnbmF0dXJlcywgbm90IHRoZSBzdWJtaXR0ZXIsIGNhcnJ5IHRoZSBhdXRob3JpdHkuIEVhY2ggc2lnbmF0dXJlIGlzCm92ZXIgdGhlIG1lc3NhZ2UgYnVpbHQgYnkgYGF0dGVzdGF0aW9uX21lc3NhZ2VgOyBub24tbWVtYmVycyBhbmQga2V5cwp0aGF0IGFscmVhZHkgc2lnbmVkIHRoaXMgcm91bmQgKGZvciBlaXRoZXIgb3V0Y29tZSkgYXJlIHNraXBwZWQsIGFuZCBhCnNpbmdsZSBpbnZhbGlkIHNpZ25hdHVyZSBhYm9ydHMgdGhlIHdob2xlIGJhdGNoLCBzbyBzdWJtaXR0ZXJzIHNob3VsZApwcmUtZmlsdGVyIHdpdGggYSB2ZXJpZmllci4gT25jZSB0aGUgYWNjdW11bGF0ZWQgd2VpZ2h0IGZvciBgb3V0Y29tZWAKZmlyc3QgcmVhY2hlcyB0aGUgdGhyZXNob2xkIGEgcHJvcG9zYWwgaXMgcmVjb3JkZWQgYW5kIHRoZSBkaXNwdXRlCndpbmRvdyBzdGFydHM7IGxhdGVyIGNhbGxzIG5ldmVyIG1vdmUgaXQuAAAAEXN1Ym1pdF9zaWduYXR1cmVzAAAAAAAABAAAAAAAAAAJbWFya2V0X2lkAAAAAAAABgAAAAAAAAAHb3V0Y29tZQAAAAfQAAAAB091dGNvbWUAAAAAAAAAAAVyb3VuZAAAAAAAAAQAAAAAAAAABHNpZ3MAAAPqAAAD7QAAAAIAAAPuAAAAIAAAA+4AAABAAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAAAAAHRBIHZldG8tY29tbWl0dGVlIG1lbWJlciB2ZXRvZXMgdGhlIG1hcmtldCdzIHNjaGVkdWxlZCBndWFyZGlhbiBhY3QuCkF0IHRoZSBjb21taXR0ZWUgdGhyZXNob2xkIHRoZSBhY3QgaXMgY2FuY2VsbGVkLgAAABF2ZXRvX2d1YXJkaWFuX2FjdAAAAAAAAAIAAAAAAAAACW1hcmtldF9pZAAAAAAAAAYAAAAAAAAABm1lbWJlcgAAAAAAEwAAAAEAAAPpAAAAAgAAAAM=",
        "AAAABQAAAI9gcHJvcG9zYWxfb3V0Y29tZWAgKGxpa2UgYEF0dGVzdGVkOjpvdXRjb21lYCkgd2FzIGEgbWFya2V0LWNvcmUgYE91dGNvbWVgOwpgWWVzYC9gTm9gIGVuY29kZSBpZGVudGljYWxseSwgc28gb25seSBgSW52YWxpZGAgaXMgbmV3IHRvIGRlY29kZXJzLgAAAAAAAAAAEkZhbGxiYWNrU3VwZXJzZWRlZAAAAAAAAQAAABNmYWxsYmFja19zdXBlcnNlZGVkAAAAAAIAAAAAAAAACW1hcmtldF9pZAAAAAAAAAYAAAABAAAAAAAAABBwcm9wb3NhbF9vdXRjb21lAAAH0AAAAA9BdHRlc3RlZE91dGNvbWUAAAAAAAAAAAI=",
        "AAAAAQAAANdTdG9yZWQgbGluayBjb25uZWN0aW5nIGFuIGF0dGVzdGF0aW9uIHRvIGEgcmVhc29uaW5nIHJlZ2lzdHJ5IHRyYWNlLgpgb3V0Y29tZWAgd2FzIGEgbWFya2V0LWNvcmUgYE91dGNvbWVgIGJlZm9yZSBgSW52YWxpZGAgYXR0ZXN0YXRpb25zOyB0aGUKdHdvIGVudW1zIGVuY29kZSBgWWVzYC9gTm9gIGlkZW50aWNhbGx5LCBzbyBlYXJsaWVyIGVudHJpZXMgc3RpbGwgZGVjb2RlLgAAAAAAAAAAE0F0dGVzdGF0aW9uRXZpZGVuY2UAAAAABQAAAAAAAAALYXR0ZXN0ZWRfYXQAAAAABgAAAAAAAAAHb3V0Y29tZQAAAAfQAAAAD0F0dGVzdGVkT3V0Y29tZQAAAAAAAAAABnNpZ25lcgAAAAAAEwAAAAAAAAAKdHJhY2VfaGFzaAAAAAAD7gAAACAAAAAAAAAACHRyYWNlX2lkAAAABg==",
        "AAAAAAAAAEJUaGUgZ3VhcmRpYW4tZWxlY3QgYWNjZXB0czsgYSBjb21taXR0ZWUgbmVlZHMgdGhyZXNob2xkIGBzaWduZXJzYC4AAAAAABJhY2NlcHRfZ3VhcmRpYW5fdjIAAAAAAAEAAAAAAAAAB3NpZ25lcnMAAAAD6gAAABMAAAABAAAD6QAAAAIAAAAD",
        "AAAAAAAAACRXaGV0aGVyIGBkaXNhYmxlX2F0dGVzdF92MWAgaGFzIHJ1bi4AAAASYXR0ZXN0X3YxX2Rpc2FibGVkAAAAAAAAAAAAAQAAAAE=",
        "AAAAAAAAAHcjMzQ0OiBgY2FuY2VsX3Byb3Bvc2FsYCBmb3IgYSBjb21taXR0ZWUgZ3VhcmRpYW4sIHdob3NlIGBzaWduZXJzYAooZWFjaCBhdXRob3JpemluZykgbXVzdCBtZWV0IHRoZSBjb21taXR0ZWUgdGhyZXNob2xkLgAAAAASY2FuY2VsX3Byb3Bvc2FsX3YyAAAAAAADAAAAAAAAAAltYXJrZXRfaWQAAAAAAAAGAAAAAAAAAAZyZWFzb24AAAAAB9AAAAAOR3VhcmRpYW5SZWFzb24AAAAAAAAAAAAHc2lnbmVycwAAAAPqAAAAEwAAAAEAAAPpAAAAAgAAAAM=",
        "AAAAAAAAAIRQYXlzIGEgc2V0dGxlZCBkaXNwdXRlJ3MgYm9uZCB0byBpdHMgcGF5ZWUgKHRoZSBkaXNwdXRlciwgb3IgdGhlCm1hcmtldC1jb3JlIHRyZWFzdXJ5IHdoZW4gdGhlIHByb3Bvc2FsIHdhcyB1cGhlbGQpLiBQZXJtaXNzaW9ubGVzcy4AAAASY2xhaW1fZGlzcHV0ZV9ib25kAAAAAAABAAAAAAAAAAltYXJrZXRfaWQAAAAAAAAGAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAAAAAxlSZXZlYWxzIGEgdGltZS13ZWlnaHRlZC1hdmVyYWdlIHByaWNlIHJ1bGUgY29tbWl0dGVkIHRvIGFzCmBzaGEyNTYoVFdBUF9TUEVDX0RPTUFJTiB8fCBYRFIoVHdhcENvbmZpZykpYCAoaXNzdWUgIzI3KS4gU2FtZQpjb21taXQvcmV2ZWFsIGZsb3cgYXMgW2ByZWdpc3Rlcl9zY2FsZWRfcHJpY2Vfc3BlY2BdLCB3aXRoIHR3bwpkaWZmZXJlbmNlcy4gRmlyc3QsIHRoZSBzdGF0aWMgdmFsaWRhdGlvbgooW2B2YWxpZGF0ZV90d2FwX3J1bGVgXSk6IGB3aW5kb3cgPiAwYCwgYG1pbl9zYW1wbGVzID49IDJgLApgbWF4X2dhcGAgaW4gYCgwLCB3aW5kb3ddYCwgYHRocmVzaG9sZCA+PSAwYC4gU2Vjb25kLCBmZWFzaWJpbGl0eSBpcwpjaGVja2VkICphZ2FpbnN0IHRoZSBsaXZlIGZlZWQqOiB0aGUgZ3JpZCBwZXJpb2Qgb25seSBleGlzdHMKb24tY2hhaW4sIHNvIHJlZ2lzdHJhdGlvbiBjYWxscyBgcmVzb2x1dGlvbigpYCBvbiB0aGUgY29uZmlndXJlZApyZWZsZWN0b3IgYW5kIHJlamVjdHMgYHdpbmRvdyAvIHJlc29sdXRpb24gPiBNQVhfVFdBUF9TQU1QTEVTYCBvcgpgbWluX3NhbXBsZXMgPiB3aW5kb3cgLyByZXNvbHV0aW9uYCB3aXRoIGBJbnZhbGlkQ29uZmlnYC4gVGhpcyBtYWtlcwp0aGUgcmVmbGVjdG9yIHJlcXVpcmVkIHJlYWNoYWJsZSBhdCByZWdpc3RyYXRpb24gKGEgdHJhcHBpbmcgZmVlZApnaXZlcyBgUHJpY2VVbmF2YWlsYWJsZWApIOKAlCBkZWxpYmVyYXRlOiBhbiB1bnJlc29sdmFibGUgVFdBUCBtYXJrZXQKaXMgY2F1Z2h0IGF0IHJldmVhbCB0aW1lLCBub3QgYXQgY2xvc2UuAAAAAAAAEnJlZ2lzdGVyX3R3YXBfc3BlYwAAAAAAAgAAAAAAAAAJbWFya2V0X2lkAAAAAAAABgAAAAAAAAAEc3BlYwAAB9AAAAAKVHdhcENvbmZpZwAAAAAAAQAAA+kAAAACAAAAAw==",
        "AAAABQAAAGIjMzQ0OiBhIHNjaGVkdWxlZCBhY3QgcmFuIChgZXhlY3V0ZWRgKSwgb3Igd2FzIGRyb3BwZWQgYmVjYXVzZSBpdHMKcmVhc29uIG5vIGxvbmdlciBoZWxkIGF0IGBldGFgLgAAAAAAAAAAABNHdWFyZGlhbkFjdEV4ZWN1dGVkAAAAAAEAAAAVZ3VhcmRpYW5fYWN0X2V4ZWN1dGVkAAAAAAAABAAAAAAAAAAJbWFya2V0X2lkAAAAAAAABgAAAAEAAAAAAAAABGtpbmQAAAfQAAAAD0d1YXJkaWFuQWN0S2luZAAAAAAAAAAAAAAAAAZyZWFzb24AAAAAB9AAAAAOR3VhcmRpYW5SZWFzb24AAAAAAAAAAAAAAAAACGV4ZWN1dGVkAAAAAQAAAAAAAAAC",
        "AAAABQAAAIAjMzI2OiBhIGJhdGNoIG9mIHdlaWdodGVkLWtleSBzaWduYXR1cmVzIGFkZGVkIHdlaWdodCB0byBgb3V0Y29tZWAgaW4KYHJvdW5kYC4gYHZlcnNpb25gIGlzIHRoZSBzaWduZWQtbWVzc2FnZSB2ZXJzaW9uICgxIG9yIDIpLgAAAAAAAAATU2lnbmF0dXJlc1N1Ym1pdHRlZAAAAAABAAAAFHNpZ25hdHVyZXNfc3VibWl0dGVkAAAABQAAAAAAAAAJbWFya2V0X2lkAAAAAAAABgAAAAEAAAAAAAAABXJvdW5kAAAAAAAABAAAAAAAAAAAAAAAB291dGNvbWUAAAAH0AAAAA9BdHRlc3RlZE91dGNvbWUAAAAAAAAAAAAAAAAMYWRkZWRfd2VpZ2h0AAAABAAAAAAAAAAAAAAAB3ZlcnNpb24AAAAABAAAAAAAAAAC",
        "AAAAAAAAAQMjMjk3OiBQZXJtaXNzaW9ubGVzc2x5IHBpbnMgdGhlIGNvbW1pdHRlZSBlcG9jaCBmb3IgYSBtYXJrZXQgdG8gdGhlCmVwb2NoIGluIGZvcmNlIGF0IGBjbG9zZV90aW1lYC4gQ2FuIGJlIGNhbGxlZCBieSBrZWVwZXJzIHJpZ2h0IGFmdGVyCmNsb3NlLCBiZWZvcmUgYW55IHJvdGF0aW9uIGxhbmRzLiBJZGVtcG90ZW50OiBpZiBhbHJlYWR5IHBpbm5lZCwgdGhlCmV4aXN0aW5nIHBpbiBpcyBrZXB0LiBNdXN0IG5vdCBydW4gYmVmb3JlIGNsb3NlX3RpbWUuAAAAABNwaW5fY29tbWl0dGVlX2Vwb2NoAAAAAAEAAAAAAAAACW1hcmtldF9pZAAAAAAAAAYAAAABAAAD6QAAA+0AAAACAAAABgAAAAQAAAAD",
        "AAAAAAAAATpSZXZlYWxzIHRoZSByZXNvbHV0aW9uIHJ1bGUgY29tbWl0dGVkIHRvIGF0IG1hcmtldCBjcmVhdGlvbi4gQW55b25lCm1heSBjYWxsIHRoaXMgKHRoZXJlIGlzIG5vIGFkbWluIGdhdGUpIGJlY2F1c2UgdGhlIG9ubHkgdGhpbmcgdGhhdAptYWtlcyBhIHNwZWMgYWNjZXB0YWJsZSBpcyB0aGF0IGl0IGhhc2hlcyB0byBgbWFya2V0LnJlc29sdXRpb25faGFzaGAK4oCUIHRoZSBjb21taXRtZW50LCBub3QgdGhlIGNhbGxlciwgaXMgdGhlIGF1dGhvcml0eS4gRmFpbHMgaWYgYSBzcGVjCndhcyBhbHJlYWR5IHJlZ2lzdGVyZWQgZm9yIHRoaXMgbWFya2V0LgAAAAAAE3JlZ2lzdGVyX3ByaWNlX3NwZWMAAAAAAgAAAAAAAAAJbWFya2V0X2lkAAAAAAAABgAAAAAAAAAEc3BlYwAAB9AAAAALUHJpY2VDb25maWcAAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAAAAAL1XaGVuIGBleHBpcmVfbWFya2V0YCBiZWNvbWVzIGNhbGxhYmxlIGZvciBgbWFya2V0X2lkYDogYGNsb3NlX3RpbWVgIHBsdXMKW2BSRVNPTFVUSU9OX0dSQUNFX1NFQ1NgXS4gTmVlZHMgb25seSBtYXJrZXQtY29yZSdzIGBjbG9zZV90aW1lYCwgc28gaXQKaXMga25vd24gYmVmb3JlIChhbmQgd2l0aG91dCkgYSBzcGVjIHJldmVhbC4AAAAAAAATcmVzb2x1dGlvbl9kZWFkbGluZQAAAAABAAAAAAAAAAltYXJrZXRfaWQAAAAAAAAGAAAAAQAAA+kAAAAGAAAAAw==",
        "AAAAAAAAAFRDb25maWd1cmVzIHRoZSByZWFzb25pbmcgcmVnaXN0cnkgY29udHJhY3QgYWRkcmVzcyBhbmQgZXZpZGVuY2UgcG9saWN5IChhZG1pbiBvbmx5KS4AAAATc2V0X2V2aWRlbmNlX2NvbmZpZwAAAAACAAAAAAAAAAhyZWdpc3RyeQAAABMAAAAAAAAABnBvbGljeQAAAAAH0AAAAA5FdmlkZW5jZVBvbGljeQAAAAAAAQAAA+kAAAACAAAAAw==",
        "AAAABQAAAKMjMjk3OiBFbWl0dGVkIHdoZW4gYSBjb21taXR0ZWUgbWFya2V0J3MgZXBvY2ggaXMgcGlubmVkIHRvIHRoZSBlcG9jaCBpbgpmb3JjZSBhdCBjbG9zZV90aW1lLCBlaXRoZXIgdGhyb3VnaCB0aGUgZmlyc3QgYXR0ZXN0YXRpb24gb3IgdGhyb3VnaApgcGluX2NvbW1pdHRlZV9lcG9jaGAuAAAAAAAAAAAUQ29tbWl0dGVlRXBvY2hQaW5uZWQAAAABAAAAFmNvbW1pdHRlZV9lcG9jaF9waW5uZWQAAAAAAAMAAAAAAAAACW1hcmtldF9pZAAAAAAAAAYAAAABAAAAAAAAAAxjb21taXR0ZWVfaWQAAAAGAAAAAAAAAAAAAAAFZXBvY2gAAAAAAAAEAAAAAAAAAAI=",
        "AAAABQAAAAAAAAAAAAAAFEd1YXJkaWFuQWN0U2NoZWR1bGVkAAAAAQAAABZndWFyZGlhbl9hY3Rfc2NoZWR1bGVkAAAAAAAEAAAAAAAAAAltYXJrZXRfaWQAAAAAAAAGAAAAAQAAAAAAAAAEa2luZAAAB9AAAAAPR3VhcmRpYW5BY3RLaW5kAAAAAAAAAAAAAAAABnJlYXNvbgAAAAAH0AAAAA5HdWFyZGlhblJlYXNvbgAAAAAAAAAAAAAAAAADZXRhAAAAAAYAAAAAAAAAAg==",
        "AAAABQAAAAAAAAAAAAAAFFJlc29sdXRpb25Qcm9wb3NlZFYyAAAAAQAAABZyZXNvbHV0aW9uX3Byb3Bvc2VkX3YyAAAAAAADAAAAAAAAAAltYXJrZXRfaWQAAAAAAAAGAAAAAQAAAAAAAAAHb3V0Y29tZQAAAAfQAAAAD0F0dGVzdGVkT3V0Y29tZQAAAAAAAAAAAAAAAAtwcm9wb3NlZF9hdAAAAAAGAAAAAAAAAAI=",
        "AAAAAAAAAFJBdHRlc3RzIHRvIGFuIG91dGNvbWUgYmFja2VkIGJ5IGFuIG9uLWNoYWluIHJlYXNvbmluZyB0cmFjZSBpbiByZWFzb25pbmctcmVnaXN0cnkuAAAAAAAUYXR0ZXN0X3dpdGhfZXZpZGVuY2UAAAAEAAAAAAAAAAltYXJrZXRfaWQAAAAAAAAGAAAAAAAAAAZzaWduZXIAAAAAABMAAAAAAAAAB291dGNvbWUAAAAH0AAAAA9BdHRlc3RlZE91dGNvbWUAAAAAAAAAAAh0cmFjZV9pZAAAAAYAAAABAAAD6QAAAAIAAAAD",
        "AAAAAAAAAHEjMjk3OiBWaWV3IHJldHVybmluZyB0aGUgbWVtYmVycyBhbmQgdGhyZXNob2xkIGZvciBhIGNvbW1pdHRlZSBhdCBhCnNwZWNpZmljIGVwb2NoLCBmcm9tIHRoZSBgTWVtYmVyQXRgIHNuYXBzaG90LgAAAAAAABRjb21taXR0ZWVfbWVtYmVyc19hdAAAAAIAAAAAAAAADGNvbW1pdHRlZV9pZAAAAAYAAAAAAAAABWVwb2NoAAAAAAAABAAAAAEAAAPpAAAD7QAAAAIAAAPqAAAAEwAAAAQAAAAD",
        "AAAAAAAAALtQZXJtaXNzaW9ubGVzcyBhZnRlciBgZXRhYDogcmUtY2hlY2tzIHRoZSBhY3QncyByZWFzb24gYW5kIHBlcmZvcm1zCml0LiBSZXR1cm5zIGBmYWxzZWAgKGFuZCBkcm9wcyB0aGUgYWN0KSBpZiB0aGUgcmVhc29uIG5vIGxvbmdlciBob2xkcywKZS5nLiB0aGUgZmVlZCByZWNvdmVyZWQgb3IgdGhlIHByb3Bvc2FsIGlzIGdvbmUuAAAAABRleGVjdXRlX2d1YXJkaWFuX2FjdAAAAAEAAAAAAAAACW1hcmtldF9pZAAAAAAAAAYAAAABAAAD6QAAAAEAAAAD",
        "AAAAAAAAAJ0jMTQ5OiBbYFJlc29sdmVyOjpmaW5hbGl6ZV9zaWduZXJzYF0gdGhhdCBwYXlzIHRoZSBtYXJrZXQncyBib3VudHkgdG8KYGNhbGxlcmAsIHdpdGggdGhlIHNhbWUgc2luZ2xlLWludm9jYXRpb24gZ3VhcmFudGVlIGFzCltgUmVzb2x2ZXI6OnJlc29sdmVfcHJpY2VfZm9yYF0uAAAAAAAAFGZpbmFsaXplX3NpZ25lcnNfZm9yAAAAAgAAAAAAAAAGY2FsbGVyAAAAAAATAAAAAAAAAAltYXJrZXRfaWQAAAAAAAAGAAAAAQAAA+kAAAfQAAAAD0F0dGVzdGVkT3V0Y29tZQAAAAAD",
        "AAAAAAAAAFxHdWFyZGlhbiBhY3Rpb246IHZvaWRzIGEgbWFya2V0IHN1YmplY3QgdG8gdmVyaWZpZWQgb24tY2hhaW4gcmVhc29uIGNvZGVzIGFuZCBncmFjZSBwZXJpb2RzLgAAABRndWFyZGlhbl92b2lkX21hcmtldAAAAAIAAAAAAAAACW1hcmtldF9pZAAAAAAAAAYAAAAAAAAABnJlYXNvbgAAAAAH0AAAAA5HdWFyZGlhblJlYXNvbgAAAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAAAAAAAAAAAUcGVuZGluZ19ndWFyZGlhbl9hY3QAAAABAAAAAAAAAAltYXJrZXRfaWQAAAAAAAAGAAAAAQAAA+gAAAfQAAAAElBlbmRpbmdHdWFyZGlhbkFjdAAA",
        "AAAAAAAAAFBSZWdpc3RlcnMgYSBoeWJyaWQgcmVzb2x1dGlvbiBzcGVjaWZpY2F0aW9uIChwcmljZSBmZWVkIHdpdGggYXR0ZXN0ZWQgZmFsbGJhY2spLgAAABRyZWdpc3Rlcl9oeWJyaWRfc3BlYwAAAAIAAAAAAAAACW1hcmtldF9pZAAAAAAAAAYAAAAAAAAABHNwZWMAAAfQAAAADEh5YnJpZENvbmZpZwAAAAEAAAPpAAAAAgAAAAM=",
        "AAAAAAAAAENTZWUgYHJlZ2lzdGVyX3ByaWNlX3NwZWNgIOKAlCBzYW1lIGNvbW1pdC9yZXZlYWwgcnVsZSwgc2lnbmVyIG1vZGUuAAAAABRyZWdpc3Rlcl9zaWduZXJfc3BlYwAAAAIAAAAAAAAACW1hcmtldF9pZAAAAAAAAAYAAAAAAAAABHNwZWMAAAfQAAAADFNpZ25lckNvbmZpZwAAAAEAAAPpAAAAAgAAAAM=",
        "AAAAAAAAAtVWZXJzaW9uIDIgb2YgW2BSZXNvbHZlcjo6c3VibWl0X3NpZ25hdHVyZXNgXSAoaXNzdWUgIzMyNik6IHRoZSBzaWduZWQKbWVzc2FnZSBpcyBidWlsdCBieSBgYXR0ZXN0YXRpb25fbWVzc2FnZV92MmAsIHdob3NlIG91dGNvbWUgYnl0ZSBjYW4KZW5jb2RlIFtgQXR0ZXN0ZWRPdXRjb21lOjpJbnZhbGlkYF0sIHNvIGEgd2VpZ2h0ZWQgY29tbWl0dGVlIGNhbiB2b2lkIGEKbWFya2V0IHdob3NlIHF1ZXN0aW9uIHR1cm5lZCBvdXQgdG8gYmUgdW5hbnN3ZXJhYmxlLgoKU2FtZSBwcmVjb25kaXRpb25zIGFzIHYxLiBBIGtleSBzaWducyBhdCBtb3N0IG9uY2UgcGVyIHJvdW5kIGFjcm9zcwpldmVyeSBvdXRjb21lICphbmQqIGJvdGggbWVzc2FnZSB2ZXJzaW9ucyAobm8gZXF1aXZvY2F0aW9uKTsgdjEgYW5kIHYyCnNpZ25hdHVyZXMgZm9yIHRoZSBzYW1lIFllcy9ObyBvdXRjb21lIGluIG9uZSByb3VuZCBhZGQgdXAuIEFuCmBJbnZhbGlkYCB3ZWlnaHQgY3Jvc3NpbmcgdGhlIHRocmVzaG9sZCBkaXNwbGFjZXMgYSBwZW5kaW5nIFllcy9Obwpwcm9wb3NhbCBvbmNlLCB0aGUgc2FtZSBydWxlIGFkZHJlc3MtYmFzZWQgc2lnbmVycyBmb2xsb3cuIEEgdjEKc2lnbmF0dXJlIHN1Ym1pdHRlZCBoZXJlIChvciBhIHYyIG9uZSB0byBgc3VibWl0X3NpZ25hdHVyZXNgKSBmYWlscwp2ZXJpZmljYXRpb24gYW5kIGFib3J0cyB0aGUgYmF0Y2gsIHNvIHByZS12ZXJpZnkgb2ZmLWNoYWluLgAAAAAAABRzdWJtaXRfc2lnbmF0dXJlc192MgAAAAQAAAAAAAAACW1hcmtldF9pZAAAAAAAAAYAAAAAAAAAB291dGNvbWUAAAAH0AAAAA9BdHRlc3RlZE91dGNvbWUAAAAAAAAAAAVyb3VuZAAAAAAAAAQAAAAAAAAABHNpZ3MAAAPqAAAD7QAAAAIAAAPuAAAAIAAAA+4AAABAAAAAAQAAA+kAAAACAAAAAw==",
        "AAAABQAAAT1FbWl0dGVkIGFsb25nc2lkZSB0aGUgdW5jaGFuZ2VkIFtgUHJpY2VSZXNvbHV0aW9uYF0vW2BQcmljZVJlc29sdXRpb25WMmBdCmZvciBhIFtgU2NhbGVkUHJpY2VDb25maWdgXSBzZXR0bGVtZW50IChpc3N1ZSAjMjYpOiB0aGUgcmF3IGZlZWQgcHJpY2UsCnRoZSBmZWVkJ3MgYGRlY2ltYWxzKClgLCB0aGUgdGhyZXNob2xkIHJlc2NhbGVkIHRvIHRoZSBjb21wYXJpc29uIHNjYWxlLAphbmQgdGhlIGdyaWQtYWxpZ25lZCBsb29rdXAgdGltZXN0YW1wLiBOZXcgZXZlbnQgdHlwZSwgc28gZXhpc3RpbmcKaW5kZXhlciBkZWNvZGVycyBhcmUgdW50b3VjaGVkLgAAAAAAAAAAAAAVUHJpY2VSZXNvbHV0aW9uU2NhbGVkAAAAAAAAAQAAABdwcmljZV9yZXNvbHV0aW9uX3NjYWxlZAAAAAAGAAAAAAAAAAltYXJrZXRfaWQAAAAAAAAGAAAAAQAAAAAAAAAJcmF3X3ByaWNlAAAAAAAACwAAAAAAAAAAAAAADWZlZWRfZGVjaW1hbHMAAAAAAAAEAAAAAAAAAAAAAAAQdGhyZXNob2xkX3NjYWxlZAAAAAsAAAAAAAAAAAAAABBsb29rdXBfdGltZXN0YW1wAAAABgAAAAAAAAAAAAAAB291dGNvbWUAAAAH0AAAAAdPdXRjb21lAAAAAAAAAAAC",
        "AAAABQAAAIsjMzIxOiB3aGVyZSBhIHNjYWxlZCBvciBUV0FQIHJlc29sdXRpb24gZ290IGl0cyBmZWVkIGRhdGEuIEVtaXR0ZWQgbmV4dCB0bwp0aGUgdW5jaGFuZ2VkIGBQcmljZVJlc29sdXRpb25TY2FsZWRgIC8gYFR3YXBSZXNvbHV0aW9uYCBldmVudHMuAAAAAAAAAAAVUHJpY2VSZXNvbHV0aW9uU291cmNlAAAAAAAAAQAAABdwcmljZV9yZXNvbHV0aW9uX3NvdXJjZQAAAAAEAAAAAAAAAAltYXJrZXRfaWQAAAAAAAAGAAAAAQAAAAAAAAANZnJvbV9zbmFwc2hvdAAAAAAAAAEAAAAAAAAAAAAAAAxzdG9yZWRfc2xvdHMAAAAEAAAAAAAAAAAAAAAKbGl2ZV9zbG90cwAAAAAABAAAAAAAAAAC",
        "AAAABQAAAAAAAAAAAAAAFVJlc29sdXRpb25GaW5hbGl6ZWRWMgAAAAAAAAEAAAAXcmVzb2x1dGlvbl9maW5hbGl6ZWRfdjIAAAAAAwAAAAAAAAAJbWFya2V0X2lkAAAAAAAABgAAAAEAAAAAAAAAB291dGNvbWUAAAAH0AAAAA9BdHRlc3RlZE91dGNvbWUAAAAAAAAAAAAAAAAMZmluYWxpemVkX2F0AAAABgAAAAAAAAAC",
        "AAAAAAAAAAAAAAAVY2FuY2VsX2FkbWluX3RyYW5zZmVyAAAAAAAAAAAAAAEAAAPpAAAAAgAAAAM=",
        "AAAAAAAABABQZXJtaXNzaW9ubGVzcyBUV0FQIHNhbXBsZSBzbmFwc2hvdCAoaXNzdWUgIzMyMSkuIFJlY29yZHMgdGhlIGFuc3dlcnMKb2YgdXAgdG8gYG1pbihtYXhfcmVhZHMsIE1BWF9UV0FQX1NOQVBTSE9UX1JFQURTKWAgbm90LXlldC1zdG9yZWQgZ3JpZApzbG90cyB3aG9zZSB0aW1lc3RhbXAgaGFzIGFscmVhZHkgcGFzc2VkLCBzbyBhIFRXQVAgbWFya2V0IHN0aWxsCnJlc29sdmVzIGFmdGVyIHRoZSBmZWVkJ3MgYm91bmRlZCBoaXN0b3J5IGhhcyBhZ2VkIGl0cyBvbGRlc3QgcmVjb3JkcwpvdXQuIGBjYWxsZXJgIG9ubHkgYXV0aG9yaXplcyBiZWluZyByZWNvcmRlZCBhcyB0aGUgc25hcHNob3R0ZXIuCgotIEFsbG93ZWQgYmVmb3JlIGNsb3NlIGZvciBzbG90cyBhbHJlYWR5IGluIHRoZSBwYXN0OiB0aGVpciBhbnN3ZXIgaXMKZmluYWwuCi0gU2xvdHMgYXJlIHJlYWQgb2xkZXN0IGZpcnN0LCBiZWNhdXNlIHRoZSBvbGRlc3QgcmVjb3JkcyBhZ2Ugb3V0IG9mCnRoZSBmZWVkIGZpcnN0LgotIEEgcmVjb3JkIGlzIHZhbGlkYXRlZCBhcyByZXNvbHV0aW9uIHdvdWxkIChgcHJpY2UgPiAwYCBlbHNlCmBJbnZhbGlkUHJpY2VgLCBgdGltZXN0YW1wIDw9IGNsb3NlX3RpbWVgIGVsc2UgYFN0YWxlUHJpY2VgKSBhbmQgbXVzdApub3QgYmUgbmV3ZXIgdGhhbiBpdHMgc2xvdCBxdWVyeSAoYFN0YWxlUHJpY2VgKTsgYW4gaW52YWxpZCByZWNvcmQKYWJvcnRzIHRoZSBjYWxsIGFuZCBpcyBuZXZlciBzdG9yZWQuCi0gIk5vIHJlY29yZCIgaXMgc3RvcmVkIGFzIGBNaXNzaW5nYCBvbmx5IG9uY2UgYHNsb3RfdHMgPD0gbm93IC0gcmVzYCwKc28gYSByZWNvcmQgdGhhdCBpcyBhYm91dCB0byBiZSBwdWJsaXNoZWQgaXMgbm90IGZyb3plbiBhcyBhYnNlbnQuCi0gTWFya2V0cyByZXZlYWxlZCBiZWZvcmUgdGhlIGdyaWQgcGluIGV4aXN0ZWQgZnJlZXplIHRoZSBsaXZlCmByZXNvbHV0aW9uKClgIGludG8gYFR3YXBHcmlkYCBvbiB0aGUgZmlyc3QgY2FsbC4KClN0b3JpbmcgdGhlIGNvcnJlY3QgYW5zd2VyIGVhcmx5AAAAFXNuYXBzaG90X3R3YXBfc2FtcGxlcwAAAAAAAAMAAAAAAAAACW1hcmtldF9pZAAAAAAAAAYAAAAAAAAABmNhbGxlcgAAAAAAEwAAAAAAAAAJbWF4X3JlYWRzAAAAAAAABAAAAAEAAAPpAAAABAAAAAM=",
        "AAAABQAAAGsjMzIxOiBgc25hcHNob3RfdHdhcF9zYW1wbGVzYCBzdG9yZWQgYHN0b3JlZGAgbmV3IHNsb3RzOyBgdG90YWxgIHNsb3RzIG9mCnRoZSBtYXJrZXQncyBncmlkIGFyZSBub3cgc3RvcmVkLgAAAAAAAAAAFlR3YXBTYW1wbGVzU25hcHNob3R0ZWQAAAAAAAEAAAAYdHdhcF9zYW1wbGVzX3NuYXBzaG90dGVkAAAABAAAAAAAAAAJbWFya2V0X2lkAAAAAAAABgAAAAEAAAAAAAAABnN0b3JlZAAAAAAABAAAAAAAAAAAAAAABXRvdGFsAAAAAAAABAAAAAAAAAAAAAAACHRha2VuX2J5AAAAEwAAAAAAAAAC",
        "AAAAAAAAAGAjMjk3OiBWaWV3IHJldHVybmluZyB0aGUgcGlubmVkIChjb21taXR0ZWVfaWQsIGVwb2NoKSBmb3IgYSBtYXJrZXQsIG9yCmBOb25lYCBpZiBub3QgeWV0IHBpbm5lZC4AAAAWbWFya2V0X2NvbW1pdHRlZV9lcG9jaAAAAAAAAQAAAAAAAAAJbWFya2V0X2lkAAAAAAAABgAAAAEAAAPoAAAD7QAAAAIAAAAGAAAABA==",
        "AAAAAAAAAAAAAAAXYWNjZXB0X21hcmtldF9jb3JlX3JvbGUAAAAAAAAAAAA=",
        "AAAAAAAAADYjMzQ0OiBgZ3VhcmRpYW5fdm9pZF9tYXJrZXRgIGZvciBhIGNvbW1pdHRlZSBndWFyZGlhbi4AAAAAABdndWFyZGlhbl92b2lkX21hcmtldF92MgAAAAADAAAAAAAAAAltYXJrZXRfaWQAAAAAAAAGAAAAAAAAAAZyZWFzb24AAAAAB9AAAAAOR3VhcmRpYW5SZWFzb24AAAAAAAAAAAAHc2lnbmVycwAAAAPqAAAAEwAAAAEAAAPpAAAAAgAAAAM=",
        "AAAAAAAAAD1SZWdpc3RlcnMgYSByZXVzYWJsZSBjb21taXR0ZWUgc3BlY2lmaWNhdGlvbiBmb3IgYG1hcmtldF9pZGAuAAAAAAAAF3JlZ2lzdGVyX2NvbW1pdHRlZV9zcGVjAAAAAAIAAAAAAAAACW1hcmtldF9pZAAAAAAAAAYAAAAAAAAABHNwZWMAAAfQAAAADENvbW1pdHRlZVJlZgAAAAEAAAPpAAAAAgAAAAM=",
        "AAAAAAAAAM5SZWdpc3RlcnMgYSBoeWJyaWQgVjIgcmVzb2x1dGlvbiBzcGVjaWZpY2F0aW9uIChwcmljZSBmZWVkIHdpdGggcmljaGVyIGZhbGxiYWNrKS4KClVubGlrZSBgcmVnaXN0ZXJfaHlicmlkX3NwZWNgLCB0aGUgZmFsbGJhY2sgY2FuIGJlIGEgY29tbWl0dGVlIG9yIGEKd2VpZ2h0ZWQta2V5IGdyb3VwLCBub3Qgb25seSBiYXJlIHNpZ25lcnMgKGlzc3VlICMzMTQpLgAAAAAAF3JlZ2lzdGVyX2h5YnJpZF92Ml9zcGVjAAAAAAIAAAAAAAAACW1hcmtldF9pZAAAAAAAAAYAAAAAAAAABHNwZWMAAAfQAAAADkh5YnJpZENvbmZpZ1YyAAAAAAABAAAD6QAAAAIAAAAD",
        "AAAABQAAADIjMzQ0OiBhIGd1YXJkaWFuIGNoYW5nZSB3YXMgcHJvcG9zZWQgYnkgdGhlIGFkbWluLgAAAAAAAAAAABhHdWFyZGlhblRyYW5zZmVyUHJvcG9zZWQAAAABAAAAGmd1YXJkaWFuX3RyYW5zZmVyX3Byb3Bvc2VkAAAAAAACAAAAAAAAAAhndWFyZGlhbgAAB9AAAAALR3VhcmRpYW5SZWYAAAAAAAAAAAAAAAAKZXhwaXJlc19hdAAAAAAABgAAAAAAAAAC",
        "AAAAAAAAAAAAAAAYY2FuY2VsX2d1YXJkaWFuX3RyYW5zZmVyAAAAAAAAAAEAAAPpAAAAAgAAAAM=",
        "AAAAAAAAAIFTZWUgYHJlZ2lzdGVyX3ByaWNlX3NwZWNgIOKAlCBzYW1lIGNvbW1pdC9yZXZlYWwgcnVsZSwgc2lnbmVyIG1vZGUgd2hvc2UKcHJvcG9zYWxzIGNhbiBiZSBjaGFsbGVuZ2VkIHdpdGggYSBib25kIChzZWUgYGRpc3B1dGVgKS4AAAAAAAAYcmVnaXN0ZXJfZGlzcHV0YWJsZV9zcGVjAAAAAgAAAAAAAAAJbWFya2V0X2lkAAAAAAAABgAAAAAAAAAEc3BlYwAAB9AAAAAWRGlzcHV0YWJsZVNpZ25lckNvbmZpZwAAAAAAAQAAA+kAAAACAAAAAw==",
        "AAAABQAAAAAAAAAAAAAAGUd1YXJkaWFuVHJhbnNmZXJDYW5jZWxsZWQAAAAAAAABAAAAG2d1YXJkaWFuX3RyYW5zZmVyX2NhbmNlbGxlZAAAAAAAAAAAAg==",
        "AAAAAAAAAQJDb25zZW50IHRvIG1pZ3JhdGUgb25lIG1hcmtldCBmcm9tIHRoaXMgcmVzb2x2ZXIgdG8gYSBuZXdseSB3aXJlZCByZXNvbHZlci4KVGhlIG1hcmtldC1jb3JlIG1pZ3JhdGlvbiBvbmx5IHN1Y2NlZWRzIHdoaWxlIHRoaXMgcmVzb2x2ZXIncyBhZGRyZXNzCmF1dGhvcml6ZXMgdGhlIG1hcmtldC1jb3JlIGNhbGwsIHNvIHRoaXMgZW50cnlwb2ludCBwcm92aWRlcyBnb3Zlcm5hbmNlCmFja25vd2xlZGdlbWVudCBmcm9tIHRoZSByZXNvbHZlciBhZG1pbi4AAAAAABpjb25zZW50X3Jlc29sdmVyX21pZ3JhdGlvbgAAAAAAAgAAAAAAAAAJbWFya2V0X2lkAAAAAAAABgAAAAAAAAAMbmV3X3Jlc29sdmVyAAAAEwAAAAEAAAPpAAAAAgAAAAM=",
        "AAAAAAAAAj1SZXZlYWxzIGEgZGVjaW1hbC1leHBsaWNpdCBwcmljZSBydWxlIGNvbW1pdHRlZCB0byBhcwpgc2hhMjU2KFNDQUxFRF9TUEVDX0RPTUFJTiB8fCBYRFIoU2NhbGVkUHJpY2VDb25maWcpKWAgKGlzc3VlICMyNikuClNhbWUgY29tbWl0L3JldmVhbCBmbG93IGFzIFtgcmVnaXN0ZXJfcHJpY2Vfc3BlY2BdOwpgdGhyZXNob2xkX2RlY2ltYWxzYCBhYm92ZSBbYE1BWF9USFJFU0hPTERfREVDSU1BTFNgXSBpcwpgSW52YWxpZENvbmZpZ2AgKG5vIGBpMTI4YCBzY2FsZSBmYWN0b3IgZXhpc3RzIHRoYXQgbGFyZ2UpLiBUaGUKcHJlaW1hZ2UgaXMgaXRzIG93biBkb21haW4tdGFnZ2VkIHNwYWNlIHJhdGhlciB0aGFuIGEKYFJlc29sdXRpb25TcGVjYCB2YXJpYW50IGJlY2F1c2UgUFIgIzE3NiBtb3ZlZCB0aGF0IGVudW0gdG8KYG9yYWNsZWRlc2stdHlwZXNgIChlZGl0ZWQgb25seSB2aWEgbWFpbnRhaW5lciBmb2xsb3ctdXA7IHNlZSBBRFIKMDAwMSkg4oCUIGV2ZXJ5IGV4aXN0aW5nIGBQcmljZWAgLyBgU2lnbmVyc2AgLyBWMiBjb21taXRtZW50IHN0YXlzCmJ5dGUtZm9yLWJ5dGUgdmFsaWQgZWl0aGVyIHdheS4AAAAAAAAacmVnaXN0ZXJfc2NhbGVkX3ByaWNlX3NwZWMAAAAAAAIAAAAAAAAACW1hcmtldF9pZAAAAAAAAAYAAAAAAAAABHNwZWMAAAfQAAAAEVNjYWxlZFByaWNlQ29uZmlnAAAAAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAAAAAI5TZWUgYHJlZ2lzdGVyX3ByaWNlX3NwZWNgIOKAlCBzYW1lIGNvbW1pdC9yZXZlYWwgcnVsZSwgd2VpZ2h0ZWQgRWQyNTUxOQpjb21taXR0ZWUgdGhhdCBzaWducyBvZmYtY2hhaW4gYW5kIGlzIHZlcmlmaWVkIGJ5IGBzdWJtaXRfc2lnbmF0dXJlc2AuAAAAAAAacmVnaXN0ZXJfd2VpZ2h0ZWRfa2V5X3NwZWMAAAAAAAIAAAAAAAAACW1hcmtldF9pZAAAAAAAAAYAAAAAAAAABHNwZWMAAAfQAAAAEVdlaWdodGVkS2V5Q29uZmlnAAAAAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAgAAABdXaG8gcnVsZXMgb24gYSBkaXNwdXRlLgAAAAAAAAAACkVzY2FsYXRpb24AAAAAAAIAAAAAAAAALVRoZSByZXNvbHZlciBhZG1pbiwgdGhyb3VnaCBgc2V0dGxlX2Rpc3B1dGVgLgAAAAAAAAhHdWFyZGlhbgAAAAEAAABfYGtgIG9mIHRoZXNlIG1lbWJlcnMsIHRocm91Z2ggYGVzY2FsYXRpb25fYXR0ZXN0YC4gTXVzdCBiZSBkaXNqb2ludApmcm9tIHRoZSBwcm9wb3Npbmcgc2lnbmVycy4AAAAACUNvbW1pdHRlZQAAAAAAAAIAAAPqAAAAEwAAAAQ=",
        "AAAAAQAAAAAAAAAAAAAAC1dlaWdodGVkS2V5AAAAAAIAAACCUmF3IEVkMjU1MTkgcHVibGljIGtleS4gRm9yIGEgYEcuLi5gIGFjY291bnQgYWRkcmVzcyB0aGlzIGlzCmBTdHJLZXkuZGVjb2RlRWQyNTUxOVB1YmxpY0tleShhZGRyZXNzKWA7IGBDLi4uYCBhZGRyZXNzZXMgaGF2ZSBub25lLgAAAAAABnB1YmtleQAAAAAD7gAAACAAAAAAAAAABndlaWdodAAAAAAABA==",
        "AAAAAQAAAEtCaW5kcyBhIG1hcmtldCB0byBhIHJldXNhYmxlIGNvbW1pdHRlZSByZWdpc3RyeSBzdWJqZWN0IHRvIHJvdGF0aW9uIGJvdW5kcy4AAAAAAAAAAAxDb21taXR0ZWVSZWYAAAAEAAAAAAAAAAxjb21taXR0ZWVfaWQAAAAGAAAAAAAAAA5kaXNwdXRlX3dpbmRvdwAAAAAABgAAAAAAAAASbWF4X3JvdGF0aW9uX2RlbHRhAAAAAAAEAAAAAAAAAAltaW5fZXBvY2gAAAAAAAAE",
        "AAAAAQAAAEVEdWFsLXBhdGggcmVzb2x1dGlvbiBtb2RlOiBwcmljZSBmZWVkIGZpcnN0LCBmYWxsaW5nIGJhY2sgdG8gc2lnbmVycy4AAAAAAAAAAAAADEh5YnJpZENvbmZpZwAAAAMAAAAAAAAACGZhbGxiYWNrAAAH0AAAAAxTaWduZXJDb25maWcAAAAAAAAADmZhbGxiYWNrX2FmdGVyAAAAAAAGAAAAAAAAAAVwcmljZQAAAAAAB9AAAAALUHJpY2VDb25maWcA",
        "AAAAAQAAASNFeHRlbmRlZCBoeWJyaWQgbW9kZTogcHJpY2UgZmVlZCBmaXJzdCwgZmFsbGluZyBiYWNrIHRvIGFueSBhdHRlc3RlZAphdXRob3JpdHkgYWZ0ZXIgYGZhbGxiYWNrX2FmdGVyYCBzZWNvbmRzIHBhc3QgYGNsb3NlX3RpbWVgLgoKQSBzZXBhcmF0ZSBzdHJ1Y3QgKG5vdCBhbiBpbi1wbGFjZSB1cGRhdGUgdG8gYEh5YnJpZENvbmZpZ2ApIGJlY2F1c2UKYEh5YnJpZENvbmZpZ2AgaXMgY29uc2Vuc3VzLWNyaXRpY2FsIOKAlCBleGlzdGluZyBjb21taXRtZW50IGhhc2hlcyBtdXN0CmNvbnRpbnVlIHRvIHZlcmlmeS4AAAAAAAAAAA5IeWJyaWRDb25maWdWMgAAAAAAAwAAAAAAAAAIZmFsbGJhY2sAAAfQAAAAEUZhbGxiYWNrQXV0aG9yaXR5AAAAAAAAAAAAAA5mYWxsYmFja19hZnRlcgAAAAAABgAAAAAAAAAFcHJpY2UAAAAAAAfQAAAAC1ByaWNlQ29uZmlnAA==",
        "AAAAAgAAARNUaGUgZnVsbCByZXNvbHV0aW9uIHJ1bGUgYSBtYXJrZXQncyBgcmVzb2x1dGlvbl9oYXNoYCBjb21taXRzIHRvLiBIYXNoaW5nCnRoaXMgKHJhdGhlciB0aGFuIHRoZSBiYXJlIGBQcmljZUNvbmZpZ2AvYFNpZ25lckNvbmZpZ2ApIGtlZXBzIHRoZSB0d28KbW9kZXMgaW4gZGlzam9pbnQgaGFzaCBzcGFjZXMgZXZlbiBpZiB0aGVpciBmaWVsZCBlbmNvZGluZ3MgY291bGQKb3RoZXJ3aXNlIGNvbGxpZGUuIFNlZSBgZG9jcy9hZHIvMDAwMS1yZXNvbHV0aW9uLWNvbW1pdG1lbnQubWRgLgAAAAAAAAAADlJlc29sdXRpb25TcGVjAAAAAAAHAAAAAQAAAAAAAAAFUHJpY2UAAAAAAAABAAAH0AAAAAtQcmljZUNvbmZpZwAAAAABAAAAAAAAAAdTaWduZXJzAAAAAAEAAAfQAAAADFNpZ25lckNvbmZpZwAAAAEAAAAAAAAADFdlaWdodGVkS2V5cwAAAAEAAAfQAAAAEVdlaWdodGVkS2V5Q29uZmlnAAAAAAAAAQAAAAAAAAARU2lnbmVyc0Rpc3B1dGFibGUAAAAAAAABAAAH0AAAABZEaXNwdXRhYmxlU2lnbmVyQ29uZmlnAAAAAAABAAAAAAAAAAlDb21taXR0ZWUAAAAAAAABAAAH0AAAAAxDb21taXR0ZWVSZWYAAAABAAAAAAAAAAZIeWJyaWQAAAAAAAEAAAfQAAAADEh5YnJpZENvbmZpZwAAAAEAAACDRXh0ZW5kZWQgaHlicmlkIHdpdGggcmljaGVyIGZhbGxiYWNrIGF1dGhvcml0eSAoaXNzdWUgIzMxNCkuCkFwcGVuZGVkIGxhc3QgdG8gcHJlc2VydmUgZGlzY3JpbWluYW50IHBvc2l0aW9ucyBvZiBleGlzdGluZyB2YXJpYW50cy4AAAAACEh5YnJpZFYyAAAAAQAAB9AAAAAOSHlicmlkQ29uZmlnVjIAAA==",
        "AAAAAQAAAOBWZXJzaW9uZWQgY29tbWl0bWVudCBlbnZlbG9wZS4gVW5saWtlIGEgYmFyZSBbYFJlc29sdXRpb25TcGVjYF0gaXQgYmluZHMgdGhlCm5ldHdvcmsgYW5kIHRoZSBtYXJrZXQtY29yZSBpbnN0YW5jZSwgYW5kIGNhcnJpZXMgYSBjcmVhdG9yLWNob3NlbiBgc2FsdGAKdGhhdCBtYWtlcyBhIHByZS1yZXZlYWwgYnJ1dGUtZm9yY2Ugb2YgdGhlIChsb3ctZW50cm9weSkgcnVsZSBpbmZlYXNpYmxlLgAAAAAAAAAQUmVzb2x1dGlvblNwZWNWMgAAAAUAAAAAAAAAC21hcmtldF9jb3JlAAAAABMAAAA/YHNoYTI1NihuZXR3b3JrIHBhc3NwaHJhc2UpYCwgaS5lLiBgZW52LmxlZGdlcigpLm5ldHdvcmtfaWQoKWAuAAAAAApuZXR3b3JrX2lkAAAAAAPuAAAAIAAAAAAAAAAEcnVsZQAAB9AAAAAOUmVzb2x1dGlvblNwZWMAAAAAAAAAAAAEc2FsdAAAA+4AAAAgAAAAAAAAAAd2ZXJzaW9uAAAAAAQ=",
        "AAAAAgAAAQ5SaWNoZXIgZmFsbGJhY2sgYXV0aG9yaXR5IGZvciBgSHlicmlkVjJgOiBhbnkgYXR0ZXN0ZWQgcmVzb2x1dGlvbiBtb2RlCnRoYXQgY2FuIHByb2R1Y2UgYSBxdW9ydW0sIG5vdCBqdXN0IGJhcmUgc2lnbmVycy4KClZhcmlhbnRzIGFyZSBpbnRlbnRpb25hbGx5IGFkZGl0aXZlIGFuZCBhcHBlbmRlZCBhZnRlciBgU2lnbmVyc2Agc28gdGhhdApleGlzdGluZyBkaXNjcmltaW5hbnQgcG9zaXRpb25zIGFyZSBzdGFibGUgKFNvcm9iYW4gZW5jb2RlcyBhcyBwb3NpdGlvbmFsKS4AAAAAAAAAAAARRmFsbGJhY2tBdXRob3JpdHkAAAAAAAADAAAAAQAAAClBIHNpbXBsZSB0aHJlc2hvbGQgb2Ygd2VsbC1rbm93biBzaWduZXJzLgAAAAAAAAdTaWduZXJzAAAAAAEAAAfQAAAADFNpZ25lckNvbmZpZwAAAAEAAAAyQSBjb21taXR0ZWUgcmVnaXN0ZXJlZCBpbiB0aGUgcmVzb2x2ZXIncyByZWdpc3RyeS4AAAAAAAlDb21taXR0ZWUAAAAAAAABAAAH0AAAAAxDb21taXR0ZWVSZWYAAAABAAAAMEFuIGV4cGxpY2l0IHNldCBvZiBwdWJrZXlzIHdpdGggcGVyLWtleSB3ZWlnaHRzLgAAAAxXZWlnaHRlZEtleXMAAAABAAAH0AAAABFXZWlnaHRlZEtleUNvbmZpZwAAAA==",
        "AAAAAQAAAAAAAAAAAAAAEVdlaWdodGVkS2V5Q29uZmlnAAAAAAAAAwAAAAAAAAAOZGlzcHV0ZV93aW5kb3cAAAAAAAYAAAAAAAAAB3NpZ25lcnMAAAAD6gAAB9AAAAALV2VpZ2h0ZWRLZXkAAAAAd1RvdGFsIHdlaWdodCB0aGF0IG11c3Qgc2lnbiBvbmUgb3V0Y29tZS4gQ2hvb3NlIGl0IGFib3ZlIGhhbGYgdGhlIHRvdGFsCndlaWdodCBzbyB0d28gb3V0Y29tZXMgY2FuIG5ldmVyIGJvdGggcmVhY2ggaXQuAAAAABB3ZWlnaHRfdGhyZXNob2xkAAAABA==",
        "AAAAAQAAANBBdHRlc3RlZCByZXNvbHV0aW9uIHdob3NlIHByb3Bvc2FsIGNhbiBiZSBjaGFsbGVuZ2VkIHdpdGggYSBib25kIGR1cmluZwp0aGUgZGlzcHV0ZSB3aW5kb3cuIEhhc2hlZCBhcyBgUmVzb2x1dGlvblNwZWM6OlNpZ25lcnNEaXNwdXRhYmxlYCwgYQpzZXBhcmF0ZSB2YXJpYW50LCBzbyBleGlzdGluZyBgU2lnbmVyc2AgY29tbWl0bWVudHMgYXJlIHVuYWZmZWN0ZWQuAAAAAAAAABZEaXNwdXRhYmxlU2lnbmVyQ29uZmlnAAAAAAAGAAAAM0NvbGxhdGVyYWwgZXNjcm93ZWQgYnkgYGRpc3B1dGVgOyBtdXN0IGJlIHBvc2l0aXZlLgAAAAAMZGlzcHV0ZV9ib25kAAAACwAAAAAAAAAOZGlzcHV0ZV93aW5kb3cAAAAAAAYAAAAAAAAACmVzY2FsYXRpb24AAAAAB9AAAAAKRXNjYWxhdGlvbgAAAAAAQ1NlY29uZHMgYWZ0ZXIgYSBkaXNwdXRlIG9wZW5zIGJlZm9yZSBhbnlvbmUgbWF5IHZvaWQgaXQgdW5yZXNvbHZlZC4AAAAAEmVzY2FsYXRpb25fdGltZW91dAAAAAAABgAAAAAAAAAHc2lnbmVycwAAAAPqAAAAEwAAAAAAAAAJdGhyZXNob2xkAAAAAAAABA==" ]),
      options
    )
  }
  public readonly fromJSON = {
    admin: this.txFromJSON<Result<string>>,
        state: this.txFromJSON<ResolutionState>,
        attest: this.txFromJSON<Result<void>>,
        dispute: this.txFromJSON<Result<void>>,
        guardian: this.txFromJSON<Option<GuardianRef>>,
        snapshot: this.txFromJSON<Option<PriceSnapshot>>,
        rule_kind: this.txFromJSON<Option<RuleKind>>,
        spec_kind: this.txFromJSON<SpecKind>,
        twap_grid: this.txFromJSON<Option<u32>>,
        bounty_pool: this.txFromJSON<Option<BountyPool>>,
        evidence_at: this.txFromJSON<Result<AttestationEvidence>>,
        fund_bounty: this.txFromJSON<Result<void>>,
        market_core: this.txFromJSON<string>,
        veto_config: this.txFromJSON<Option<VetoConfig>>,
        accept_admin: this.txFromJSON<Result<void>>,
        bounty_share: this.txFromJSON<i128>,
        cancel_count: this.txFromJSON<u32>,
        resolve_twap: this.txFromJSON<Result<Outcome>>,
        trade_status: this.txFromJSON<Result<TradeStatus>>,
        twap_samples: this.txFromJSON<Map<u64, TwapSlot>>,
        current_round: this.txFromJSON<u32>,
        expire_market: this.txFromJSON<Result<void>>,
        get_committee: this.txFromJSON<Result<Committee>>,
        open_fallback: this.txFromJSON<Result<void>>,
        pending_admin: this.txFromJSON<Option<PendingAdmin>>,
        preview_price: this.txFromJSON<Result<PriceData>>,
        propose_admin: this.txFromJSON<Result<void>>,
        resolve_price: this.txFromJSON<Result<Outcome>>,
        evidence_count: this.txFromJSON<u32>,
        expire_dispute: this.txFromJSON<Result<void>>,
        reclaim_bounty: this.txFromJSON<Result<i128>>,
        settle_dispute: this.txFromJSON<Result<void>>,
        snapshot_price: this.txFromJSON<Result<PriceData>>,
        accept_guardian: this.txFromJSON<Result<void>>,
        cancel_proposal: this.txFromJSON<Result<void>>,
        cancel_rotation: this.txFromJSON<Result<void>>,
        evidence_config: this.txFromJSON<Option<readonly [string, EvidencePolicy]>>,
        market_guardian: this.txFromJSON<Option<GuardianRef>>,
        resolution_role: this.txFromJSON<ResolutionRole>,
        scaled_snapshot: this.txFromJSON<Option<ScaledSnapshot>>,
        set_veto_config: this.txFromJSON<Result<void>>,
        create_committee: this.txFromJSON<Result<u64>>,
        execute_rotation: this.txFromJSON<Result<u32>>,
        finalize_signers: this.txFromJSON<Result<AttestedOutcome>>,
        guardian_options: this.txFromJSON<Array<GuardianReason>>,
        pending_guardian: this.txFromJSON<Option<PendingGuardian>>,
        propose_guardian: this.txFromJSON<Result<void>>,
        propose_rotation: this.txFromJSON<Result<u64>>,
        register_spec_v2: this.txFromJSON<Result<void>>,
        set_bounty_token: this.txFromJSON<Result<void>>,
        signature_weight: this.txFromJSON<u32>,
        disable_attest_v1: this.txFromJSON<Result<void>>,
        escalation_attest: this.txFromJSON<Result<void>>,
        resolve_price_for: this.txFromJSON<Result<Outcome>>,
        settle_dispute_v2: this.txFromJSON<Result<void>>,
        submit_signatures: this.txFromJSON<Result<void>>,
        veto_guardian_act: this.txFromJSON<Result<void>>,
        accept_guardian_v2: this.txFromJSON<Result<void>>,
        attest_v1_disabled: this.txFromJSON<boolean>,
        cancel_proposal_v2: this.txFromJSON<Result<void>>,
        claim_dispute_bond: this.txFromJSON<Result<void>>,
        register_twap_spec: this.txFromJSON<Result<void>>,
        pin_committee_epoch: this.txFromJSON<Result<readonly [u64, u32]>>,
        register_price_spec: this.txFromJSON<Result<void>>,
        resolution_deadline: this.txFromJSON<Result<u64>>,
        set_evidence_config: this.txFromJSON<Result<void>>,
        attest_with_evidence: this.txFromJSON<Result<void>>,
        committee_members_at: this.txFromJSON<Result<readonly [Array<string>, u32]>>,
        execute_guardian_act: this.txFromJSON<Result<boolean>>,
        finalize_signers_for: this.txFromJSON<Result<AttestedOutcome>>,
        guardian_void_market: this.txFromJSON<Result<void>>,
        pending_guardian_act: this.txFromJSON<Option<PendingGuardianAct>>,
        register_hybrid_spec: this.txFromJSON<Result<void>>,
        register_signer_spec: this.txFromJSON<Result<void>>,
        submit_signatures_v2: this.txFromJSON<Result<void>>,
        cancel_admin_transfer: this.txFromJSON<Result<void>>,
        snapshot_twap_samples: this.txFromJSON<Result<u32>>,
        market_committee_epoch: this.txFromJSON<Option<readonly [u64, u32]>>,
        accept_market_core_role: this.txFromJSON<null>,
        guardian_void_market_v2: this.txFromJSON<Result<void>>,
        register_committee_spec: this.txFromJSON<Result<void>>,
        register_hybrid_v2_spec: this.txFromJSON<Result<void>>,
        cancel_guardian_transfer: this.txFromJSON<Result<void>>,
        register_disputable_spec: this.txFromJSON<Result<void>>,
        consent_resolver_migration: this.txFromJSON<Result<void>>,
        register_scaled_price_spec: this.txFromJSON<Result<void>>,
        register_weighted_key_spec: this.txFromJSON<Result<void>>
  }
}