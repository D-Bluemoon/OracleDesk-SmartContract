#![no_std]

use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, token,
    vec,
    xdr::ToXdr,
    Address, Bytes, BytesN, Env, IntoVal, Map, String, Symbol, Val, Vec,
};

// See the comment on the equivalent `mod market_core` in
// contracts/resolver/src/lib.rs: a Cargo path dependency on market-core
// breaks the wasm build (duplicate `__constructor` export), so its client is
// generated from the compiled wasm instead. `docs/adr/0002-cross-contract-calls.md`.
#[allow(clippy::too_many_arguments)]
mod market_core {
    soroban_sdk::contractimport!(file = "market_core.wasm");
}
use market_core::{
    BatchResult, Category, Client as MarketCoreClient, Error as MarketCoreError, MarketStatus,
    Outcome,
};

// The resolver's wasm supplies the `register_spec_v2` client and the
// `ResolutionSpecV2`/`ResolutionSpec` types used by the atomic
// `agent_create_market_and_reveal` flow (#64). Same duplicate-`__constructor`
// rationale as above; the resolver wasm is vendored at the workspace root and
// refreshed by `make build`.
#[allow(clippy::too_many_arguments)]
mod resolver {
    soroban_sdk::contractimport!(file = "resolver.wasm");
}
use resolver::{Client as ResolverClient, ResolutionSpec, ResolutionSpecV2};

/// Domain tag prepended to a V2 spec before hashing. Mirrors the resolver's
/// `SPEC_DOMAIN` so the treasury can compute the commitment it will both
/// create the market with and reveal.
const SPEC_DOMAIN: &[u8] = b"oracledesk:resolution-spec";
const SPEC_V2_VERSION: u32 = 2;

pub mod correlation;
pub mod mode;
pub use mode::{Mode, ModeState, Op};

const DAY_SECONDS: u64 = 86_400;
const BUMP_THRESHOLD: u32 = 30 * 17_280;
const BUMP_TO: u32 = 60 * 17_280;
/// Width of one bucket of the sliding daily window.
const BUCKET_SECONDS: u64 = 3_600;
/// Buckets checked against `max_daily`: the trade's own hour plus the 24
/// before it. Any real 24h interval `(t - 24h, t]` touches at most hours
/// `h - 24 ..= h` (`h = t / 3600`), so summing 25 buckets never under-counts;
/// with 24 the partially-covered hour `h - 24` could add up to one more
/// bucket's worth on top of `max_daily`. The effective window is therefore
/// 24-25h: slightly conservative, never permissive.
const BUCKETS: u32 = 25;
/// Basis points in 1 (prices from market-core are in bps).
const BPS: i128 = 10_000;

/// Maps a typed market-core error (from a generated `try_*` call or a
/// `try_invoke_contract` code) into the treasury's own disjoint range.
///
/// Exhaustive on purpose: adding a variant to market-core's `Error` fails
/// here until it is classified, instead of silently collapsing into
/// [`Error::MarketCoreCallFailed`]. Variants no treasury call site can reach
/// are listed explicitly with the reason; see ADR 0006 for the full table.
fn map_market_core_error(error: market_core::Error) -> Error {
    use market_core::Error as Core;
    match error {
        Core::MarketNotFound => Error::MarketCoreMarketNotFound,
        Core::NotFinal => Error::MarketCoreNotFinal,
        Core::MarketNotOpen => Error::MarketCoreMarketNotOpen,
        Core::MarketClosed => Error::MarketCoreMarketClosed,
        Core::InsufficientLiquidity => Error::MarketCoreInsufficientLiquidity,
        Core::InsufficientShares => Error::MarketCoreInsufficientShares,
        Core::AlreadyClaimed => Error::MarketCoreAlreadyClaimed,
        Core::NothingToRedeem => Error::MarketCoreNothingToRedeem,
        Core::InvalidAmount => Error::MarketCoreInvalidAmount,
        Core::Overflow => Error::MarketCoreOverflow,
        Core::SlippageExceeded => Error::MarketCoreSlippageExceeded,
        Core::Paused => Error::MarketCorePaused,
        Core::DeadlineExpired => Error::MarketCoreDeadlineExpired,
        Core::LimitPriceExceeded => Error::MarketCoreLimitPriceExceeded,
        Core::PriceImpactTooHigh | Core::PriceBandExceeded => Error::MarketCoreBreakerTripped,
        Core::CollateralShortfall => Error::MarketCoreCollateralShortfall,
        Core::InvalidCloseTime
        | Core::InvalidProbability
        | Core::InvalidFee
        | Core::MarketTooLarge => Error::MarketCoreInvalidMarketParams,
        Core::RedemptionClosed => Error::MarketCoreRedemptionClosed,
        // Raised only by market-core entrypoints the treasury never calls
        // (`resolve`, `finalize_market`, `observe`, `transfer_position`,
        // `transfer_lp`, the wiring and admin handshakes): if one of these
        // ever arrives the invocation itself is wrong, not a condition the
        // treasury can classify.
        Core::NotInitialized
        | Core::NotClosedYet
        | Core::NoPendingWiring
        | Core::InvalidWiring
        | Core::NoPendingAdmin
        | Core::PendingAdminExpired
        | Core::ObservationTooOld
        | Core::RedemptionWindowOpen
        | Core::NotSupported
        | Core::BatchTooLarge
        | Core::InvalidCollateralParams
        | Core::ResolverMismatch
        | Core::NoPendingMarketResolver
        | Core::MarketResolverNotReady
        | Core::MarketResolverExpired
        | Core::OldResolverConsentRequired
        | Core::CollateralNotAllowed
        | Core::MarketClosedOut => Error::MarketCoreCallFailed,
    }
}

/// Same mapping as [`map_market_core_error`], but for the numeric
/// `soroban_sdk::Error` returned by `try_invoke_contract`. Decodes through
/// the generated `TryFrom` on the imported enum so there is a single table;
/// host errors (auth, budget) and codes market-core does not define stay on
/// [`Error::MarketCoreCallFailed`].
fn map_market_core_code(error: soroban_sdk::Error) -> Error {
    match market_core::Error::try_from(error) {
        Ok(core) => map_market_core_error(core),
        Err(_) => Error::MarketCoreCallFailed,
    }
}

/// Runs a generated `try_*` market-core call, mapping both the callee error
/// and a host/invocation failure into treasury variants. Every cross-contract
/// market-core call must go through this (or [`Treasury::core_trade`] for the
/// name-dispatched trade calls); the panicking generated methods are never
/// used.
///
/// soroban-sdk 27's generated `try_*` methods return
/// `Result<Result<T, ConversionError>, Result<market_core::Error, InvokeError>>`:
/// the callee's contract error is `Err(Ok(_))`, a host/invoke failure is
/// `Err(Err(_))` and a return value that fails to decode is `Ok(Err(_))`.
/// Entrypoints that do not return `Result` (plain getters) surface the
/// callee error as a numeric `soroban_sdk::Error`, mapped through the same
/// table by `map_market_core_code`.
fn core_call<T, C, E: CoreCallError>(
    result: Result<Result<T, C>, Result<E, soroban_sdk::InvokeError>>,
) -> Result<T, Error> {
    match result {
        Ok(Ok(value)) => Ok(value),
        Err(Ok(error)) => Err(error.into_treasury_error()),
        Ok(Err(_)) | Err(Err(_)) => Err(Error::MarketCoreCallFailed),
    }
}

/// The two callee-error shapes a generated market-core `try_*` call can
/// return, both normalised into the treasury's `MarketCore*` range.
trait CoreCallError {
    fn into_treasury_error(self) -> Error;
}

impl CoreCallError for market_core::Error {
    fn into_treasury_error(self) -> Error {
        map_market_core_error(self)
    }
}

impl CoreCallError for soroban_sdk::Error {
    fn into_treasury_error(self) -> Error {
        map_market_core_code(self)
    }
}

/// Agent role bits (`AgentPolicy.roles`). A bitmask rather than a
/// `Vec<Role>`: cheaper to store and check, and `#[contracttype]` enums
/// cannot be used as flags.
pub const ROLE_CREATE: u32 = 1 << 0;
pub const ROLE_TRADE: u32 = 1 << 1;
pub const ROLE_SETTLE: u32 = 1 << 2;
pub const ROLE_ALL: u32 = ROLE_CREATE | ROLE_TRADE | ROLE_SETTLE;
pub const HALT_OPERATOR: u32 = 1;
pub const HALT_RISK: u32 = 2;
pub const HALT_ERRORS: u32 = 3;
pub const HALT_DRAWDOWN: u32 = 4;

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RuleKind {
    Price,
    Signers,
    WeightedKeys,
    SignersDisputable,
    Committee,
    Hybrid,
    ScaledPrice,
    Twap,
}
/// Bounds registry enumeration and admin mistakes.
pub const MAX_AGENTS: u32 = 16;
/// Floor for `config_delay` (one day).
// Floor for `config_delay` (one day).
#[cfg(not(feature = "local-short-windows"))]
pub const MIN_CONFIG_DELAY: u64 = 86_400;
#[cfg(feature = "local-short-windows")]
pub const MIN_CONFIG_DELAY: u64 = 30;

#[cfg(feature = "local-short-windows")]
soroban_sdk::contractmeta!(key = "oracledesk_build", val = "local-short-windows");

/// How long a pending admin proposal stays acceptable.
pub const ADMIN_PROPOSAL_TTL_SECS: u64 = 7 * 86_400;
/// Bounds `nav()` to this many markets x two cross-contract reads. Each read
/// instantiates market-core (~2.5 MB of memory per market): 32 markets
/// measured ~81 MB for `nav()` alone and 16 ~40.4 MB for a `deposit`,
/// NAV now reads a maintained holdings aggregate, so position-only markets do
/// not add cross-contract reads to `deposit` or `request_withdraw`.
pub const MAX_OPEN_MARKETS: u32 = 128;
pub const MAX_REFRESH_BATCH: u32 = 10;
/// Closed markets one `sweep_closed_markets` call settles (#351). With a full
/// index, 10 exceed the transaction's memory and footprint limits.
pub const MAX_SWEEP_BATCH: u32 = 5;
pub const MAX_MIGRATE_BATCH: u32 = 16;
/// Most instance `Epoch(n)` records one `migrate_epochs` call moves.
pub const MAX_EPOCH_MIGRATE_BATCH: u32 = 64;
pub const DEFAULT_MAX_MARK_AGE_LEDGERS: u32 = 17_280;
/// Smallest `deposit` (10 USDC): keeps share prices away from dust rounding.
pub const MIN_DEPOSIT: i128 = 10 * 10_000_000;
pub const EPOCH_SECS: u64 = 3_600;
/// Tickets (ids from the queue head) that share a pro-rata payout (#277).
/// No ticket past the window is paid while one inside it is still owed.
pub const QUEUE_WINDOW: u64 = 8;
/// Ticket ids (live or holes) one `drain_queue` call may read. Bounds the
/// footprint of every entrypoint that drains; see
/// contracts/budget-tests (treasury scenarios) for the measured costs.
pub const MAX_QUEUE_STEPS: u32 = 8;
/// A ticket must wait this long before `cancel_withdraw`, so a request
/// cannot be used as a free option on NAV within one ledger or block of
/// news.
pub const MIN_CANCEL_DELAY: u64 = 86_400;
/// Max rows per `queue_page`.
pub const MAX_QUEUE_PAGE: u32 = 25;
/// Max ticket ids `queue_position` / `estimated_unlock` walk.
pub const MAX_POSITION_SCAN: u64 = 200;
/// Virtual offset against first-depositor share inflation (the ERC-4626
/// mitigation, see docs/adr/0005-treasury-vault.md). The first mint also
/// burns `VIRTUAL_SHARES` dead shares.
const VIRTUAL_SHARES: i128 = 1_000;
const VIRTUAL_ASSETS: i128 = 1;

/// Legacy single-agent configuration. Still the shape returned by the
/// deprecated `get_config` view; live state is [`GlobalConfig`] plus the
/// agent registry.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RiskConfig {
    pub agent: Address,
    pub collateral: Address,
    pub market_core: Address,
    pub max_trade: i128,
    pub max_market: i128,
    pub max_daily: i128,
}

/// Treasury-wide caps, enforced on top of every agent's own policy.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GlobalConfig {
    pub collateral: Address,
    pub market_core: Address,
    pub max_trade: i128,
    pub max_market: i128,
    pub max_daily: i128,
    /// Cap on capital deployed in open positions across all markets at once
    /// (see `net_exposure`).
    pub max_net_exposure: i128,
}

/// One registered agent. `max_trade` / `max_daily` sit under the global
/// caps; both are checked on every spend.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct AgentPolicy {
    pub roles: u32,
    pub max_trade: i128,
    pub max_daily: i128,
    pub active: bool,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingConfig {
    pub config: GlobalConfig,
    pub proposed_at: u64,
    pub executable_at: u64,
}

/// How long a delayed admin op stays executable after `executable_at`
/// before it lapses (#500).
pub const OP_EXPIRY_SECS: u64 = 7 * DAY_SECONDS;

/// Capital-moving and breaker-weakening admin powers. Each goes through
/// `propose_op` -> `config_delay()` -> `execute_op` (#500) and is
/// re-validated against current state when it executes.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum AdminOp {
    /// Point the vault at a lending pool with an allocation ceiling.
    SetYieldVenue(Address, i128),
    /// Supply idle collateral to the venue that was live at proposal time.
    AllocateToYield(i128),
    /// `(max_drawdown, window_days)`.
    SetDrawdownConfig(i128, u32),
    /// Zero the realized-PnL window. Refused while the breaker is tripped.
    ResetPnlWindow,
    /// Raise (or, with 0, remove) the network-wide data-budget ceiling.
    RaiseDataGlobalCap(i128),
}

impl AdminOp {
    /// The `DataKey::PendingOp` slot: one pending op per kind.
    pub fn kind(&self) -> u32 {
        match self {
            AdminOp::SetYieldVenue(..) => 0,
            AdminOp::AllocateToYield(_) => 1,
            AdminOp::SetDrawdownConfig(..) => 2,
            AdminOp::ResetPnlWindow => 3,
            AdminOp::RaiseDataGlobalCap(_) => 4,
        }
    }
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingAdminOp {
    pub op: AdminOp,
    pub proposed_at: u64,
    pub executable_at: u64,
    pub expires_at: u64,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PendingAgent {
    pub policy: AgentPolicy,
    pub proposed_at: u64,
    pub executable_at: u64,
}

/// Price limits on every agent trade, in bps of the outcome's spot price.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PricePolicy {
    /// Never buy an outcome priced above this.
    pub max_buy_price_bps: u32,
    /// Never sell an outcome priced below this.
    pub min_sell_price_bps: u32,
    /// Largest `|p_after - p_before|` a single trade may cause.
    pub max_impact_bps: u32,
    /// Tolerance applied to the same-transaction quote to derive the
    /// effective `min_shares_out` / `max_shares_in`.
    pub max_slippage_bps: u32,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PendingPricePolicy {
    pub policy: PricePolicy,
    pub proposed_at: u64,
    pub executable_at: u64,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct MarketExposure {
    pub amount: i128,
    pub open: bool,
}

/// Summary of the sliding daily window, returned by `daily_usage`.
/// `day_start` is the start of the oldest hour still counted and `amount`
/// the usage summed over the whole window (see [`UsageWindow`]).
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct DailyUsage {
    pub day_start: u64,
    pub amount: i128,
}

/// Hourly ring buffer behind `max_daily`. Kept in instance storage: ~400
/// bytes that every call loads anyway, so it costs no extra ledger-entry
/// read (a persistent entry would add one per trade). Per-agent windows
/// have the same shape but live in persistent storage.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UsageWindow {
    /// Hour index (`timestamp / BUCKET_SECONDS`) of the newest bucket.
    pub head_hour: u64,
    /// Always `BUCKETS` long. `amounts[i]` is the usage of hour
    /// `head_hour - ((head_idx - i) mod BUCKETS)`.
    pub amounts: Vec<i128>,
    pub head_idx: u32,
}

/// Collateral the treasury has sent into (`collateral_in`) and received back
/// from (`collateral_out`) one market. Accounting starts when this code was
/// deployed: a missing entry reads as zero.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct NetPosition {
    pub collateral_in: i128,
    pub collateral_out: i128,
}

impl NetPosition {
    /// Capital still deployed: `max(0, in - out)`. Profit floors at zero so it
    /// never offsets exposure in another market.
    fn cost_basis(&self) -> i128 {
        self.collateral_in
            .saturating_sub(self.collateral_out)
            .max(0)
    }
}

/// `market_valuation` result. Only `cost_basis` is enforced (by
/// `max_net_exposure`); the others are informational.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Valuation {
    pub cost_basis: i128,
    /// What the treasury gets back whatever the outcome, from state a price
    /// move cannot raise: complete sets `min(yes, no)` plus, as the unclaimed
    /// LP, `min(reserve_yes, reserve_no)`. After finality, the settlement
    /// value.
    pub floor_value: i128,
    /// Holdings at the pool's spot price. Manipulable by any trader, so it is
    /// never used for enforcement.
    pub spot_value: i128,
    /// `max(0, cost_basis - floor_value)`.
    pub at_risk: i128,
}

/// An entry of the open-market index `nav()` walks.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OpenMarket {
    pub core: Address,
    pub market_id: u64,
}

/// Per-core bookkeeping (issue #320), stored under `DataKey::CoreState`.
/// Maintained on every index, exposure and net write once
/// `init_core_accounting` has run (or from deployment for new treasuries).
#[contracttype]
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct CoreAccounting {
    /// `OpenMarketAt` entries that belong to this core.
    pub open_index: u32,
    /// Markets of this core whose `MarketExposure.open` is true.
    pub open_exposures: u32,
    /// This core's share of `NetTotal`.
    pub net: i128,
    /// Set once by `retire_core`; never cleared.
    pub retired: bool,
}

/// Most market-cores `KnownCores` tracks at once (issue #320). Retired cores
/// leave the list, so this bounds live cores, not lifetime switches.
pub const MAX_KNOWN_CORES: u32 = 4;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MarkRecord {
    pub core: Address,
    pub market_id: u64,
    pub pos_yes: i128,
    pub pos_no: i128,
    pub lp: bool,
    pub lp_floor: i128,
    pub status_final: bool,
    pub contribution: i128,
    pub refreshed_ledger: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct NavDetail {
    pub holdings: i128,
    pub stale_lp_markets: u32,
    pub oldest_refresh: u32,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PendingMarkAge {
    pub ledgers: u32,
    pub executable_at: u64,
}

/// Collateral still owed to `owner` for shares already burned.
///
/// Layout frozen: tickets queued before the drain/cancel upgrade (#277) must
/// still decode. Everything new lives in [`TicketMeta`].
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WithdrawTicket {
    pub owner: Address,
    pub remaining: i128,
    pub created_at: u64,
}

/// Written by `request_withdraw` next to each new ticket
/// (`DataKey::TicketMeta(id)`) so `cancel_withdraw` can cap the re-minted
/// shares at the burn rate of the original request. Tickets created before
/// #277 have none and are not cancellable (`TicketNotCancellable`).
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct TicketMeta {
    /// Shares burned by the request that created the ticket.
    pub shares_burned: i128,
    /// Assets those shares were worth at the request's NAV (paid now plus
    /// queued), so `shares_burned / assets_at_request` is the burn rate.
    pub assets_at_request: i128,
}

/// One row of `queue_page`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct QueueEntry {
    pub ticket_id: u64,
    pub ticket: WithdrawTicket,
}

/// Where a ticket stands in the withdrawal queue (`queue_position`).
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct QueuePosition {
    /// Live tickets ahead of this one (holes are not counted).
    pub index: u32,
    /// Sum of `remaining` over those tickets.
    pub owed_ahead: i128,
    /// Inside the pro-rata head window (`QUEUE_WINDOW` ids from the head).
    pub in_window: bool,
    /// The walk stopped after `MAX_POSITION_SCAN` ids, so `index` and
    /// `owed_ahead` are lower bounds.
    pub truncated: bool,
}

// Issue #45
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct SettlementReport {
    pub redeemed: i128,
    pub lp_claimed: i128,
    pub already_settled: bool,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq, Default)]
pub struct Realized {
    pub position_proceeds: i128,
    pub lp_proceeds: i128,
    pub settled: bool,
}

// Issue #46
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq, Default)]
pub struct MarketPnl {
    pub cost: i128,
    pub proceeds: i128,
    pub realized: bool,
}

pub const MIGRATION_VERSION: u32 = 1;
pub const MIGRATION_EXIT_WINDOW: u64 = 7 * DAY_SECONDS;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum MigrationPhase {
    None,
    Announced,
    Migrating,
    Migrated,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MigrationState {
    pub phase: MigrationPhase,
    pub successor: Address,
    pub announced_at: u64,
    pub migrate_after: u64,
    pub successor_shares: i128,
    pub markets_left: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MigrationPacket {
    pub version: u32,
    pub core: Address,
    pub market_id: u64,
    pub yes: i128,
    pub no: i128,
    pub lp: bool,
    pub floor_value: i128,
    pub net: NetPosition,
    pub pnl: MarketPnl,
    pub exposure_amount: i128,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct DrawdownConfig {
    pub max_drawdown: i128,
    pub window_days: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PnlDays {
    pub head_day: u64,
    pub amounts: Vec<i128>,
    pub head_idx: u32,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct DrawdownStatus {
    pub tripped: bool,
    pub window_pnl: i128,
    pub max_drawdown: i128,
}

// Issue #47
pub const CREATION_BUCKETS: u32 = 24;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CreationPolicy {
    pub max_seed: i128,
    pub max_markets_per_window: u32,
    pub creation_window_secs: u64,
    pub min_close_horizon: u64,
    pub max_close_horizon: u64,
    pub allowed_categories: u32,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct CreationBucket {
    pub bucket_start: u64,
    pub count: u32,
}

// Issue #48
pub const BLEND_REQUEST_SUPPLY: u32 = 0;
pub const BLEND_REQUEST_WITHDRAW: u32 = 1;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BlendRequest {
    pub request_type: u32,
    pub address: Address,
    pub amount: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BlendPositions {
    pub supply_shares: i128,
    pub liabilities: i128,
}

#[soroban_sdk::contractclient(name = "BlendPoolClient")]
pub trait BlendPool {
    fn submit(env: Env, from: Address, spender: Address, to: Address, requests: Vec<BlendRequest>);
    fn get_positions(env: Env, address: Address) -> BlendPositions;
    /// #366: underlying currently withdrawable from the pool for `asset`
    /// (free liquidity). Read with `try_`: an unreadable reserve means the
    /// caller must fall back to asking for the full amount, never trap.
    fn available(env: Env, asset: Address) -> i128;
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct YieldVenue {
    pub pool: Address,
    pub max_allocation: i128,
    pub enabled: bool,
}

/// #366: how much idle collateral the treasury keeps versus what it parks in
/// Blend, plus the impairment trigger for failed or short recalls. Bands are
/// shares of NAV in bps and must satisfy `low < target < high <= BPS`; a
/// hysteresis band (recall below `low`, supply above `high`) keeps the keeper
/// from oscillating, and the one-ledger cool-down in `rebalance_yield` keeps a
/// single ledger from seeing both directions.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LiquidityPolicy {
    /// Idle target, bps of NAV (e.g. 1500 = 15%).
    pub target_idle_bps: u32,
    /// Recall idle up to at least this share of NAV.
    pub low_bps: u32,
    /// Supply idle above this share of NAV back into Blend.
    pub high_bps: u32,
    /// Absolute idle floor; defaults to `max_daily` so the daily cap is
    /// always spendable without touching Blend.
    pub min_idle: i128,
    /// Consecutive failed or short recalls (within `failure_window_secs`)
    /// that mark the venue impaired.
    pub max_failures: u32,
    pub failure_window_secs: u64,
}

/// #366: rolling recall-failure accounting behind venue impairment.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct VenueHealth {
    pub failures: u32,
    pub window_start: u64,
    pub impaired: bool,
}

/// Result of one `rebalance_yield` run (#366).
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct RebalanceReport {
    pub recalled: i128,
    pub paid: i128,
    pub supplied: i128,
    pub idle_after: i128,
}


#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct CapitalBreakdown {
    pub liquid: i128,
    pub yield_principal: i128,
    pub yield_value: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Epoch {
    pub id: u64,
    pub starts_at: u64,
    pub nav: i128,
    pub supply: i128,
    pub closed: bool,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingDeposit {
    pub owner: Address,
    pub amount: i128,
    pub epoch: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingRedeem {
    pub owner: Address,
    pub shares: i128,
    pub epoch: u64,
}

#[contracttype]
pub enum DataKey {
    Admin,
    PendingAdmin,
    /// Legacy `RiskConfig`; migrated into `Global` plus one full-role agent
    /// by `load_global`.
    Config,
    Market(u64),
    /// Legacy fixed-window `DailyUsage`; migrated into `UsageWindow` and
    /// removed on the first trade after an upgrade.
    Daily,
    Paused,
    UsageWindow,
    /// Legacy `max_net_exposure`, now a `GlobalConfig` field.
    NetCap,
    Net(u64),
    /// Running `sum(max(0, in - out))` over all markets.
    NetTotal,
    Global,
    Agent(Address),
    AgentWindow(Address),
    AgentCount,
    AgentAt(u32),
    AgentSlot(Address),
    PendingAgent(Address),
    ConfigDelay,
    PendingConfig,
    /// The market-core the treasury was deployed against: its exposure keys
    /// stay `Market(id)` / `Net(id)`, any later core's are namespaced.
    OriginalCore,
    /// A market-core this treasury was switched away from.
    LegacyCore(Address),
    MarketV2(Address, u64),
    NetV2(Address, u64),
    PricePolicy,
    PendingPrice,
    Shares(Address),
    TotalShares,
    OpenMarketCount,
    OpenMarketAt(u32),
    OpenMarketSlot(Address, u64),
    QueueHead,
    QueueTail,
    Ticket(u64),
    /// Sum of `remaining` over all queued tickets.
    QueueReserved,
    Realized(u64),
    Pnl(u64),
    DrawdownCfg,
    PnlDays,
    DrawdownTripped,
    DrawdownAcknowledged,
    AdminPaused,
    CreationPolicy,
    CreationBuckets,
    YieldVenue,
    YieldPrincipal,
    // ── #366 Blend liquidity policy and venue health ─────────────────────
    LiquidityPolicy,
    PendingLiquidityPolicy,
    VenueHealth,
    /// Ledger sequence of the last `rebalance_yield` (cool-down).
    LastRebalance,
    CurrentEpoch,
    Epoch(u64),
    EpochDeposits(u64),
    EpochRedeems(u64),
    PendingDeposit(Address),
    PendingRedeem(Address),
    PendingDepositTotal,
    LastMintEpoch(Address),
    /// While set, spot `deposit`/`request_withdraw` are retired and only the
    /// epoch-priced paths remain (#489, ADR 0005). Set once by
    /// `enable_epoch_pricing`; there is no off switch (it only tightens).
    EpochPricing,
    /// The operating mode's independent reasons ([`ModeState`], issue #272).
    ModeState,
    /// The pre-trade resolvability policy ([`ResolvabilityPolicy`], #273).
    ResolvabilityPolicy,
    PendingResolvability,
    // Operating mode (#150); `Paused` remains as a compatibility mirror.
    Mode,
    Unwinder,
    ExitFloor(u64),
    DefaultExitFloor,
    Unwound(u64),
    // Delayed admin operations (#250, #500), keyed by `AdminOp::kind`.
    PendingOp(u32),
    /// Monotonic id handed out by `propose_op` (#500).
    OpNonce,
    /// The yield pool a pending `AllocateToYield` was proposed against (#500).
    PendingOpVenue,
    // Correlation caps and exposure (#259).
    CorrelationCaps,
    PendingCorrelation,
    CatExposure(Address, u32),
    BucketExposure(Address, u64),
    MarketMeta(Address, u64),
    CorrelationExposureOpen,
    // Per-token caps and usage (#151).
    TokenCaps(Address),
    TokenWindow(Address),
    AgentTokenWindow(Address, Address),
    Mark(Address, u64),
    NavHoldings,
    MarksMigrated,
    MaxMarkAgeLedgers,
    StaleLpCount,
    OldestLpRefresh,
    PendingMarkAge,
    Registry,
    TracePolicy,
    PendingTracePolicy,
    Migration,
    /// Floor value of every packet sent in `migrate_markets` plus the idle
    /// collateral sent in `migrate_idle`: the ceiling on what a successor may
    /// contribute to this vault's NAV (#496).
    MigrationCarriedBasis,
    Predecessor,
    InboundMigrated(Address, u64),
    /// #318: on-chain cap on agents' paid-signal (data-feed) budget.
    DataBudget(Address),
    PendingDataBudget(Address),
    /// #318: global ceiling for all data budgets combined.
    DataGlobalCap,
    /// #318: sliding 25-bucket daily window for data spend, per agent.
    DataBudgetWindow(Address),
    /// #478: aggregate sliding window over every agent's data spend, in
    /// instance storage like `UsageWindow`.
    DataGlobalWindow,
    /// Per-ticket cancellation metadata (#277), persistent.
    TicketMeta(u64),
    // ── #320 core switches and retirement ──────────────────────────────────
    /// Realized-settlement state of a non-original core's market. The
    /// original core keeps `Realized(id)`.
    RealizedV2(Address, u64),
    /// Cost/proceeds of a non-original core's market. The original core
    /// keeps `Pnl(id)`.
    PnlV2(Address, u64),
    /// Persistent `CoreAccounting` for one market-core.
    CoreState(Address),
    /// Instance list of live (not retired) cores, at most `MAX_KNOWN_CORES`.
    KnownCores,
    /// Instance flag: per-core counters are maintained (set at deployment or
    /// by `init_core_accounting`).
    AccountingInitialized,
    /// Part of `NetTotal` the backfill could not attribute to an indexed
    /// market. Stays counted in the caps.
    UnattributedNet,
    // ── #351 finalized markets ─────────────────────────────────────────────
    /// Instance total of sweep proceeds that were not this treasury's own
    /// share (`i128`).
    ProtocolWindfall,
    /// Instance timestamp before which no indexed market can have been
    /// finalized, so cached marks need no closure check. Only
    /// `sweep_closed_markets` raises it.
    NextClosable,
    // ── #492 epoch records in persistent storage ─────────────────────────
    /// Instance: next epoch id that may still live in instance storage.
    EpochMigrationCursor,
    /// Instance flag: every `Epoch(n)` record has been moved to persistent
    /// storage, so the instance fallback in `load_epoch` is off.
    EpochsMigrated,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TracePolicy {
    Off,
    Optional,
    Required,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct TracePolicyConfig {
    pub policy: TracePolicy,
    pub max_trace_age_ledgers: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingTracePolicy {
    pub config: TracePolicyConfig,
    pub registry: Option<Address>,
    pub proposed_at: u64,
    pub executable_at: u64,
}

/// Per-agent paid-signal budget enforced on-chain (issue #318).
/// `max_daily` is in collateral units (7-decimal USDC SAC stroops).
/// The agent's spend is tracked via the same 25-bucket sliding window
/// as trade volume; only `fund_data_spend` deducts against this cap.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DataBudget {
    pub max_daily: i128,
    pub account: Address,
    pub active: bool,
}

/// Two-step proposal for updating a `DataBudget` (mirrors `AgentPolicy`'s
/// pending mechanism so changes cannot be front-run).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingDataBudget {
    pub budget: DataBudget,
    pub proposed_at: u64,
    pub executable_at: u64,
}

/// Sentinel `market_id` on `DrawdownPause.triggered_by_market` when the
/// drawdown trip was caused by a data spend rather than a market
/// (`fund_data_spend`, #478). Real market ids never reach `u64::MAX`.
pub const DATA_SPEND_MARKET: u64 = u64::MAX;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum TraceAction {
    CreateMarket,
    ProposeMarket,
    Buy,
    Sell,
    Skip,
    Redeem,
    ClaimRemainder,
    Resolve,
    Other(Symbol),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum AgentStatus {
    Active,
    Retired(u64),
    Revoked(u64, Symbol),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentRecord {
    pub status: AgentStatus,
    pub registered_at: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Trace {
    pub market_id: u64,
    pub agent: Address,
    pub action: TraceAction,
    pub trace_hash: BytesN<32>,
    pub ipfs_cid: String,
    pub published_at: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TraceConsumeInfo {
    pub decision: Option<BytesN<32>>,
    pub ledger: u32,
}

pub const NO_MARKET: u64 = u64::MAX;
pub const DECISION_DOMAIN: &[u8] = b"oracledesk.decision.v1";

// Reasoning-registry error codes the trace consumer distinguishes (ADR 0006
// registry range 3001..=3999). The treasury cannot link the registry crate
// (ADR 0002), so these are copies; `contracts/integration-tests` asserts each
// equals the registry's `Error` discriminant.
pub const REG_UNAUTHORIZED: u32 = 3002;
pub const REG_TRACE_NOT_FOUND: u32 = 3005;
pub const REG_ALREADY_CONSUMED: u32 = 3010;
pub const REG_AGENT_NOT_ACTIVE: u32 = 3028;
pub const REG_TRACE_FLAGGED: u32 = 3032;
pub const REG_TOO_OLD: u32 = 3033;
pub const REG_DECISION_MISSING: u32 = 3034;
pub const REG_AGENT_MISMATCH: u32 = 3035;
pub const REG_TRACE_MISMATCH: u32 = 3036;
pub const REG_TRACE_AGENT_REVOKED: u32 = 3061;
pub const REG_TRACE_KEY_COMPROMISED: u32 = 3062;
pub const REG_REVEAL_PENALTY: u32 = 3063;
pub const REG_REVEALED_LATE: u32 = 3064;

/// ADR 0006 reserves `2001..=2999` for this contract; every [`Error`]
/// discriminant lives in that range and is unique (see
/// `treasury_error_codes_are_unique_and_in_range`).
pub const TREASURY_ERROR_BASE: u32 = 2000;

/// Note that market-core errors reach callers of treasury entrypoints with
/// market-core's own codes, which are numerically disjoint from this
/// contract's `2001..=2999` range. The one market-core error a trade's own
/// bounds can cause, `SlippageExceeded`, is remapped to
/// [`Error::SlippageExceeded`].
/// A proposed admin handover (#62). Absent when no transfer is pending.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingAdmin {
    pub address: Address,
    pub expires_at: u64,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    NotInitialized = 2001,
    Unauthorized = 2002,
    InvalidConfig = 2003,
    InvalidAmount = 2004,
    TradeCapExceeded = 2005,
    MarketCapExceeded = 2006,
    DailyCapExceeded = 2007,
    MarketNotOpen = 2008,
    InsufficientBalance = 2009,
    Paused = 2010,
    NoSuccessor = 2011,
    NetExposureExceeded = 2012,
    AgentDailyCapExceeded = 2013,
    ProposalPending = 2014,
    TimelockActive = 2015,
    NoPendingConfig = 2016,
    LegacyCoreUnknown = 2017,
    TooManyOpenMarkets = 2018,
    CapitalReserved = 2019,
    DepositTooSmall = 2020,
    InsufficientShares = 2021,
    TicketNotFound = 2022,
    NothingToPay = 2023,
    PriceOutOfBand = 2024,
    PriceImpactExceeded = 2025,
    InvalidPricePolicy = 2026,
    SlippageExceeded = 2027,
    NotPaused = 2028,
    // Typed market-core failures (`map_market_core_error`). These occupy the
    // reserved 29..=40 range so the treasury ABI never leaks market-core
    // numeric codes. `MarketCoreError` below is the legacy collapse code.
    MarketCoreMarketNotFound = 2029,
    MarketCoreNotFinal = 2030,
    MarketCoreMarketNotOpen = 2031,
    MarketCoreMarketClosed = 2032,
    MarketCoreInsufficientLiquidity = 2033,
    MarketCoreInsufficientShares = 2034,
    MarketCoreAlreadyClaimed = 2035,
    MarketCoreNothingToRedeem = 2036,
    MarketCoreInvalidAmount = 2037,
    MarketCoreOverflow = 2038,
    MarketCoreSlippageExceeded = 2039,
    MarketCoreCallFailed = 2040,
    MarketNotFinal = 2044,
    MarketCoreError = 2045,
    DrawdownTripped = 2046,
    InvalidDrawdownConfig = 2047,
    NotAcknowledged = 2048,
    SeedCapExceeded = 2049,
    CreationRateExceeded = 2050,
    CloseTimeTooSoon = 2051,
    CloseTimeTooFar = 2052,
    CategoryNotAllowed = 2053,
    PolicyLoosening = 2054,
    YieldDisabled = 2055,
    YieldCapExceeded = 2056,
    YieldWithdrawFailed = 2057,
    VenueHasPrincipal = 2058,
    /// Category exposure would exceed its correlation cap (#49).
    CategoryCapExceeded = 2059,
    /// Close-date bucket exposure would exceed its cap (#49).
    BucketCapExceeded = 2060,
    /// `accept_admin`/`cancel_admin_transfer` called with nothing proposed.
    NoPendingAdmin = 2061,
    /// A proposed admin handover was not accepted within its `expires_at`.
    PendingAdminExpired = 2062,
    // `agent_create_market_and_reveal` was given a malformed resolution
    // envelope or a rule outside the two primary modes (#64).
    InvalidResolution = 2063,
    /// The vault epoch a deposit/redeem settles against is missing.
    TraceRequired = 2064,
    TraceDecisionMismatch = 2065,
    TraceMismatch = 2066,
    TraceAgentMismatch = 2067,
    TraceFlagged = 2068,
    TraceStale = 2069,
    TraceConsumed = 2070,
    TraceRegistryCallFailed = 2071,
    TracePolicyPending = 2072,
    TracePolicyNotPending = 2073,
    TraceTimelockActive = 2074,
    StaleMarks = 2075,
    MarkBatchTooLarge = 2076,
    // A delayed admin op was executed before `executable_at`.
    OpNotReady = 2093,
    // A delayed admin op was executed after `expires_at`.
    OpExpired = 2094,
    // `execute_op` / `cancel_op` found nothing pending for the kind.
    NoPendingOp = 2095,
    // A sell in `Unwinding` executed below the market's exit floor (#150).
    BelowExitFloor = 2096,
    // Exit floor outside `1..=10_000` bps.
    InvalidExitFloor = 2097,
    // `deposit_token` named a token market-core does not allow (#151).
    CollateralNotAllowed = 2098,
    /// The treasury is in `Mode::Emergency`: only settlement, claiming existing
    /// withdrawal tickets and `emergency_withdraw` are open (#272).
    EmergencyMode = 2099,
    /// `resume_agents`: the realized window PnL has not recovered above
    /// `-max_drawdown` (reset the window or wait for old losses to expire) (#272).
    NotRecovered = 2100,
    /// The market's resolution spec was never revealed to its resolver, or a
    /// resolver accepted `register_spec_v2` and stored nothing (#273).
    SpecNotRevealed = 2101,
    /// The market's spec kind is not in `allowed_specs` (#273).
    SpecKindNotAllowed = 2102,
    /// The market is `Disputed`: finalization is frozen (#273).
    MarketDisputed = 2103,
    /// A signer proposal is pending and the policy blocks buys then (#273).
    ProposalOpen = 2089,
    /// Past `close_time + RESOLUTION_GRACE_SECS`: the market can already be voided (#273).
    PastResolutionDeadline = 2090,
    /// Closer to `close_time` than `min_secs_to_close` (#273).
    TooCloseToClose = 2091,
    /// A call to the resolver failed (#273).
    ResolverCallFailed = 2092,
    MigrationInProgress = 2083,
    MigrationNotReady = 2084,
    IncompatibleSuccessor = 2085,
    AlreadyMigrated = 2086,
    /// The ticket predates #277 (no `TicketMeta`) and cannot be cancelled;
    /// it still drains and can be transferred.
    TicketNotCancellable = 2110,
    /// `cancel_withdraw` before `created_at + MIN_CANCEL_DELAY`.
    CancelTooEarly = 2111,
    // ── #320 core retirement ────────────────────────────────────────────
    /// The core was retired; it can never be current or legacy again.
    CoreRetired = 2112,
    /// `retire_core` before `init_core_accounting` has run.
    AccountingNotInitialized = 2113,
    /// `retire_core` while the core still has index entries or open exposure.
    CoreNotDrained = 2104,
    /// The current market-core cannot be retired.
    CoreIsCurrent = 2105,
    /// `KnownCores` is full; retire a drained legacy core first.
    TooManyCores = 2106,
    /// `sweep_retired` on a core that is not retired.
    CoreNotRetired = 2088,
    // Holding-period / epoch gates (the second declarations of colliding
    // codes 104..=106, renumbered to the next free codes in range).
    HoldingPeriod = 2114,
    EpochNotReady = 2115,
    EpochNotClosed = 2116,
    /// `redeem` / `claim_pool_remainder` on a market that `finalize_market`
    /// closed (#351); `settle_market` or `sweep_closed_markets` books it.
    MarketClosedOut = 2107,
    AgentStillActive = 2108,
    AgentUsageLive = 2109,
    // ── #490 exhaustive market-core mapping ────────────────────────────
    // Reachable market-core conditions that used to collapse into
    // `MarketCoreCallFailed` (ADR 0006 treasury range).
    /// market-core `Paused`: `create_market` / `buy_v2` / `sell_v2` while
    /// the market-core admin pause is on.
    MarketCorePaused = 2117,
    /// market-core `DeadlineExpired`: a `_v2` trade whose `deadline` passed.
    MarketCoreDeadlineExpired = 2118,
    /// market-core `LimitPriceExceeded`: a `_v2` trade worse than its limit.
    MarketCoreLimitPriceExceeded = 2119,
    /// market-core `PriceImpactTooHigh` / `PriceBandExceeded`: the trade
    /// tripped the market's breaker (both reject the whole invocation, so
    /// callers cannot tell them apart and share one variant).
    MarketCoreBreakerTripped = 2120,
    /// market-core `CollateralShortfall`: inbound collateral delivered fewer
    /// units than the trade expected.
    MarketCoreCollateralShortfall = 2121,
    /// market-core `InvalidCloseTime` / `InvalidProbability` / `InvalidFee` /
    /// `MarketTooLarge`: `create_market` parameters the core rejects.
    MarketCoreInvalidMarketParams = 2122,
    /// market-core `RedemptionClosed` on a non-settlement redeem path (the
    /// settlement paths special-case it into `MarketClosedOut` / a sweep).
    MarketCoreRedemptionClosed = 2123,
    // ── #489 epoch-priced vault (ADR 0005) ─────────────────────────────
    /// A second `request_deposit`/`request_redeem` arrived while an earlier
    /// one still awaits its settlement epoch; settle or cancel it first.
    PendingNotSettled = 2124,
    /// Spot `deposit`/`request_withdraw` are retired: the vault runs on
    /// `request_deposit`/`request_redeem` and their epoch settlement.
    EpochPricingActive = 2125,
    /// `fund_data_spend` would push aggregate data spend over
    /// `DataGlobalCap` (#478).
    DataGlobalCapExceeded = 2126,
    // ── #366 Blend liquidity policy ──────────────────────────────────────
    /// `set_liquidity_policy` given bands outside `low < target < high <= BPS`
    /// or a non-positive failure window.
    InvalidLiquidityPolicy = 2127,
    /// `rebalance_yield` within one ledger of the previous rebalance
    /// (cool-down against same-ledger supply/recall ping-pong).
    RebalanceCooldown = 2128,
    /// The yield venue is impaired: repeated short recalls stopped new
    /// allocations until a full recall or admin `clear_impairment`.
    VenueImpaired = 2129,
    // ── #504/#505 typed trace-consumption failures (registry codes mapped by
    // `map_registry_trace_error`).
    /// The trace's agent is not `Active` now: retired, or revoked after the
    /// trace was published (registry `AgentNotActive = 3028`).
    TraceAgentInactive = 2130,
    /// The trace was published at or after its agent's revocation
    /// `effective_from` (registry `TraceAgentRevoked = 3061`).
    TraceAgentRevoked = 2131,
    /// The trace's signing key was reported compromised at or before its
    /// publication (registry `TraceKeyCompromised = 3062`).
    TraceKeyCompromised = 2132,
    /// The trace's agent passed the registry's missed-reveal limit
    /// (registry `RevealPenaltyActive = 3063`).
    TraceRevealPenalty = 2133,
    /// A pending `AllocateToYield` was proposed against a different yield
    /// venue than the one now configured (#500).
    VenueChanged = 2134,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminTransferProposed {
    pub new_admin: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminTransferred {
    pub old: Address,
    pub new: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminTransferCancelled {}

/// `accept_market_core_role` completed the authenticated wiring handshake
/// with the active market-core (#357).
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WiringAccepted {
    #[topic]
    pub core: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TradeAuthorized {
    #[topic]
    pub market_id: u64,
    /// The acting agent.
    #[topic]
    pub agent: Address,
    pub amount: i128,
    pub market_total: i128,
    pub daily_total: i128,
}

/// Net exposure after any treasury money movement in `market_id`.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct NetExposureUpdated {
    #[topic]
    pub market_id: u64,
    pub net_market: i128,
    pub net_total: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PositionClosed {
    #[topic]
    pub market_id: u64,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FeesCollected {
    #[topic]
    pub market_id: u64,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MigrationAnnounced {
    pub successor: Address,
    pub migrate_after: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MigrationCancelled {}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MarketMigratedOut {
    #[topic]
    pub market_id: u64,
    pub packet: MigrationPacket,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MigrationReceived {
    #[topic]
    pub market_id: u64,
    pub predecessor: Address,
    pub shares: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MigrationCompleted {
    pub successor: Address,
    pub shares: i128,
    pub collateral: i128,
}

/// The successor reported more than this vault ever sent it; NAV used the
/// capped `basis` instead. Monitors should stop encouraging withdrawals and
/// investigate the successor (#496).
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MigrationCarriedCapped {
    pub reported: i128,
    pub basis: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentPolicySet {
    #[topic]
    pub agent: Address,
    pub roles: u32,
    pub max_trade: i128,
    pub max_daily: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentPolicyProposed {
    #[topic]
    pub agent: Address,
    pub roles: u32,
    pub max_trade: i128,
    pub max_daily: i128,
    pub executable_at: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentPolicyCancelled {
    #[topic]
    pub agent: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentRemoved {
    #[topic]
    pub agent: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentSlotReclaimed { #[topic] pub agent: Address, pub slot: u32, pub moved: Option<Address> }

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentHalted {
    #[topic]
    pub agent: Address,
    pub reason: u32,
    pub roles_after: u32,
}

/// A `DataBudget` proposal was stored and is waiting out the config delay
/// (#478). Emitted by `set_data_budget`.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DataBudgetProposed {
    #[topic]
    pub agent: Address,
    pub max_daily: i128,
    #[topic]
    pub account: Address,
    pub executable_at: u64,
}

/// Collateral actually moved from the treasury to a budget account by
/// `fund_data_spend` (#478).
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DataSpendFunded {
    #[topic]
    pub agent: Address,
    #[topic]
    pub account: Address,
    pub amount: i128,
    pub purpose_hash: BytesN<32>,
    pub agent_window_used: i128,
    pub global_window_used: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ConfigProposed {
    pub old: GlobalConfig,
    pub new: GlobalConfig,
    pub executable_at: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ConfigExecuted {
    pub old: GlobalConfig,
    pub new: GlobalConfig,
    /// `true` for a tighten-only change applied at proposal time.
    pub immediate: bool,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ConfigCancelled {
    pub config: GlobalConfig,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ConfigDelaySet {
    pub old: u64,
    pub new: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PricePolicyProposed {
    pub old: PricePolicy,
    pub new: PricePolicy,
    pub executable_at: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PricePolicySet {
    pub old: PricePolicy,
    pub new: PricePolicy,
    pub immediate: bool,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PricePolicyCancelled {
    pub policy: PricePolicy,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Deposited {
    #[topic]
    pub owner: Address,
    pub amount: i128,
    pub shares: i128,
    /// NAV before the deposit.
    pub nav: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WithdrawRequested {
    #[topic]
    pub owner: Address,
    pub shares: i128,
    pub assets: i128,
    pub paid_now: i128,
    /// 0 when everything was paid at once.
    pub ticket_id: u64,
}

/// `request_deposit`: `amount` is escrowed and will be priced by the
/// snapshot of epoch `epoch` when it closes (#489).
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DepositRequested {
    #[topic]
    pub owner: Address,
    pub amount: i128,
    pub epoch: u64,
}

/// `request_redeem`: `shares` left the owner's balance into escrow and will
/// be priced by the snapshot of epoch `epoch` when it closes (#489).
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RedeemRequested {
    #[topic]
    pub owner: Address,
    pub shares: i128,
    pub epoch: u64,
}

/// `settle_deposit`: the escrowed `amount` minted `shares` at the closing
/// snapshot `(nav, supply)` of epoch `epoch` (#489).
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DepositSettled {
    #[topic]
    pub owner: Address,
    pub amount: i128,
    pub shares: i128,
    pub nav: i128,
    pub epoch: u64,
}

/// `settle_redeem`: the escrowed `shares` paid `assets` at the closing
/// snapshot of epoch `epoch`; `paid_now` went out immediately and
/// `ticket_id` (0 when none) is the queued remainder (#489).
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RedeemSettled {
    #[topic]
    pub owner: Address,
    pub shares: i128,
    pub assets: i128,
    pub paid_now: i128,
    pub ticket_id: u64,
    pub epoch: u64,
}

/// `cancel_deposit`: the escrowed `amount` went back to `owner` before its
/// epoch was priced (#489).
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DepositCancelled {
    #[topic]
    pub owner: Address,
    pub amount: i128,
    pub epoch: u64,
}

/// `cancel_redeem`: the escrowed `shares` went back to `owner` while the
/// vault was paused (#489).
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RedeemCancelled {
    #[topic]
    pub owner: Address,
    pub shares: i128,
    pub epoch: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WithdrawPaid {
    #[topic]
    pub ticket_id: u64,
    pub amount: i128,
}

/// `cancel_withdraw`: the ticket's `assets` went back into the vault and
/// `shares` were re-minted to `owner`.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WithdrawCancelled {
    #[topic]
    pub ticket_id: u64,
    #[topic]
    pub owner: Address,
    pub assets: i128,
    pub shares: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TicketTransferred {
    #[topic]
    pub ticket_id: u64,
    pub from: Address,
    pub to: Address,
}

/// A drain hit an arithmetic overflow and stopped; the entrypoint that
/// brought the proceeds still succeeded (settlement never fails because of
/// the queue). `paid` is what was paid before the stop.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct QueueDrainSkipped {
    pub paid: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EmergencyWithdrawn {
    #[topic]
    pub owner: Address,
    pub shares: i128,
    pub amount: i128,
}

/// #320: a drained legacy core was retired and its net released.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CoreRetired {
    #[topic]
    pub core: Address,
    pub net_released: i128,
}

/// #320: a stray position on a retired core was redeemed into idle.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RetiredSweep {
    #[topic]
    pub core: Address,
    pub market_id: u64,
    pub amount: i128,
}

/// #320: `retire_core`, while paused, dropped an index entry whose core
/// could not be read.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct IndexEntryDropped {
    #[topic]
    pub core: Address,
    pub market_id: u64,
}

/// #320: `init_core_accounting` backfilled the per-core counters.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CoreAccountingInitialized {
    pub cores: u32,
    pub unattributed_net: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MarketSettled {
    #[topic]
    pub market_id: u64,
    pub redeemed: i128,
    pub lp_claimed: i128,
    pub settled_by: Address,
}

/// #351: what a `finalize_market` sweep paid this treasury. `own_share` is
/// booked into the market's PnL; `windfall` (others' forfeits, dust, fees)
/// is not.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FinalizeWindfallBooked {
    #[topic]
    pub market_id: u64,
    pub own_share: i128,
    pub windfall: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ClosedMarketsSwept {
    pub count: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PnlRealized {
    #[topic]
    pub market_id: u64,
    pub cost: i128,
    pub proceeds: i128,
    pub pnl: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DrawdownPause {
    pub realized_loss: i128,
    pub window_start_day: u64,
    pub triggered_by_market: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PnlWindowReset {
    pub admin: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CreationPolicyUpdated {
    pub old: CreationPolicy,
    pub new: CreationPolicy,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct YieldAllocated {
    pub pool: Address,
    pub amount: i128,
    pub principal: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct YieldRecalled {
    pub pool: Address,
    /// The balance delta actually received (#366: never the requested amount).
    pub amount: i128,
    /// What the recall asked for (`amount < requested` is a short recall).
    pub requested: i128,
    pub principal: i128,
    pub reason: Symbol,
}

/// #366: one keeper `rebalance_yield` run.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct YieldRebalanced {
    pub recalled: i128,
    pub paid: i128,
    pub supplied: i128,
    pub idle_after: i128,
}

/// #366: the venue entered (or left) the impaired state.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VenueImpaired {
    pub impaired: bool,
    pub failures: u32,
}

/// The effective operating mode changed (#501). Not published for no-op
/// transitions such as pausing twice.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ModeChanged {
    pub from: Mode,
    pub to: Mode,
    pub reason: Symbol,
    pub at: u64,
}

/// A delayed admin op was queued (#500). `nonce` tells two proposals of the
/// same kind apart.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminOpProposed {
    #[topic]
    pub kind: u32,
    pub nonce: u64,
    pub op: AdminOp,
    pub executable_at: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminOpExecuted {
    #[topic]
    pub kind: u32,
    pub op: AdminOp,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminOpCancelled {
    #[topic]
    pub kind: u32,
    pub op: AdminOp,
}

/// A pending op was executed after `expires_at`: cleared, never applied.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminOpExpired {
    #[topic]
    pub kind: u32,
    pub op: AdminOp,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct YieldVenueSet {
    pub pool: Address,
    pub max_allocation: i128,
}

/// V1 event: an epoch was closed and its NAV/supply snapshot written.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EpochClosed {
    #[topic]
    pub id: u64,
    pub nav: i128,
    pub supply: i128,
    pub starts_at: u64,
    pub closed_at: u64,
}

/// V1 event: epoch records relocated from instance to persistent storage.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EpochsMigrated {
    pub from: u64,
    pub to: u64,
    pub remaining: u64,
}

/// Outcome of comparing a proposed config against the current one.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Change {
    None,
    TightenOnly,
    NeedsDelay,
}

/// `(old, new)` pairs where a lower value is the tighter one.
fn classify_caps(pairs: &[(i128, i128)]) -> Change {
    let mut lowered = false;
    for &(old, new) in pairs {
        if new > old {
            return Change::NeedsDelay;
        }
        lowered |= new < old;
    }
    if lowered {
        Change::TightenOnly
    } else {
        Change::None
    }
}

/// Copies of market-core's `math::mul_div_floor` / `mul_div_ceil`
/// (contracts/market-core/src/math.rs). The treasury cannot depend on the
/// market-core crate (ADR 0002); extracting a shared crate is separate work.
mod price_math {
    pub fn mul_div_floor(a: i128, b: i128, c: i128) -> Option<i128> {
        if a < 0 || b < 0 || c <= 0 {
            return None;
        }
        Some(a.checked_mul(b)? / c)
    }

    pub fn mul_div_ceil(a: i128, b: i128, c: i128) -> Option<i128> {
        if a < 0 || b < 0 || c <= 0 {
            return None;
        }
        let p = a.checked_mul(b)?;
        let q = p / c;
        Some(if p % c != 0 { q + 1 } else { q })
    }
}

/// Shares minted for `amount` at `nav` (floor, favours the vault).
fn shares_for_deposit(amount: i128, nav: i128, supply: i128) -> Option<i128> {
    price_math::mul_div_floor(
        amount,
        supply.checked_add(VIRTUAL_SHARES)?,
        nav.checked_add(VIRTUAL_ASSETS)?,
    )
}

/// Collateral owed for burning `shares` at `nav` (floor, favours the vault).
fn assets_for_shares(shares: i128, nav: i128, supply: i128) -> Option<i128> {
    price_math::mul_div_floor(
        shares,
        nav.checked_add(VIRTUAL_ASSETS)?,
        supply.checked_add(VIRTUAL_SHARES)?,
    )
}

pub const DEFAULT_PRICE_POLICY: PricePolicy = PricePolicy {
    max_buy_price_bps: 9_500,
    min_sell_price_bps: 500,
    max_impact_bps: 500,
    max_slippage_bps: 200,
};

#[contract]
pub struct Treasury;

#[soroban_sdk::contractclient(name = "MarketCoreWiringClient")]
pub trait MarketCoreWiring {
    fn accept_treasury(env: Env) -> Result<(), soroban_sdk::Error>;
}

#[soroban_sdk::contractclient(name = "TreasuryMigrationClient")]
pub trait TreasuryMigration {
    fn migration_version(env: Env) -> u32;
    fn predecessor(env: Env) -> Option<Address>;
    fn get_global(env: Env) -> Result<GlobalConfig, Error>;
    fn accept_predecessor(env: Env, predecessor: Address) -> Result<(), Error>;
    fn receive_migration(
        env: Env,
        predecessor: Address,
        packet: MigrationPacket,
    ) -> Result<i128, Error>;
    fn receive_collateral(env: Env, predecessor: Address, amount: i128) -> Result<i128, Error>;
    fn assets_of(env: Env, owner: Address) -> i128;
    fn transfer_shares(env: Env, from: Address, to: Address, amount: i128) -> Result<(), Error>;
}

#[contractimpl]
impl Treasury {
    fn check_predecessor(env: &Env, predecessor: &Address) -> Result<(), Error> {
        if env
            .storage()
            .instance()
            .get::<_, Address>(&DataKey::Predecessor)
            .as_ref()
            != Some(predecessor)
        {
            return Err(Error::Unauthorized);
        }
        Ok(())
    }

    fn yield_principal(env: &Env) -> i128 {
        env.storage()
            .instance()
            .get(&DataKey::YieldPrincipal)
            .unwrap_or(0)
    }

    fn merge_pnl(env: &Env, core: &Address, market_id: u64, incoming: MarketPnl) {
        let current = Self::load_pnl(env, core, market_id);
        Self::save_pnl(
            env,
            core,
            market_id,
            &MarketPnl {
                cost: current.cost.saturating_add(incoming.cost),
                proceeds: current.proceeds.saturating_add(incoming.proceeds),
                realized: current.realized || incoming.realized,
            },
        );
    }

    fn mint_shares_allow_zero(
        env: &Env,
        owner: &Address,
        amount: i128,
        nav: i128,
    ) -> Result<i128, Error> {
        if Self::supply(env) == 0 {
            return Self::mint_shares(env, owner, amount, nav);
        }
        let minted =
            shares_for_deposit(amount, nav, Self::supply(env)).ok_or(Error::InvalidAmount)?;
        let balance = Self::shares_of(env.clone(), owner.clone());
        Self::put_persistent(
            env,
            &DataKey::Shares(owner.clone()),
            &balance.saturating_add(minted),
        );
        env.storage().instance().set(
            &DataKey::TotalShares,
            &(Self::supply(env).saturating_add(minted)),
        );
        Ok(minted)
    }

    /// Registers `agent` as the first agent with every role and the global
    /// caps as its own. `max_net_exposure` caps capital deployed in open
    /// positions across all markets at once (see `net_exposure`); it must be
    /// at least `max_trade`. `config_delay` (seconds, at least
    /// `MIN_CONFIG_DELAY`) is the timelock on every loosening change.
    ///
    /// Any collateral the treasury already holds is minted as shares to
    /// `admin`.
    #[allow(clippy::too_many_arguments)]
    pub fn __constructor(
        env: Env,
        admin: Address,
        agent: Address,
        collateral: Address,
        market_core: Address,
        max_trade: i128,
        max_market: i128,
        max_daily: i128,
        max_net_exposure: i128,
        config_delay: u64,
        max_drawdown: i128,
        window_days: u32,
        creation_policy: CreationPolicy,
    ) {
        #[cfg(feature = "local-short-windows")]
        {
            let standalone = env.crypto().sha256(&Bytes::from_slice(
                &env,
                b"Standalone Network ; February 2017",
            ));
            if env.ledger().network_id() != standalone.to_bytes() {
                panic_with_error!(&env, Error::InvalidConfig);
            }
        }
        let global = GlobalConfig {
            collateral,
            market_core,
            max_trade,
            max_market,
            max_daily,
            max_net_exposure,
        };
        if Self::validate(&global).is_err() || config_delay < MIN_CONFIG_DELAY {
            panic_with_error!(&env, Error::InvalidConfig);
        }
        if Self::validate_drawdown_config(max_drawdown, window_days).is_err() {
            panic_with_error!(&env, Error::InvalidDrawdownConfig);
        }
        if Self::validate_creation_policy(&global, &creation_policy).is_err() {
            panic_with_error!(&env, Error::InvalidConfig);
        }
        let storage = env.storage().instance();
        storage.set(&DataKey::Admin, &admin);
        storage.set(&DataKey::Global, &global);
        storage.set(&DataKey::OriginalCore, &global.market_core);
        // #320: a fresh treasury has nothing to backfill.
        storage.set(&DataKey::AccountingInitialized, &true);
        storage.set(
            &DataKey::KnownCores,
            &vec![&env, global.market_core.clone()],
        );
        storage.set(&DataKey::ConfigDelay, &config_delay);
        storage.set(&DataKey::MaxMarkAgeLedgers, &DEFAULT_MAX_MARK_AGE_LEDGERS);
        storage.set(&DataKey::NavHoldings, &0i128);
        storage.set(&DataKey::StaleLpCount, &0u32);
        storage.set(&DataKey::OldestLpRefresh, &env.ledger().sequence());
        storage.set(&DataKey::MarksMigrated, &true);
        storage.set(&DataKey::NextClosable, &u64::MAX);
        storage.set(&DataKey::PricePolicy, &DEFAULT_PRICE_POLICY);
        storage.set(
            &DataKey::UsageWindow,
            &Self::empty_window(&env, env.ledger().timestamp() / BUCKET_SECONDS),
        );
        storage.set(&DataKey::Paused, &false);
        storage.set(&DataKey::AdminPaused, &false);
        storage.set(&DataKey::DrawdownTripped, &false);
        storage.set(&DataKey::DrawdownAcknowledged, &false);
        storage.set(&DataKey::CurrentEpoch, &0u64);
        Self::put_persistent(
            &env,
            &DataKey::Epoch(0),
            &Epoch {
                id: 0,
                starts_at: env.ledger().timestamp(),
                nav: 0,
                supply: 0,
                closed: false,
            },
        );
        storage.set(&DataKey::EpochsMigrated, &true);
        storage.set(&DataKey::PendingDepositTotal, &0i128);
        storage.set(&DataKey::ModeState, &ModeState::normal());
        storage.set(
            &DataKey::DrawdownCfg,
            &DrawdownConfig {
                max_drawdown,
                window_days,
            },
        );
        let head_day = env.ledger().timestamp() / DAY_SECONDS;
        storage.set(
            &DataKey::PnlDays,
            &Self::empty_pnl_days(&env, head_day, window_days),
        );
        storage.set(&DataKey::CreationPolicy, &creation_policy);
        let buckets: Vec<CreationBucket> = Vec::new(&env);
        storage.set(&DataKey::CreationBuckets, &buckets);
        storage.set(&DataKey::YieldPrincipal, &0i128);
        // #366: default liquidity policy — 15% idle target inside a 10%-25%
        // hysteresis band, an absolute floor of `max_daily`, and impairment
        // after three short/failed recalls within an hour.
        storage.set(
            &DataKey::LiquidityPolicy,
            &LiquidityPolicy {
                target_idle_bps: 1_500,
                low_bps: 1_000,
                high_bps: 2_500,
                min_idle: max_daily,
                max_failures: 3,
                failure_window_secs: 3_600,
            },
        );
        storage.set(
            &DataKey::VenueHealth,
            &VenueHealth {
                failures: 0,
                window_start: env.ledger().timestamp(),
                impaired: false,
            },
        );
        storage.set(&DataKey::LastRebalance, &0u32);

        let full = AgentPolicy {
            roles: ROLE_ALL,
            max_trade,
            max_daily,
            active: true,
        };
        if let Err(e) = Self::write_agent(&env, &agent, &full) {
            panic_with_error!(&env, e);
        }
        let idle = Self::idle(&env, &global);
        if idle > 0 {
            if let Err(e) = Self::mint_shares(&env, &admin, idle, 0) {
                panic_with_error!(&env, e);
            }
        }
    }

    /// Deprecated compatibility view in the pre-registry `RiskConfig` shape:
    /// `agent` is the first registered agent (whatever its current policy).
    /// Use `get_global` and `get_agent` instead.
    pub fn get_config(env: Env) -> Result<RiskConfig, Error> {
        let global = Self::load_global(&env)?;
        let agent = Self::agent_at(env.clone(), 0).ok_or(Error::NotInitialized)?;
        Ok(RiskConfig {
            agent,
            collateral: global.collateral,
            market_core: global.market_core,
            max_trade: global.max_trade,
            max_market: global.max_market,
            max_daily: global.max_daily,
        })
    }

    pub fn get_global(env: Env) -> Result<GlobalConfig, Error> {
        Self::load_global(&env)
    }

    /// Total capital deployable: liquid collateral balance plus supplied yield value.
    pub fn available_capital(env: Env) -> Result<i128, Error> {
        let global = Self::load_global(&env)?;
        let liquid = Self::idle(&env, &global);
        let y_val = Self::yield_value(&env);
        Ok(liquid.saturating_add(y_val))
    }

    /// Liquid collateral balance held directly in the treasury.
    pub fn liquid_capital(env: Env) -> Result<i128, Error> {
        let global = Self::load_global(&env)?;
        Ok(Self::idle(&env, &global))
    }

    /// Breakdown of treasury capital across liquid, yield principal, and yield value.
    pub fn capital_breakdown(env: Env) -> Result<CapitalBreakdown, Error> {
        let global = Self::load_global(&env)?;
        let liquid = Self::idle(&env, &global);
        let principal: i128 = env
            .storage()
            .instance()
            .get(&DataKey::YieldPrincipal)
            .unwrap_or(0);
        let yield_val = Self::yield_value(&env);
        Ok(CapitalBreakdown {
            liquid,
            yield_principal: principal,
            yield_value: yield_val,
        })
    }

    /// Usage over the sliding window as of now: `amount` sums every bucket
    /// still counted against `max_daily`, `day_start` is the start of the
    /// oldest of them. Side-effect free (it advances a copy), so repeated
    /// reads without trades in between return the same value.
    pub fn daily_usage(env: Env) -> Result<DailyUsage, Error> {
        let window = Self::daily_usage_detail(env)?;
        Self::summarize(&window)
    }

    /// The hourly buckets behind `daily_usage`, advanced to now (not stored).
    pub fn daily_usage_detail(env: Env) -> Result<UsageWindow, Error> {
        let mut window = Self::load_window(&env)?;
        Self::advance(&mut window, env.ledger().timestamp() / BUCKET_SECONDS);
        Ok(window)
    }

    /// How much more the agents together may deploy right now before
    /// `max_daily` (`max_daily - window sum`, floored at 0).
    pub fn daily_headroom(env: Env) -> Result<i128, Error> {
        let global = Self::load_global(&env)?;
        let used = Self::daily_usage(env)?.amount;
        Ok(global.max_daily.saturating_sub(used).max(0))
    }

    /// `agent`'s own sliding-window usage, counted against its `max_daily`.
    pub fn agent_daily_usage(env: Env, agent: Address) -> Result<DailyUsage, Error> {
        let mut window = Self::load_agent_window(&env, &agent);
        Self::advance(&mut window, env.ledger().timestamp() / BUCKET_SECONDS);
        Self::summarize(&window)
    }

    /// `max_net_exposure`.
    pub fn get_net_cap(env: Env) -> Result<i128, Error> {
        Ok(Self::load_global(&env)?.max_net_exposure)
    }

    /// Capital currently deployed across all markets:
    /// `sum(max(0, collateral_in - collateral_out))`, the figure
    /// `max_net_exposure` is enforced against.
    pub fn net_exposure(env: Env) -> i128 {
        env.storage()
            .instance()
            .get(&DataKey::NetTotal)
            .unwrap_or(0)
    }

    /// Net position in `market_id` of the current market-core.
    pub fn net_position(env: Env, market_id: u64) -> Result<NetPosition, Error> {
        let global = Self::load_global(&env)?;
        Ok(Self::load_net(&env, &global.market_core, market_id))
    }

    /// Conservative valuation of the treasury's holdings in `market_id`
    /// (see [`Valuation`]). Two cross-contract reads (`get_market`,
    /// `get_position`); a view only, never on the trading path.
    pub fn market_valuation(env: Env, market_id: u64) -> Result<Valuation, Error> {
        let global = Self::load_global(&env)?;
        let (floor_value, spot_value, _) =
            Self::holdings_value(&env, &global.market_core, market_id)?;
        let cost_basis = Self::load_net(&env, &global.market_core, market_id).cost_basis();
        Ok(Valuation {
            cost_basis,
            floor_value,
            spot_value,
            at_risk: cost_basis.saturating_sub(floor_value).max(0),
        })
    }

    /// Compatibility wrapper (#501): `set_paused(true)` is `pause("admin")`
    /// and `set_paused(false)` is `unpause()`. It never clears a drawdown
    /// halt; that is `resume_agents`.
    pub fn set_paused(env: Env, paused: bool) -> Result<(), Error> {
        if paused {
            Self::pause(env.clone(), Symbol::new(&env, "admin"))
        } else {
            Self::unpause(env)
        }
    }

    // ----- operating modes (#272, #501) ----------------------------------------

    /// Admin pause. Instant: it only reduces what can happen.
    pub fn pause(env: Env, reason: Symbol) -> Result<(), Error> {
        Self::require_admin(&env)?;
        let mut state = Self::load_mode(&env);
        if state.admin_pause_at.is_none() {
            state.admin_pause_at = Some(env.ledger().timestamp());
            state.admin_pause_reason = Some(reason.clone());
        }
        Self::save_mode(&env, state, reason);
        Ok(())
    }

    /// Clears the admin pause only; a drawdown halt stays. Refused while an
    /// emergency is declared (`end_emergency` first).
    pub fn unpause(env: Env) -> Result<(), Error> {
        Self::require_admin(&env)?;
        let mut state = Self::load_mode(&env);
        if state.emergency_at.is_some() {
            return Err(Error::EmergencyMode);
        }
        state.admin_pause_at = None;
        state.admin_pause_reason = None;
        Self::save_mode(&env, state, Symbol::new(&env, "unpause"));
        Ok(())
    }

    /// Opens `emergency_withdraw`. Only from an admin pause (`NotPaused`
    /// otherwise), so a drawdown trip alone can never reach it.
    pub fn declare_emergency(env: Env, reason: Symbol) -> Result<(), Error> {
        Self::require_admin(&env)?;
        let mut state = Self::load_mode(&env);
        if state.admin_pause_at.is_none() {
            return Err(Error::NotPaused);
        }
        if state.emergency_at.is_none() {
            state.emergency_at = Some(env.ledger().timestamp());
            state.emergency_reason = Some(reason.clone());
        }
        Self::save_mode(&env, state, reason);
        Ok(())
    }

    /// Ends the emergency and returns to the admin pause it was declared from.
    pub fn end_emergency(env: Env) -> Result<(), Error> {
        Self::require_admin(&env)?;
        let mut state = Self::load_mode(&env);
        state.emergency_at = None;
        state.emergency_reason = None;
        Self::save_mode(&env, state, Symbol::new(&env, "end_emergency"));
        Ok(())
    }

    /// Clears the drawdown halt once the realized window PnL is back within
    /// `max_drawdown` (`NotRecovered` otherwise). Leaves any admin pause.
    pub fn resume_agents(env: Env) -> Result<(), Error> {
        Self::require_admin(&env)?;
        let cfg = Self::load_drawdown_cfg(&env)?;
        if Self::calc_window_pnl(&env)? < -cfg.max_drawdown {
            return Err(Error::NotRecovered);
        }
        let mut state = Self::load_mode(&env);
        state.drawdown_halt = None;
        Self::save_mode(&env, state, Symbol::new(&env, "resume_agents"));
        Ok(())
    }

    /// The effective operating mode, derived from [`ModeState`].
    pub fn mode(env: Env) -> Mode {
        Self::load_mode(&env).mode()
    }

    /// The independent reasons behind the mode.
    pub fn mode_state(env: Env) -> ModeState {
        Self::load_mode(&env)
    }

    /// Whether `op` is permitted in the current mode (ADR 0005 table).
    pub fn allowed(env: Env, op: Op) -> bool {
        mode::allowed(Self::load_mode(&env).mode(), op)
    }

    // ----- admin handover (ADR 0007) -------------------------------------------

    /// Starts a two-step handover of the admin role. Overwrites any pending
    /// proposal. The new admin must call `accept_admin` itself, so a typo
    /// cannot hand control to an address nobody holds.
    pub fn propose_admin(env: Env, new_admin: Address) -> Result<(), Error> {
        Self::require_admin(&env)?;
        let current: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(Error::NotInitialized)?;
        if new_admin == current {
            return Err(Error::InvalidConfig);
        }
        let expires_at = env
            .ledger()
            .timestamp()
            .checked_add(ADMIN_PROPOSAL_TTL_SECS)
            .ok_or(Error::InvalidConfig)?;
        let storage = env.storage().instance();
        storage.set(
            &DataKey::PendingAdmin,
            &PendingAdmin {
                address: new_admin.clone(),
                expires_at,
            },
        );
        storage.extend_ttl(BUMP_THRESHOLD, BUMP_TO);
        AdminTransferProposed { new_admin }.publish(&env);
        Ok(())
    }

    /// Completes a handover. Only the proposed address signs; the outgoing
    /// admin is not asked. Fails with `PendingAdminExpired` once
    /// `expires_at <= now` (ADR 0007).
    pub fn accept_admin(env: Env) -> Result<(), Error> {
        let pending = Self::load_pending(&env).ok_or(Error::NoPendingAdmin)?;
        if pending.expires_at <= env.ledger().timestamp() {
            return Err(Error::PendingAdminExpired);
        }
        pending.address.require_auth();
        let storage = env.storage().instance();
        let old: Address = storage.get(&DataKey::Admin).ok_or(Error::NotInitialized)?;
        storage.set(&DataKey::Admin, &pending.address);
        storage.remove(&DataKey::PendingAdmin);
        storage.extend_ttl(BUMP_THRESHOLD, BUMP_TO);
        AdminTransferred {
            old,
            new: pending.address,
        }
        .publish(&env);
        Ok(())
    }

    /// Clears a pending handover, expired or not.
    pub fn cancel_admin_transfer(env: Env) -> Result<(), Error> {
        Self::require_admin(&env)?;
        if Self::load_pending(&env).is_none() {
            return Err(Error::NoPendingAdmin);
        }
        let storage = env.storage().instance();
        storage.remove(&DataKey::PendingAdmin);
        storage.extend_ttl(BUMP_THRESHOLD, BUMP_TO);
        AdminTransferCancelled {}.publish(&env);
        Ok(())
    }

    pub fn admin(env: Env) -> Result<Address, Error> {
        env.storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(Error::NotInitialized)
    }

    /// The pending handover, if any. An expired proposal stays readable until
    /// it is accepted (which fails) or cancelled.
    pub fn pending_admin(env: Env) -> Option<PendingAdmin> {
        Self::load_pending(&env)
    }

    // ----- market-core wiring (#61, #357) -----------------------------------------

    /// The active market-core. A pure read: market-core calls it from
    /// `accept_treasury` to check that this treasury points back at it.
    pub fn market_core(env: Env) -> Result<Address, Error> {
        Ok(Self::load_global(&env)?.market_core)
    }

    /// Accepts the active market-core's pending `propose_treasury`, completing
    /// the authenticated wiring handshake. Admin-only, so nobody else can
    /// complete a handshake the operator has not finished configuring.
    ///
    /// The core switch order is: `propose_config(new core)`, wait
    /// `config_delay`, `execute_config` (marks the old core legacy),
    /// `new_core.propose_treasury(treasury)`, then this call.
    ///
    /// A legacy or retired core is refused: its namespaced exposure keys
    /// would otherwise alias the accounting of the core that replaced it.
    pub fn accept_market_core_role(env: Env) -> Result<(), Error> {
        Self::require_admin(&env)?;
        let core = Self::load_global(&env)?.market_core;
        if Self::is_legacy_core(&env, &core) || Self::core_state(&env, &core).retired {
            return Err(Error::LegacyCoreUnknown);
        }
        core_call(MarketCoreWiringClient::new(&env, &core).try_accept_treasury())?;
        WiringAccepted { core }.publish(&env);
        Ok(())
    }

    // ----- agent registry ------------------------------------------------------
    // Every agent entrypoint names its acting agent, which must sign, be
    // active and hold the entrypoint's role. Changes that only narrow an
    // active agent's policy (fewer roles, lower caps) and `remove_agent`
    // apply at once; adding an agent, reactivating one or widening a policy
    // waits `config_delay`, like any other loosening (see `propose_config`).
    //
    // market-core only ever sees the treasury as the trader, so positions
    // are pooled: per-agent state is usage (caps), not ownership.

    /// Adds or updates `agent`. Validation: `roles` non-empty and known,
    /// `0 < max_trade <= max_daily`, both within the global caps, `active`.
    pub fn set_agent(env: Env, agent: Address, policy: AgentPolicy) -> Result<(), Error> {
        Self::require_admin(&env)?;
        let global = Self::load_global(&env)?;
        Self::validate_policy(&policy, &global)?;
        let current = Self::get_agent(env.clone(), agent.clone());
        match Self::classify_agent(current, &policy) {
            Change::None => Err(Error::InvalidConfig),
            Change::TightenOnly => {
                Self::write_agent(&env, &agent, &policy)?;
                Self::ensure_settler(&env)
            }
            Change::NeedsDelay => {
                let key = DataKey::PendingAgent(agent.clone());
                if env.storage().persistent().has(&key) {
                    return Err(Error::ProposalPending);
                }
                if Self::slot_of(&env, &agent).is_none() && Self::agent_count(env.clone()) >= MAX_AGENTS { return Err(Error::InvalidConfig); }
                let executable_at = Self::unlock_time(&env)?;
                let pending = PendingAgent {
                    policy,
                    proposed_at: env.ledger().timestamp(),
                    executable_at,
                };
                Self::put_persistent(&env, &key, &pending);
                AgentPolicyProposed {
                    agent,
                    roles: policy.roles,
                    max_trade: policy.max_trade,
                    max_daily: policy.max_daily,
                    executable_at,
                }
                .publish(&env);
                Ok(())
            }
        }
    }

    /// Applies `agent`'s pending policy once its delay has passed.
    /// Permissionless: the delay is the protection.
    pub fn execute_agent(env: Env, agent: Address) -> Result<(), Error> {
        let key = DataKey::PendingAgent(agent.clone());
        let pending: PendingAgent = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::NoPendingConfig)?;
        if env.ledger().timestamp() < pending.executable_at {
            return Err(Error::TimelockActive);
        }
        // Re-validated against the global caps as they are now.
        Self::validate_policy(&pending.policy, &Self::load_global(&env)?)?;
        env.storage().persistent().remove(&key);
        Self::write_agent(&env, &agent, &pending.policy)?;
        Self::ensure_settler(&env)
    }

    pub fn cancel_agent(env: Env, agent: Address) -> Result<(), Error> {
        Self::require_admin(&env)?;
        let key = DataKey::PendingAgent(agent.clone());
        if !env.storage().persistent().has(&key) {
            return Err(Error::NoPendingConfig);
        }
        env.storage().persistent().remove(&key);
        AgentPolicyCancelled { agent }.publish(&env);
        Ok(())
    }

    /// Deactivates `agent` at once, keeping its usage history. At least one
    /// active agent with `ROLE_SETTLE` must remain, so open positions can
    /// always be settled.
    pub fn remove_agent(env: Env, agent: Address) -> Result<(), Error> {
        Self::require_admin(&env)?;
        let mut policy = Self::get_agent(env.clone(), agent.clone())
            .filter(|p| p.active)
            .ok_or(Error::InvalidConfig)?;
        policy.active = false;
        Self::put_persistent(&env, &DataKey::Agent(agent.clone()), &policy);
        Self::ensure_settler(&env)?;
        AgentRemoved { agent }.publish(&env);
        Ok(())
    }

    /// Frees the enumeration slot of an inactive agent with no live usage.
    pub fn reclaim_agent_slot(env: Env, agent: Address) -> Result<(), Error> {
        Self::require_admin(&env)?;
        if Self::get_agent(env.clone(), agent.clone()).ok_or(Error::InvalidConfig)?.active { return Err(Error::AgentStillActive); }
        let p = env.storage().persistent();
        if p.has(&DataKey::PendingAgent(agent.clone())) || p.has(&DataKey::PendingDataBudget(agent.clone())) { return Err(Error::ProposalPending); }
        let now_hour = env.ledger().timestamp() / BUCKET_SECONDS;
        let mut w = Self::load_agent_window(&env, &agent);
        Self::advance(&mut w, now_hour);
        let data_sum = p.get::<_, UsageWindow>(&DataKey::DataBudgetWindow(agent.clone()))
            .map(|mut dw| { Self::advance(&mut dw, now_hour); Self::window_sum(&dw) }).transpose()?.unwrap_or(0);
        if Self::window_sum(&w)? != 0 || data_sum != 0 { return Err(Error::AgentUsageLive); }
        let slot = Self::slot_of(&env, &agent).ok_or(Error::InvalidConfig)?;
        let last = Self::agent_count(env.clone()) - 1;
        let moved = if slot != last {
            let tail: Address = p.get(&DataKey::AgentAt(last)).ok_or(Error::NotInitialized)?;
            Self::put_persistent(&env, &DataKey::AgentAt(slot), &tail);
            Self::put_persistent(&env, &DataKey::AgentSlot(tail.clone()), &slot);
            Some(tail)
        } else { None };
        p.remove(&DataKey::AgentAt(last));
        p.remove(&DataKey::AgentSlot(agent.clone()));
        p.remove(&DataKey::AgentWindow(agent.clone()));
        env.storage().instance().set(&DataKey::AgentCount, &last);
        Self::ensure_settler(&env)?;
        AgentSlotReclaimed { agent, slot, moved }.publish(&env);
        Ok(())
    }

    // -------------------------------------------------------------------------
    // Issue #318: paid-signal data budget
    // -------------------------------------------------------------------------

    /// Proposes a new `DataBudget` for `agent`, subject to the config timelock.
    /// Admin only. The budget takes effect once `execute_data_budget` is called.
    pub fn set_data_budget(
        env: Env,
        agent: Address,
        max_daily: i128,
        account: Address,
    ) -> Result<(), Error> {
        Self::require_admin(&env)?;
        if max_daily <= 0 {
            return Err(Error::InvalidConfig);
        }
        let config_delay: u64 = env
            .storage()
            .instance()
            .get(&DataKey::ConfigDelay)
            .ok_or(Error::NotInitialized)?;
        let now = env.ledger().timestamp();
        let budget = DataBudget {
            max_daily,
            account: account.clone(),
            active: true,
        };
        if env
            .storage()
            .persistent()
            .has(&DataKey::PendingDataBudget(agent.clone()))
        {
            return Err(Error::ProposalPending);
        }
        let pending = PendingDataBudget {
            budget,
            proposed_at: now,
            executable_at: now.saturating_add(config_delay),
        };
        env.storage()
            .persistent()
            .set(&DataKey::PendingDataBudget(agent.clone()), &pending);
        DataBudgetProposed {
            agent,
            max_daily: pending.budget.max_daily,
            account: pending.budget.account,
            executable_at: pending.executable_at,
        }
        .publish(&env);
        Ok(())
    }

    /// Executes a proposed `DataBudget` once the timelock has elapsed.
    pub fn execute_data_budget(env: Env, agent: Address) -> Result<(), Error> {
        let key = DataKey::PendingDataBudget(agent.clone());
        let pending: PendingDataBudget = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::NoPendingConfig)?;
        if env.ledger().timestamp() < pending.executable_at {
            return Err(Error::TimelockActive);
        }
        // Validate against global cap if set.
        if let Some(global_cap) = env
            .storage()
            .persistent()
            .get::<_, i128>(&DataKey::DataGlobalCap)
        {
            if pending.budget.max_daily > global_cap {
                return Err(Error::DailyCapExceeded);
            }
        }
        env.storage().persistent().remove(&key);
        env.storage()
            .persistent()
            .set(&DataKey::DataBudget(agent), &pending.budget);
        Ok(())
    }

    /// Cancels a pending `DataBudget` proposal. Admin only.
    pub fn cancel_data_budget(env: Env, agent: Address) -> Result<(), Error> {
        Self::require_admin(&env)?;
        let key = DataKey::PendingDataBudget(agent);
        if !env.storage().persistent().has(&key) {
            return Err(Error::NoPendingConfig);
        }
        env.storage().persistent().remove(&key);
        Ok(())
    }

    /// Lowers the network-wide ceiling for all data budgets. Admin only and
    /// instant, because it only tightens: `cap` must be positive and below
    /// the current ceiling (any positive cap tightens "no ceiling").
    /// Raising or removing the ceiling is `AdminOp::RaiseDataGlobalCap`,
    /// which waits `config_delay()` (#500).
    pub fn set_data_global_cap(env: Env, cap: i128) -> Result<(), Error> {
        Self::require_admin(&env)?;
        if cap < 0 {
            return Err(Error::InvalidConfig);
        }
        let current: Option<i128> = env.storage().persistent().get(&DataKey::DataGlobalCap);
        let lowers = cap > 0 && current.is_none_or(|c| cap < c);
        if !lowers {
            return Err(Error::PolicyLoosening);
        }
        env.storage()
            .persistent()
            .set(&DataKey::DataGlobalCap, &cap);
        Ok(())
    }

    /// Moves `amount` of collateral to the agent's `DataBudget` account for a
    /// paid data signal identified by `purpose_hash` (#478). The agent signs
    /// (`ROLE_TRADE`); both the per-agent window and the aggregate
    /// `DataGlobalWindow` (capped by `DataGlobalCap` when set) must have
    /// room, idle capital must cover the spend after any yield recall, and
    /// the amount is booked as a realized loss into the drawdown PnL window
    /// before the drawdown check runs.
    pub fn fund_data_spend(
        env: Env,
        agent: Address,
        amount: i128,
        purpose_hash: BytesN<32>,
    ) -> Result<(), Error> {
        Self::gate(&env, Op::AgentOpen)?;
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        Self::require_agent(&env, &agent, ROLE_TRADE)?;
        // #501: mode gate — data spend is a capital outflow and must be
        // closed in Emergency/Unwinding once the mode table lands.
        let budget: DataBudget = env
            .storage()
            .persistent()
            .get(&DataKey::DataBudget(agent.clone()))
            .filter(|b: &DataBudget| b.active)
            .ok_or(Error::Unauthorized)?;
        let now = env.ledger().timestamp();

        // Check both windows before persisting either: a failure on the
        // second must not leave the first consumed.
        let mut agent_window: UsageWindow = env
            .storage()
            .persistent()
            .get(&DataKey::DataBudgetWindow(agent.clone()))
            .unwrap_or_else(|| Self::empty_window(&env, now / BUCKET_SECONDS));
        let agent_used = Self::consume_window(&mut agent_window, now, amount, budget.max_daily)
            .map_err(|_| Error::AgentDailyCapExceeded)?;
        let mut global_window = Self::load_data_global_window(&env, now);
        let global_cap = env
            .storage()
            .persistent()
            .get::<_, i128>(&DataKey::DataGlobalCap)
            .unwrap_or(i128::MAX);
        let global_used = Self::consume_window(&mut global_window, now, amount, global_cap)
            .map_err(|_| Error::DataGlobalCapExceeded)?;

        let global = Self::load_global(&env)?;
        Self::ensure_spendable(&env, &global, amount)?;

        Self::put_persistent(
            &env,
            &DataKey::DataBudgetWindow(agent.clone()),
            &agent_window,
        );
        env.storage()
            .instance()
            .set(&DataKey::DataGlobalWindow, &global_window);
        token::TokenClient::new(&env, &global.collateral).transfer(
            &env.current_contract_address(),
            &budget.account,
            &amount,
        );

        // Book the outflow as a realized loss, then let it trip the breaker.
        // The spend itself still succeeds; the trip gates the next call.
        Self::add_daily_pnl(&env, -amount)?;
        Self::check_drawdown(&env, DATA_SPEND_MARKET)?;
        DataSpendFunded {
            agent,
            account: budget.account,
            amount,
            purpose_hash,
            agent_window_used: agent_used,
            global_window_used: global_used,
        }
        .publish(&env);
        Ok(())
    }

    /// The active `DataBudget` for `agent`, if any (#478 view).
    pub fn data_budget(env: Env, agent: Address) -> Option<DataBudget> {
        env.storage().persistent().get(&DataKey::DataBudget(agent))
    }

    /// Current sliding-window totals for `agent`'s data spend and the
    /// aggregate data-spend window (#478 view): returns
    /// `(agent_window_used, global_window_used)`.
    pub fn data_spend_usage(env: Env, agent: Address) -> (i128, i128) {
        let now = env.ledger().timestamp();
        let agent_window: UsageWindow = env
            .storage()
            .persistent()
            .get(&DataKey::DataBudgetWindow(agent))
            .unwrap_or_else(|| Self::empty_window(&env, now / BUCKET_SECONDS));
        let global_window = Self::load_data_global_window(&env, now);
        (
            Self::window_sum(&agent_window).unwrap_or(0),
            Self::window_sum(&global_window).unwrap_or(0),
        )
    }

    pub fn agent_halt(env: Env, agent: Address, reason: u32) -> Result<(), Error> {
        agent.require_auth();
        let key = DataKey::Agent(agent.clone());
        let mut policy: AgentPolicy = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::Unauthorized)?;
        if !policy.active {
            return Err(Error::Unauthorized);
        }
        policy.roles &= ROLE_SETTLE;
        Self::put_persistent(&env, &key, &policy);
        env.storage()
            .persistent()
            .remove(&DataKey::PendingAgent(agent.clone()));
        AgentHalted {
            agent,
            reason,
            roles_after: policy.roles,
        }
        .publish(&env);
        Ok(())
    }

    pub fn get_agent(env: Env, agent: Address) -> Option<AgentPolicy> {
        env.storage().persistent().get(&DataKey::Agent(agent))
    }

    pub fn pending_agent(env: Env, agent: Address) -> Option<PendingAgent> {
        env.storage()
            .persistent()
            .get(&DataKey::PendingAgent(agent))
    }

    /// Agents currently enumerated (removed agents keep their slot until `reclaim_agent_slot`).
    pub fn agent_count(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::AgentCount)
            .unwrap_or(0)
    }

    pub fn agent_at(env: Env, i: u32) -> Option<Address> {
        env.storage().persistent().get(&DataKey::AgentAt(i))
    }

    // ----- timelocked configuration --------------------------------------------
    // Asymmetric: lowering caps applies immediately (incident response);
    // raising any cap, or changing collateral or market_core, waits
    // `config_delay` and is announced by `ConfigProposed` first. A proposal
    // that lowers one cap and raises another is a loosening as a whole —
    // split it in two to apply the tightening at once. This bounds what a
    // compromised admin can unlock for the *agents*; it does not stop the
    // admin's own powers (pause, migrate_market).

    /// Proposes `config` as the global config (admin). Tighten-only
    /// proposals apply at once and leave any pending proposal and its timer
    /// as they are; anything else is queued.
    pub fn propose_config(env: Env, config: GlobalConfig) -> Result<(), Error> {
        Self::require_admin(&env)?;
        let new = config;
        Self::validate(&new)?;
        let old = Self::load_global(&env)?;
        match Self::classify_global(&old, &new) {
            Change::None => Err(Error::InvalidConfig),
            Change::TightenOnly => {
                env.storage().instance().set(&DataKey::Global, &new);
                ConfigExecuted {
                    old,
                    new,
                    immediate: true,
                }
                .publish(&env);
                Ok(())
            }
            Change::NeedsDelay => {
                if env.storage().instance().has(&DataKey::PendingConfig) {
                    return Err(Error::ProposalPending);
                }
                Self::check_collateral_change(&env, &old, &new)?;
                let executable_at = Self::unlock_time(&env)?;
                env.storage().instance().set(
                    &DataKey::PendingConfig,
                    &PendingConfig {
                        config: new.clone(),
                        proposed_at: env.ledger().timestamp(),
                        executable_at,
                    },
                );
                ConfigProposed {
                    old,
                    new,
                    executable_at,
                }
                .publish(&env);
                Ok(())
            }
        }
    }

    /// Applies the pending config once its delay has passed. Permissionless,
    /// so execution never depends on the admin being available.
    ///
    /// A `market_core` change records the old core as legacy: its positions
    /// stay where they are (recover them with `legacy_redeem` /
    /// `legacy_claim_pool_remainder`), and exposure for the new core is kept
    /// under keys namespaced by core so market ids cannot collide. The new
    /// core is then wired with `new_core.propose_treasury(treasury)` followed
    /// by this treasury's `accept_market_core_role`.
    pub fn execute_config(env: Env) -> Result<(), Error> {
        let pending: PendingConfig = env
            .storage()
            .instance()
            .get(&DataKey::PendingConfig)
            .ok_or(Error::NoPendingConfig)?;
        if env.ledger().timestamp() < pending.executable_at {
            return Err(Error::TimelockActive);
        }
        let old = Self::load_global(&env)?;
        let new = pending.config;
        Self::validate(&new)?;
        Self::check_collateral_change(&env, &old, &new)?;
        if new.market_core != old.market_core {
            // #320: a retired core's namespaced keys must never be revived.
            if Self::core_state(&env, &new.market_core).retired {
                return Err(Error::CoreRetired);
            }
            Self::put_persistent(&env, &DataKey::LegacyCore(old.market_core.clone()), &true);
            Self::note_known_core(&env, &old.market_core)?;
            Self::note_known_core(&env, &new.market_core)?;
        }
        let storage = env.storage().instance();
        storage.set(&DataKey::Global, &new);
        storage.remove(&DataKey::PendingConfig);
        ConfigExecuted {
            old,
            new,
            immediate: false,
        }
        .publish(&env);
        Ok(())
    }

    pub fn cancel_config(env: Env) -> Result<(), Error> {
        Self::require_admin(&env)?;
        let pending: PendingConfig = env
            .storage()
            .instance()
            .get(&DataKey::PendingConfig)
            .ok_or(Error::NoPendingConfig)?;
        env.storage().instance().remove(&DataKey::PendingConfig);
        ConfigCancelled {
            config: pending.config,
        }
        .publish(&env);
        Ok(())
    }

    pub fn pending_config(env: Env) -> Option<PendingConfig> {
        env.storage().instance().get(&DataKey::PendingConfig)
    }

    pub fn config_delay(env: Env) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::ConfigDelay)
            .unwrap_or(MIN_CONFIG_DELAY)
    }

    pub fn max_mark_age_ledgers(env: Env) -> u32 {
        Self::load_mark_age(&env)
    }

    pub fn pending_max_mark_age(env: Env) -> Option<PendingMarkAge> {
        env.storage().instance().get(&DataKey::PendingMarkAge)
    }

    pub fn set_max_mark_age(env: Env, ledgers: u32) -> Result<(), Error> {
        Self::require_admin(&env)?;
        if ledgers == 0 {
            return Err(Error::InvalidConfig);
        }
        let old = Self::load_mark_age(&env);
        let storage = env.storage().instance();
        if ledgers < old {
            storage.set(&DataKey::MaxMarkAgeLedgers, &ledgers);
            Self::recompute_mark_age(&env);
            return Ok(());
        }
        if ledgers == old {
            return Err(Error::InvalidConfig);
        }
        if storage.has(&DataKey::PendingMarkAge) {
            return Err(Error::ProposalPending);
        }
        let executable_at = Self::unlock_time(&env)?;
        storage.set(
            &DataKey::PendingMarkAge,
            &PendingMarkAge {
                ledgers,
                executable_at,
            },
        );
        Ok(())
    }

    pub fn execute_max_mark_age(env: Env) -> Result<(), Error> {
        let pending: PendingMarkAge = env
            .storage()
            .instance()
            .get(&DataKey::PendingMarkAge)
            .ok_or(Error::NoPendingConfig)?;
        if env.ledger().timestamp() < pending.executable_at {
            return Err(Error::TimelockActive);
        }
        let storage = env.storage().instance();
        storage.set(&DataKey::MaxMarkAgeLedgers, &pending.ledgers);
        storage.remove(&DataKey::PendingMarkAge);
        Self::recompute_mark_age(&env);
        Ok(())
    }

    pub fn cancel_max_mark_age(env: Env) -> Result<(), Error> {
        Self::require_admin(&env)?;
        let storage = env.storage().instance();
        if !storage.has(&DataKey::PendingMarkAge) {
            return Err(Error::NoPendingConfig);
        }
        storage.remove(&DataKey::PendingMarkAge);
        Ok(())
    }

    /// Lengthens the timelock. Shortening is refused outright: it would
    /// itself have to wait out the old delay to be safe, and a lengthening
    /// can always be undone by redeploying.
    pub fn set_config_delay(env: Env, new_delay: u64) -> Result<(), Error> {
        Self::require_admin(&env)?;
        let old = Self::config_delay(env.clone());
        if new_delay < old {
            return Err(Error::InvalidConfig);
        }
        env.storage()
            .instance()
            .set(&DataKey::ConfigDelay, &new_delay);
        ConfigDelaySet {
            old,
            new: new_delay,
        }
        .publish(&env);
        Ok(())
    }

    // ----- price policy ----------------------------------------------------------

    pub fn get_price_policy(env: Env) -> PricePolicy {
        Self::load_price_policy(&env)
    }

    /// Sets the price limits on agent trades (admin). Like the caps,
    /// tightening (lower `max_buy`/`max_impact`/`max_slippage`, higher
    /// `min_sell`) applies at once and anything else waits `config_delay`.
    pub fn set_price_policy(env: Env, policy: PricePolicy) -> Result<(), Error> {
        Self::require_admin(&env)?;
        Self::validate_price_policy(&policy)?;
        let old = Self::load_price_policy(&env);
        let change = classify_caps(&[
            (
                old.max_buy_price_bps as i128,
                policy.max_buy_price_bps as i128,
            ),
            (
                -(old.min_sell_price_bps as i128),
                -(policy.min_sell_price_bps as i128),
            ),
            (old.max_impact_bps as i128, policy.max_impact_bps as i128),
            (
                old.max_slippage_bps as i128,
                policy.max_slippage_bps as i128,
            ),
        ]);
        match change {
            Change::None => Err(Error::InvalidPricePolicy),
            Change::TightenOnly => {
                env.storage().instance().set(&DataKey::PricePolicy, &policy);
                PricePolicySet {
                    old,
                    new: policy,
                    immediate: true,
                }
                .publish(&env);
                Ok(())
            }
            Change::NeedsDelay => {
                if env.storage().instance().has(&DataKey::PendingPrice) {
                    return Err(Error::ProposalPending);
                }
                let executable_at = Self::unlock_time(&env)?;
                env.storage().instance().set(
                    &DataKey::PendingPrice,
                    &PendingPricePolicy {
                        policy,
                        proposed_at: env.ledger().timestamp(),
                        executable_at,
                    },
                );
                PricePolicyProposed {
                    old,
                    new: policy,
                    executable_at,
                }
                .publish(&env);
                Ok(())
            }
        }
    }

    /// Applies the pending price policy once its delay has passed.
    /// Permissionless.
    pub fn execute_price_policy(env: Env) -> Result<(), Error> {
        let pending: PendingPricePolicy = env
            .storage()
            .instance()
            .get(&DataKey::PendingPrice)
            .ok_or(Error::NoPendingConfig)?;
        if env.ledger().timestamp() < pending.executable_at {
            return Err(Error::TimelockActive);
        }
        let old = Self::load_price_policy(&env);
        let storage = env.storage().instance();
        storage.set(&DataKey::PricePolicy, &pending.policy);
        storage.remove(&DataKey::PendingPrice);
        PricePolicySet {
            old,
            new: pending.policy,
            immediate: false,
        }
        .publish(&env);
        Ok(())
    }

    pub fn cancel_price_policy(env: Env) -> Result<(), Error> {
        Self::require_admin(&env)?;
        let pending: PendingPricePolicy = env
            .storage()
            .instance()
            .get(&DataKey::PendingPrice)
            .ok_or(Error::NoPendingConfig)?;
        env.storage().instance().remove(&DataKey::PendingPrice);
        PricePolicyCancelled {
            policy: pending.policy,
        }
        .publish(&env);
        Ok(())
    }

    pub fn pending_price_policy(env: Env) -> Option<PendingPricePolicy> {
        env.storage().instance().get(&DataKey::PendingPrice)
    }

    // ----- vault -------------------------------------------------------------------
    // Deposits mint shares against a conservative NAV and withdrawals burn
    // them; see docs/adr/0005-treasury-vault.md for the valuation choice.

    /// Net asset value: idle collateral plus, for every market in the open-
    /// market index, what the holdings are worth whatever the outcome
    /// (complete sets and the LP's `min` reserve while open, the exact
    /// settlement value once final), minus what queued withdrawals are owed.
    /// Directional exposure is valued at zero, so no trade against a pool
    /// can raise NAV.
    pub fn nav(env: Env) -> Result<i128, Error> {
        let global = Self::load_global(&env)?;
        Self::compute_nav(&env, &global)
    }

    pub fn nav_detail(env: Env) -> NavDetail {
        NavDetail {
            holdings: Self::nav_holdings(&env),
            stale_lp_markets: if Self::marks_stale(&env) {
                env.storage()
                    .instance()
                    .get(&DataKey::StaleLpCount)
                    .unwrap_or(0)
            } else {
                0
            },
            oldest_refresh: env
                .storage()
                .instance()
                .get(&DataKey::OldestLpRefresh)
                .unwrap_or(env.ledger().sequence()),
        }
    }

    pub fn audit_mark(env: Env, core: Address, market_id: u64) -> Option<MarkRecord> {
        env.storage()
            .persistent()
            .get(&Self::mark_key(&core, market_id))
    }

    pub fn refresh_mark(env: Env, market_ids: Vec<u64>) -> Result<(), Error> {
        if market_ids.len() > MAX_REFRESH_BATCH {
            return Err(Error::MarkBatchTooLarge);
        }
        for market_id in market_ids.iter() {
            let core = Self::core_for_market(&env, market_id)?;
            Self::refresh_mark_for(&env, &core, market_id)?;
        }
        Ok(())
    }

    pub fn migrate_marks(env: Env, start: u32, limit: u32) -> Result<u32, Error> {
        if limit == 0 || limit > MAX_MIGRATE_BATCH {
            return Err(Error::MarkBatchTooLarge);
        }
        if Self::marks_migrated(&env) {
            return Ok(Self::open_count(&env));
        }
        let count = Self::open_count(&env);
        let end = start.saturating_add(limit).min(count);
        for i in start..end {
            let Some(entry) = env
                .storage()
                .persistent()
                .get::<_, OpenMarket>(&DataKey::OpenMarketAt(i))
            else {
                continue;
            };
            if !env
                .storage()
                .persistent()
                .has(&Self::mark_key(&entry.core, entry.market_id))
            {
                Self::refresh_mark_for(&env, &entry.core, entry.market_id)?;
            }
        }
        if end >= count {
            env.storage().instance().set(&DataKey::MarksMigrated, &true);
            Self::recompute_mark_age(&env);
        }
        Ok(end)
    }

    pub fn shares_of(env: Env, owner: Address) -> i128 {
        env.storage()
            .persistent()
            .get(&DataKey::Shares(owner))
            .unwrap_or(0)
    }

    pub fn total_shares(env: Env) -> i128 {
        Self::supply(&env)
    }

    /// Collateral owed to queued withdrawals; agents cannot spend it.
    pub fn queue_reserved(env: Env) -> i128 {
        Self::reserved(&env)
    }

    pub fn withdraw_ticket(env: Env, ticket_id: u64) -> Option<WithdrawTicket> {
        env.storage().persistent().get(&DataKey::Ticket(ticket_id))
    }

    /// The ticket `claim_withdraw` pays next, and the id the next one gets.
    pub fn queue_bounds(env: Env) -> (u64, u64) {
        (Self::queue_head(&env), Self::queue_tail(&env))
    }

    pub fn open_market_count(env: Env) -> u32 {
        Self::open_count(&env)
    }

    pub fn open_market_at(env: Env, i: u32) -> Option<OpenMarket> {
        env.storage().persistent().get(&DataKey::OpenMarketAt(i))
    }

    /// Deposits `amount` of collateral and mints shares to `from` at the NAV
    /// as it was before the deposit. Returns the shares minted.
    pub fn deposit(env: Env, from: Address, amount: i128) -> Result<i128, Error> {
        Self::gate(&env, Op::Deposit)?;
        if Self::epoch_pricing(&env) {
            return Err(Error::EpochPricingActive);
        }
        Self::ensure_migration_allows_activity(&env)?;
        let global = Self::load_global(&env)?;
        from.require_auth();
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        if amount < MIN_DEPOSIT {
            return Err(Error::DepositTooSmall);
        }
        Self::assert_marks_fresh(&env)?;
        let nav = Self::compute_nav(&env, &global)?;
        token::TokenClient::new(&env, &global.collateral).transfer(
            &from,
            env.current_contract_address(),
            &amount,
        );
        let shares = Self::mint_shares(&env, &from, amount, nav)?;
        Deposited {
            owner: from,
            amount,
            shares,
            nav,
        }
        .publish(&env);
        // Priced above, before the drain: NAV already excludes the queue's
        // reservation, so paying tickets from this deposit moves no value
        // between the depositor and anyone else (#277).
        Self::drain_queue(&env, &global, MAX_QUEUE_STEPS);
        Ok(shares)
    }

    /// Burns `shares` of `owner` at the current NAV, pays what free idle
    /// collateral allows now and queues the rest as a ticket. Queued tickets
    /// are paid automatically by every transaction that brings collateral in
    /// (`drain_queue`, #277), pro rata within the `QUEUE_WINDOW` head
    /// window. Returns `(paid_now, ticket_id)`, `ticket_id` 0 when nothing
    /// was queued.
    pub fn request_withdraw(env: Env, owner: Address, shares: i128) -> Result<(i128, u64), Error> {
        Self::gate(&env, Op::RequestWithdraw)?;
        if Self::epoch_pricing(&env) {
            return Err(Error::EpochPricingActive);
        }
        let global = Self::load_global(&env)?;
        owner.require_auth();
        if shares <= 0 {
            return Err(Error::InvalidAmount);
        }
        if Self::shares_of(env.clone(), owner.clone()) < shares {
            return Err(Error::InsufficientShares);
        }
        Self::check_holding(&env, &owner)?;
        Self::assert_marks_fresh(&env)?;
        let nav = Self::compute_nav(&env, &global)?;
        // Prices the burn from the bounded carried value; surfaces a
        // successor that reports more than it was sent (#496).
        Self::report_carried_cap(&env);
        let assets =
            assets_for_shares(shares, nav, Self::supply(&env)).ok_or(Error::InvalidAmount)?;
        if assets <= 0 {
            return Err(Error::InvalidAmount);
        }
        Self::burn_shares(&env, &owner, shares)?;
        let (paid_now, ticket_id) = Self::pay_or_queue(&env, &global, &owner, assets, shares)?;
        WithdrawRequested {
            owner,
            shares,
            assets,
            paid_now,
            ticket_id,
        }
        .publish(&env);
        Ok((paid_now, ticket_id))
    }

    /// Escrows `amount` of collateral for the epoch-priced path (#489,
    /// ADR 0005): the tokens move in now, but no shares are minted yet —
    /// `settle_deposit` mints them at the closing snapshot of the returned
    /// epoch (the current epoch + 1, i.e. the next `close_epoch` that
    /// starts it plus its own close: at least one full epoch away).
    /// Repeated calls in the same epoch merge into one pending deposit; a
    /// call that would straddle an already-priced epoch fails with
    /// `PendingNotSettled`. While the deposit is pending it is excluded from
    /// NAV (`PendingDepositTotal`) and is refundable via `cancel_deposit`.
    pub fn request_deposit(env: Env, from: Address, amount: i128) -> Result<u64, Error> {
        Self::gate(&env, Op::Deposit)?;
        Self::ensure_migration_allows_activity(&env)?;
        from.require_auth();
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        if amount < MIN_DEPOSIT {
            return Err(Error::DepositTooSmall);
        }
        let global = Self::load_global(&env)?;
        let target = Self::current_epoch(&env) + 1;
        token::TokenClient::new(&env, &global.collateral).transfer(
            &from,
            env.current_contract_address(),
            &amount,
        );
        let key = DataKey::PendingDeposit(from.clone());
        let mut p: PendingDeposit = env
            .storage()
            .persistent()
            .get(&key)
            .unwrap_or(PendingDeposit {
                owner: from.clone(),
                amount: 0,
                epoch: target,
            });
        if p.amount > 0 && p.epoch != target {
            return Err(Error::PendingNotSettled);
        }
        p.amount = p.amount.checked_add(amount).ok_or(Error::InvalidAmount)?;
        p.epoch = target;
        Self::put_persistent(&env, &key, &p);
        let total: i128 = env
            .storage()
            .instance()
            .get(&DataKey::PendingDepositTotal)
            .unwrap_or(0);
        env.storage().instance().set(
            &DataKey::PendingDepositTotal,
            &total.checked_add(amount).ok_or(Error::InvalidAmount)?,
        );
        DepositRequested {
            owner: from,
            amount,
            epoch: target,
        }
        .publish(&env);
        Ok(target)
    }

    /// Moves `shares` out of `owner`'s balance into escrow for the
    /// epoch-priced path (#489, ADR 0005). The shares stay in `TotalShares`
    /// (so the closing snapshot prices them with everyone else) but can no
    /// longer be transferred or spot-withdrawn. `settle_redeem` pays them at
    /// that snapshot; while the vault is paused `cancel_redeem` gives them
    /// back. Returns the settlement epoch (current + 1).
    pub fn request_redeem(env: Env, owner: Address, shares: i128) -> Result<u64, Error> {
        Self::gate(&env, Op::RequestWithdraw)?;
        Self::ensure_migration_allows_activity(&env)?;
        owner.require_auth();
        if shares <= 0 {
            return Err(Error::InvalidAmount);
        }
        Self::check_holding(&env, &owner)?;
        if Self::shares_of(env.clone(), owner.clone()) < shares {
            return Err(Error::InsufficientShares);
        }
        let target = Self::current_epoch(&env) + 1;
        let balance = Self::shares_of(env.clone(), owner.clone());
        Self::put_persistent(
            &env,
            &DataKey::Shares(owner.clone()),
            &(balance - shares),
        );
        let key = DataKey::PendingRedeem(owner.clone());
        let mut p: PendingRedeem = env
            .storage()
            .persistent()
            .get(&key)
            .unwrap_or(PendingRedeem {
                owner: owner.clone(),
                shares: 0,
                epoch: target,
            });
        if p.shares > 0 && p.epoch != target {
            return Err(Error::PendingNotSettled);
        }
        p.shares = p.shares.checked_add(shares).ok_or(Error::InvalidAmount)?;
        p.epoch = target;
        Self::put_persistent(&env, &key, &p);
        RedeemRequested {
            owner,
            shares,
            epoch: target,
        }
        .publish(&env);
        Ok(target)
    }

    /// Refunds a pending deposit: always before its epoch was priced, and
    /// while paused even after (an emergency exit for capital that never
    /// became shares, #489). Returns the refunded `amount`.
    pub fn cancel_deposit(env: Env, owner: Address) -> Result<i128, Error> {
        owner.require_auth();
        let key = DataKey::PendingDeposit(owner.clone());
        let pending: PendingDeposit = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::EpochNotClosed)?;
        // The target epoch's record may not exist yet (it is written by the
        // `close_epoch` that starts it): no record means not priced.
        let priced = env
            .storage()
            .instance()
            .get::<_, Epoch>(&DataKey::Epoch(pending.epoch))
            .map(|e| e.closed)
            .unwrap_or(false);
        if priced && !Self::mode_paused(&env) {
            return Err(Error::EpochNotClosed);
        }
        env.storage().persistent().remove(&key);
        let total: i128 = env
            .storage()
            .instance()
            .get(&DataKey::PendingDepositTotal)
            .unwrap_or(0);
        env.storage().instance().set(
            &DataKey::PendingDepositTotal,
            &total.saturating_sub(pending.amount).max(0),
        );
        let global = Self::load_global(&env)?;
        token::TokenClient::new(&env, &global.collateral).transfer(
            &env.current_contract_address(),
            &owner,
            &pending.amount,
        );
        DepositCancelled {
            owner,
            amount: pending.amount,
            epoch: pending.epoch,
        }
        .publish(&env);
        Ok(pending.amount)
    }

    /// Returns a pending redeem's escrowed shares to `owner`. Only while the
    /// vault is paused (which includes `Mode::Emergency`: an emergency can
    /// only be declared from `Paused`, #489) — otherwise the shares settle
    /// at their epoch's snapshot instead.
    pub fn cancel_redeem(env: Env, owner: Address) -> Result<i128, Error> {
        owner.require_auth();
        if !Self::mode_paused(&env) {
            return Err(Error::NotPaused);
        }
        let key = DataKey::PendingRedeem(owner.clone());
        let pending: PendingRedeem = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::EpochNotClosed)?;
        env.storage().persistent().remove(&key);
        let balance = Self::shares_of(env.clone(), owner.clone());
        Self::put_persistent(
            &env,
            &DataKey::Shares(owner.clone()),
            &(balance.checked_add(pending.shares).ok_or(Error::InvalidAmount)?),
        );
        RedeemCancelled {
            owner,
            shares: pending.shares,
            epoch: pending.epoch,
        }
        .publish(&env);
        Ok(pending.shares)
    }

    /// Retires the spot-priced `deposit`/`request_withdraw` paths: from now
    /// on only `request_deposit`/`request_redeem` and their epoch settlement
    /// move value in and out (#489). Admin-only and irreversible — it only
    /// ever removes a capability.
    pub fn enable_epoch_pricing(env: Env) -> Result<(), Error> {
        Self::require_admin(&env)?;
        env.storage().instance().set(&DataKey::EpochPricing, &true);
        Ok(())
    }

    /// Closes the current epoch at the permissionless boundary and opens the
    /// next epoch. The NAV is snapshotted once and reused for every request
    /// in the epoch.
    pub fn close_epoch(env: Env) -> Result<u64, Error> {
        let current: u64 = env
            .storage()
            .instance()
            .get(&DataKey::CurrentEpoch)
            .unwrap_or(0);
        let mut epoch: Epoch = Self::load_epoch(&env, current).ok_or(Error::EpochNotReady)?;
        if epoch.closed {
            return Ok(current);
        }
        let now = env.ledger().timestamp();
        if now < epoch.starts_at + EPOCH_SECS {
            return Err(Error::EpochNotReady);
        }
        // The snapshot prices every request queued for this epoch, so a
        // stale mark must not be able to set it (#489).
        Self::assert_marks_fresh(&env)?;
        let global = Self::load_global(&env)?;
        let nav = Self::compute_nav(&env, &global)?;
        let supply = Self::supply(&env);
        epoch.nav = nav;
        epoch.supply = supply;
        epoch.closed = true;
        Self::save_epoch(&env, &epoch);

        let next = current + 1;
        env.storage().instance().set(&DataKey::CurrentEpoch, &next);
        Self::save_epoch(
            &env,
            &Epoch {
                id: next,
                starts_at: now,
                nav: 0,
                supply: 0,
                closed: false,
            },
        );
        EpochClosed {
            id: current,
            nav,
            supply,
            starts_at: epoch.starts_at,
            closed_at: now,
        }
        .publish(&env);
        Ok(current)
    }

    /// Mints the pending deposit at its epoch's closing snapshot `(nav,
    /// supply)`, so every deposit queued for that epoch gets the same price
    /// regardless of settlement order (#489). Requires the target epoch to
    /// have closed; returns the shares minted.
    pub fn settle_deposit(env: Env, owner: Address) -> Result<i128, Error> {
        Self::gate(&env, Op::ClaimWithdraw)?;
        let pending: PendingDeposit = env
            .storage()
            .persistent()
            .get(&DataKey::PendingDeposit(owner.clone()))
            .ok_or(Error::EpochNotClosed)?;
        Self::extend_epoch_ttl(&env, pending.epoch);
        let epoch: Epoch = Self::load_epoch(&env, pending.epoch).ok_or(Error::EpochNotClosed)?;
        if !epoch.closed {
            return Err(Error::EpochNotClosed);
        }
        env.storage()
            .persistent()
            .remove(&DataKey::PendingDeposit(owner.clone()));
        let shares = Self::mint_at(&env, &owner, pending.amount, epoch.nav, epoch.supply)?;
        let total: i128 = env
            .storage()
            .instance()
            .get(&DataKey::PendingDepositTotal)
            .unwrap_or(0);
        env.storage().instance().set(
            &DataKey::PendingDepositTotal,
            &total.saturating_sub(pending.amount).max(0),
        );
        DepositSettled {
            owner,
            amount: pending.amount,
            shares,
            nav: epoch.nav,
            epoch: pending.epoch,
        }
        .publish(&env);
        Ok(shares)
    }

    /// Pays the pending redeem at its epoch's closing snapshot `(nav,
    /// supply)`: `min(assets, free)` now, the rest queued as a normal
    /// `WithdrawTicket` (#489). The escrowed shares leave `TotalShares`
    /// here — they were already out of the owner's balance, so nothing is
    /// burned twice. Returns the amount paid immediately.
    pub fn settle_redeem(env: Env, owner: Address) -> Result<i128, Error> {
        Self::gate(&env, Op::ClaimWithdraw)?;
        let pending: PendingRedeem = env
            .storage()
            .persistent()
            .get(&DataKey::PendingRedeem(owner.clone()))
            .ok_or(Error::EpochNotClosed)?;
        Self::extend_epoch_ttl(&env, pending.epoch);
        let epoch: Epoch = Self::load_epoch(&env, pending.epoch).ok_or(Error::EpochNotClosed)?;
        if !epoch.closed {
            return Err(Error::EpochNotClosed);
        }
        env.storage()
            .persistent()
            .remove(&DataKey::PendingRedeem(owner.clone()));
        let global = Self::load_global(&env)?;
        let assets = assets_for_shares(pending.shares, epoch.nav, epoch.supply)
            .ok_or(Error::InvalidAmount)?;
        let supply = Self::supply(&env);
        env.storage().instance().set(
            &DataKey::TotalShares,
            &supply
                .checked_sub(pending.shares)
                .ok_or(Error::InvalidAmount)?,
        );
        let (paid_now, ticket_id) =
            Self::pay_or_queue(&env, &global, &owner, assets, pending.shares)?;
        RedeemSettled {
            owner,
            shares: pending.shares,
            assets,
            paid_now,
            ticket_id,
            epoch: pending.epoch,
        }
        .publish(&env);
        Ok(paid_now)
    }

    pub fn epoch(env: Env, id: u64) -> Option<Epoch> {
        Self::load_epoch(&env, id)
    }

    /// Moves up to `min(max, MAX_EPOCH_MIGRATE_BATCH)` epoch records from
    /// instance storage into persistent storage, oldest first. Permissionless:
    /// it only relocates records and never changes their content. Returns how
    /// many records still need moving (0 once the migration is complete).
    pub fn migrate_epochs(env: Env, max: u32) -> Result<u32, Error> {
        if Self::epochs_migrated(&env) {
            return Ok(0);
        }
        let limit = max.min(MAX_EPOCH_MIGRATE_BATCH);
        let inst = env.storage().instance();
        let current: u64 = inst.get(&DataKey::CurrentEpoch).unwrap_or(0);
        let mut cursor: u64 = inst.get(&DataKey::EpochMigrationCursor).unwrap_or(0);
        let start = cursor;
        let mut moved = 0u32;
        while cursor <= current && moved < limit {
            let key = DataKey::Epoch(cursor);
            if let Some(e) = inst.get::<_, Epoch>(&key) {
                if !env.storage().persistent().has(&key) {
                    Self::put_persistent(&env, &key, &e);
                }
                inst.remove(&key);
            }
            cursor += 1;
            moved += 1;
        }
        let remaining = current.saturating_add(1).saturating_sub(cursor);
        if remaining == 0 {
            inst.remove(&DataKey::EpochMigrationCursor);
            inst.set(&DataKey::EpochsMigrated, &true);
        } else {
            inst.set(&DataKey::EpochMigrationCursor, &cursor);
        }
        EpochsMigrated {
            from: start,
            to: cursor,
            remaining,
        }
        .publish(&env);
        Ok(remaining as u32)
    }

    /// `(cursor, current_epoch)`: the next epoch id that may still live in
    /// instance storage (past the end once migration finished) and the epoch
    /// `close_epoch` will close next.
    pub fn epoch_migration_status(env: Env) -> (u64, u64) {
        let current: u64 = env
            .storage()
            .instance()
            .get(&DataKey::CurrentEpoch)
            .unwrap_or(0);
        let cursor: u64 = if Self::epochs_migrated(&env) {
            current.saturating_add(1)
        } else {
            env.storage()
                .instance()
                .get(&DataKey::EpochMigrationCursor)
                .unwrap_or(0)
        };
        (cursor, current)
    }

    pub fn pending_deposit(env: Env, owner: Address) -> Option<PendingDeposit> {
        env.storage()
            .persistent()
            .get(&DataKey::PendingDeposit(owner))
    }

    pub fn pending_redeem(env: Env, owner: Address) -> Option<PendingRedeem> {
        env.storage()
            .persistent()
            .get(&DataKey::PendingRedeem(owner))
    }

    /// Pays the ticket at the head of the queue as far as idle collateral
    /// allows. Permissionless: the money always goes to the ticket's owner.
    /// Only the head ticket can be paid (`NothingToPay` for later ones).
    // Pays the ticket at the head of the queue as far as idle collateral
    // allows. Permissionless: the money always goes to the ticket's owner.
    // Only the head ticket can be paid (`NothingToPay` for later ones).
    /// Permissionless wrapper around the queue drain (`drain_queue`):
    /// pays queued tickets from idle collateral, pro rata across the
    /// `QUEUE_WINDOW` head window, reading at most `MAX_QUEUE_STEPS` ids.
    /// The money always goes to each ticket's owner. `ticket_id` must name
    /// a live ticket (`TicketNotFound`); returns the total paid across all
    /// tickets, or `NothingToPay` when the drain made no progress.
    ///
    /// A call that only moved the head past a run of holes pays nothing but
    /// returns `Ok(0)`: failing would revert the head move and let a long
    /// run of cancelled tickets stall `claim_withdraw` forever.
    pub fn claim_withdraw(env: Env, ticket_id: u64) -> Result<i128, Error> {
        Self::gate(&env, Op::ClaimWithdraw)?;
        let global = Self::load_global(&env)?;
        if !env.storage().persistent().has(&DataKey::Ticket(ticket_id)) {
            return Err(Error::TicketNotFound);
        }
        let head_before = Self::queue_head(&env);
        let paid = Self::drain_queue(&env, &global, MAX_QUEUE_STEPS);
        if paid <= 0 && Self::queue_head(&env) == head_before {
            return Err(Error::NothingToPay);
        }
        Ok(paid)
    }

    /// Cancels `ticket_id` and re-mints shares for what it is still owed.
    ///
    /// Shares minted = `min(shares_for_deposit(remaining, nav, supply),
    /// floor(shares_burned * remaining / assets_at_request))`: after a NAV
    /// loss the owner cannot get back more shares than were burned for the
    /// same assets; after a gain they get fewer shares at the higher NAV.
    /// Either way request-then-cancel never profits at the expense of other
    /// shareholders. The reservation is released *before* NAV is read,
    /// because NAV subtracts `QueueReserved`.
    pub fn cancel_withdraw(env: Env, owner: Address, ticket_id: u64) -> Result<i128, Error> {
        Self::gate(&env, Op::RequestWithdraw)?;
        owner.require_auth();
        let global = Self::load_global(&env)?;
        let key = DataKey::Ticket(ticket_id);
        let ticket: WithdrawTicket = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::TicketNotFound)?;
        if ticket.owner != owner {
            return Err(Error::Unauthorized);
        }
        let meta: TicketMeta = env
            .storage()
            .persistent()
            .get(&DataKey::TicketMeta(ticket_id))
            .ok_or(Error::TicketNotCancellable)?;
        if env.ledger().timestamp() < ticket.created_at.saturating_add(MIN_CANCEL_DELAY) {
            return Err(Error::CancelTooEarly);
        }
        let remaining = ticket.remaining;
        // 1. Release the reservation, so NAV is not reduced by it twice.
        let reserved = Self::reserved(&env)
            .checked_sub(remaining)
            .ok_or(Error::InvalidAmount)?
            .max(0);
        env.storage()
            .instance()
            .set(&DataKey::QueueReserved, &reserved);
        env.storage().persistent().remove(&key);
        env.storage()
            .persistent()
            .remove(&DataKey::TicketMeta(ticket_id));
        // 2. Price the re-mint at the NAV without the reservation, capped at
        //    the request's own burn rate.
        let nav = Self::compute_nav(&env, &global)?;
        let supply = Self::supply(&env);
        let at_nav = shares_for_deposit(remaining, nav, supply).ok_or(Error::InvalidAmount)?;
        let capped =
            price_math::mul_div_floor(meta.shares_burned, remaining, meta.assets_at_request)
                .ok_or(Error::InvalidAmount)?;
        let shares = Self::credit_shares(&env, &owner, at_nav.min(capped))?;
        // 3. Repair the head if this was it.
        if ticket_id == Self::queue_head(&env) {
            Self::advance_head(&env, MAX_QUEUE_STEPS);
        }
        WithdrawCancelled {
            ticket_id,
            owner,
            assets: remaining,
            shares,
        }
        .publish(&env);
        Ok(shares)
    }

    /// Moves `ticket_id` (and its cancellation right) from `from` to `to`.
    pub fn transfer_ticket(
        env: Env,
        from: Address,
        to: Address,
        ticket_id: u64,
    ) -> Result<(), Error> {
        from.require_auth();
        let key = DataKey::Ticket(ticket_id);
        let mut ticket: WithdrawTicket = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::TicketNotFound)?;
        if ticket.owner != from {
            return Err(Error::Unauthorized);
        }
        ticket.owner = to.clone();
        Self::put_persistent(&env, &key, &ticket);
        if env
            .storage()
            .persistent()
            .has(&DataKey::TicketMeta(ticket_id))
        {
            Self::bump_persistent(&env, &DataKey::TicketMeta(ticket_id));
        }
        TicketTransferred {
            ticket_id,
            from,
            to,
        }
        .publish(&env);
        Ok(())
    }

    /// Live tickets with ids in `[start, start + limit)` (`limit` capped at
    /// `MAX_QUEUE_PAGE`), in queue order. Holes are skipped, so a page can
    /// hold fewer than `limit` rows; continue from `start + limit`.
    pub fn queue_page(env: Env, start: u64, limit: u32) -> Vec<QueueEntry> {
        let mut out = Vec::new(&env);
        let from = start.max(Self::queue_head(&env));
        let to = from
            .saturating_add(limit.min(MAX_QUEUE_PAGE) as u64)
            .min(Self::queue_tail(&env));
        for ticket_id in from..to {
            if let Some(ticket) = env
                .storage()
                .persistent()
                .get::<_, WithdrawTicket>(&DataKey::Ticket(ticket_id))
            {
                out.push_back(QueueEntry { ticket_id, ticket });
            }
        }
        out
    }

    /// Position of `ticket_id` in the queue, or `None` if it is not live.
    /// Walks at most `MAX_POSITION_SCAN` ids ahead of it (`truncated`
    /// otherwise).
    pub fn queue_position(env: Env, ticket_id: u64) -> Option<QueuePosition> {
        let head = Self::queue_head(&env);
        if !env.storage().persistent().has(&DataKey::Ticket(ticket_id)) || ticket_id < head {
            return None;
        }
        let scan_end = ticket_id.min(head.saturating_add(MAX_POSITION_SCAN));
        let mut index: u32 = 0;
        let mut owed_ahead: i128 = 0;
        for id in head..scan_end {
            if let Some(t) = env
                .storage()
                .persistent()
                .get::<_, WithdrawTicket>(&DataKey::Ticket(id))
            {
                index = index.saturating_add(1);
                owed_ahead = owed_ahead.saturating_add(t.remaining);
            }
        }
        Some(QueuePosition {
            index,
            owed_ahead,
            in_window: ticket_id < head.saturating_add(QUEUE_WINDOW),
            truncated: scan_end < ticket_id,
        })
    }

    /// Rough unlock time for `ticket_id`: now if the collateral already
    /// held for the queue covers it; otherwise the close time of the open
    /// market whose settlement (floor value, in close-time order) first
    /// covers `owed_ahead + remaining`. `None` if the ticket is not live or
    /// the open markets cannot cover it. An estimate only: it ignores new
    /// deposits, trading and market resolution delays.
    pub fn estimated_unlock(env: Env, ticket_id: u64) -> Option<u64> {
        let ticket: WithdrawTicket = env
            .storage()
            .persistent()
            .get(&DataKey::Ticket(ticket_id))?;
        let pos = Self::queue_position(env.clone(), ticket_id)?;
        let need = pos.owed_ahead.saturating_add(ticket.remaining);
        let global = Self::load_global(&env).ok()?;
        let mut covered = Self::idle(&env, &global).min(Self::reserved(&env)).max(0);
        if covered >= need {
            return Some(env.ledger().timestamp());
        }
        // At most MAX_OPEN_MARKETS entries: (close_time, floor value).
        let mut markets: Vec<(u64, i128)> = Vec::new(&env);
        for i in 0..Self::open_count(&env) {
            let entry: OpenMarket = env.storage().persistent().get(&DataKey::OpenMarketAt(i))?;
            let market = core_call(
                MarketCoreClient::new(&env, &entry.core).try_get_market(&entry.market_id),
            )
            .ok()?;
            let (floor, _, _) = Self::holdings_value(&env, &entry.core, entry.market_id).ok()?;
            // Insertion sort by close time (n <= MAX_OPEN_MARKETS).
            let mut at = markets.len();
            while at > 0 && markets.get_unchecked(at - 1).0 > market.close_time {
                at -= 1;
            }
            markets.insert(at, (market.close_time, floor));
        }
        for (close_time, floor) in markets.iter() {
            covered = covered.saturating_add(floor);
            if covered >= need {
                return Some(close_time);
            }
        }
        None
    }

    /// While paused only: burns `shares` for their pro-rata part of the free
    /// idle collateral, without reading market-core (for when it is the
    /// thing that broke). The owner forfeits their part of open positions,
    /// which stays with the remaining shareholders.
    pub fn emergency_withdraw(env: Env, owner: Address, shares: i128) -> Result<i128, Error> {
        Self::gate(&env, Op::EmergencyWithdraw)?;
        let global = Self::load_global(&env)?;
        owner.require_auth();
        if shares <= 0 {
            return Err(Error::InvalidAmount);
        }
        let free = Self::idle(&env, &global)
            .saturating_sub(Self::reserved(&env))
            .max(0);
        let amount = price_math::mul_div_floor(
            shares,
            free,
            Self::supply(&env)
                .checked_add(VIRTUAL_SHARES)
                .ok_or(Error::InvalidAmount)?,
        )
        .ok_or(Error::InvalidAmount)?;
        Self::burn_shares(&env, &owner, shares)?;
        if amount > 0 {
            token::TokenClient::new(&env, &global.collateral).transfer(
                &env.current_contract_address(),
                &owner,
                &amount,
            );
        }
        EmergencyWithdrawn {
            owner,
            shares,
            amount,
        }
        .publish(&env);
        Ok(amount)
    }

    // ----- trace-gated policy -------------------------------------------------

    pub fn trace_policy(env: Env) -> TracePolicyConfig {
        Self::load_trace_policy_config(&env)
    }

    /// The reasoning registry traced trades are consumed against (#503), so
    /// a caller such as the router can check it publishes to the same one.
    pub fn trace_registry(env: Env) -> Option<Address> {
        Self::get_registry(&env)
    }

    pub fn propose_trace_policy(
        env: Env,
        policy: TracePolicy,
        max_trace_age_ledgers: u32,
        registry: Option<Address>,
    ) -> Result<(), Error> {
        Self::require_admin(&env)?;
        if env.storage().instance().has(&DataKey::PendingTracePolicy) {
            return Err(Error::TracePolicyPending);
        }
        let old = Self::load_trace_policy_config(&env);
        let old_registry = env
            .storage()
            .instance()
            .get::<_, Address>(&DataKey::Registry);
        let new = TracePolicyConfig {
            policy,
            max_trace_age_ledgers,
        };
        let tightening = Self::is_trace_policy_tightening(&old, &new, &old_registry, &registry);
        if tightening {
            env.storage().instance().set(&DataKey::TracePolicy, &new);
            match registry {
                Some(r) => env.storage().instance().set(&DataKey::Registry, &r),
                None => env.storage().instance().remove(&DataKey::Registry),
            }
            return Ok(());
        }
        let executable_at = Self::unlock_time(&env)?;
        let pending = PendingTracePolicy {
            config: new,
            registry,
            proposed_at: env.ledger().timestamp(),
            executable_at,
        };
        env.storage()
            .instance()
            .set(&DataKey::PendingTracePolicy, &pending);
        Ok(())
    }

    pub fn execute_trace_policy(env: Env) -> Result<(), Error> {
        let pending: PendingTracePolicy = env
            .storage()
            .instance()
            .get(&DataKey::PendingTracePolicy)
            .ok_or(Error::TracePolicyNotPending)?;
        if env.ledger().timestamp() < pending.executable_at {
            return Err(Error::TraceTimelockActive);
        }
        env.storage()
            .instance()
            .remove(&DataKey::PendingTracePolicy);
        env.storage()
            .instance()
            .set(&DataKey::TracePolicy, &pending.config);
        match pending.registry {
            Some(r) => env.storage().instance().set(&DataKey::Registry, &r),
            None => env.storage().instance().remove(&DataKey::Registry),
        }
        Ok(())
    }

    pub fn cancel_trace_policy(env: Env) -> Result<(), Error> {
        Self::require_admin(&env)?;
        if !env.storage().instance().has(&DataKey::PendingTracePolicy) {
            return Err(Error::TracePolicyNotPending);
        }
        env.storage()
            .instance()
            .remove(&DataKey::PendingTracePolicy);
        Ok(())
    }

    // ----- agent-driven trading --------------------------------------------
    // An agent never touches market-core directly with treasury funds: it
    // asks the treasury to do so, the treasury checks its own on-chain caps,
    // then calls market-core itself as the trader/creator. This is the only
    // path that moves treasury capital, so the caps below are real limits on
    // what the automated agents can deploy, not just off-chain bookkeeping.

    /// Creates and seeds a market using treasury capital (`ROLE_CREATE`).
    /// The treasury becomes the market's creator/LP. `initial_yes_bps` must
    /// lie within the price policy's `[min_sell, max_buy]` band, so the
    /// treasury never seeds a market whose creator side is near worthless.
    #[allow(clippy::too_many_arguments)]
    pub fn agent_create_market(
        env: Env,
        agent: Address,
        question_hash: BytesN<32>,
        resolution_hash: BytesN<32>,
        meta_uri: String,
        category: Category,
        close_time: u64,
        seed_amount: i128,
        initial_yes_bps: u32,
    ) -> Result<u64, Error> {
        Self::gate(&env, Op::AgentOpen)?;
        if Self::load_trace_policy_config(&env).policy == TracePolicy::Required {
            return Err(Error::TraceRequired);
        }
        let global = Self::load_global(&env)?;
        let policy = Self::require_agent(&env, &agent, ROLE_CREATE)?;
        if seed_amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let creation_policy = Self::load_creation_policy(&env)?;
        if seed_amount > creation_policy.max_seed {
            return Err(Error::SeedCapExceeded);
        }
        let now = env.ledger().timestamp();
        let horizon = close_time.checked_sub(now).ok_or(Error::CloseTimeTooSoon)?;
        if horizon < creation_policy.min_close_horizon {
            return Err(Error::CloseTimeTooSoon);
        }
        if horizon > creation_policy.max_close_horizon {
            return Err(Error::CloseTimeTooFar);
        }
        if (Self::category_bit(&category) & creation_policy.allowed_categories) == 0 {
            return Err(Error::CategoryNotAllowed);
        }
        let prices = Self::load_price_policy(&env);
        if initial_yes_bps < prices.min_sell_price_bps || initial_yes_bps > prices.max_buy_price_bps
        {
            return Err(Error::PriceOutOfBand);
        }
        Self::record_creation(&env, &creation_policy)?;
        // #366: one spendability gate — recalls `seed + QueueReserved − idle`
        // from Blend when short, then refuses only if it truly cannot cover
        // both the seed and the queue reservation.
        Self::ensure_spendable(&env, &global, seed_amount)?;

        let treasury_addr = env.current_contract_address();
        Self::authorize_token_pull(&env, &global, &treasury_addr, seed_amount);
        let market_id = core_call(
            MarketCoreClient::new(&env, &global.market_core).try_create_market(
                &treasury_addr,
                &question_hash,
                &resolution_hash,
                &meta_uri,
                &category,
                &close_time,
                &seed_amount,
                &initial_yes_bps,
            ),
        )?;
        Self::reserve_capacity(&env, &global, &agent, &policy, market_id, seed_amount)?;
        Self::reserve_net(&env, &global, market_id, seed_amount)?;
        Self::record_cost(&env, &global.market_core, market_id, seed_amount)?;
        Ok(market_id)
    }

    /// Like [`Treasury::agent_create_market`], but reveals the resolution rule
    /// in the same transaction (#64). The market is created with the commitment
    /// derived from `spec_v2` itself, so the follow-up reveal necessarily
    /// matches and the market can never be left unresolvable. `resolver` is the
    /// deployed resolver contract; it must be configured for this treasury's
    /// market-core.
    ///
    /// The router cannot serve this path: seeding pulls collateral from the
    /// treasury contract (not the end user) via a contract self-authorization,
    /// which only this contract can perform — a stateless router between the
    /// agent and market-core would not be authorized on the token.
    #[allow(clippy::too_many_arguments)]
    pub fn agent_create_market_and_reveal(
        env: Env,
        agent: Address,
        resolver: Address,
        question_hash: BytesN<32>,
        meta_uri: String,
        category: Category,
        close_time: u64,
        seed_amount: i128,
        initial_yes_bps: u32,
        spec_v2: ResolutionSpecV2,
    ) -> Result<u64, Error> {
        Self::gate(&env, Op::AgentOpen)?;
        if Self::load_trace_policy_config(&env).policy == TracePolicy::Required {
            return Err(Error::TraceRequired);
        }
        let global = Self::load_global(&env)?;
        let live = Self::live_resolver(&env, &global)?;
        if resolver != live {
            return Err(Error::InvalidResolution);
        }
        let resolution_hash = Self::resolve_commitment(&env, &global, &spec_v2)?;
        let market_id = Self::agent_create_market(
            env.clone(),
            agent.clone(),
            question_hash,
            resolution_hash.clone(),
            meta_uri,
            category,
            close_time,
            seed_amount,
            initial_yes_bps,
        )?;
        ResolverClient::new(&env, &live).register_spec_v2(&market_id, &spec_v2);
        Self::assert_rule_kind(&env, &live, market_id, &spec_v2)?;
        Ok(market_id)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn agent_create_market_reveal_v2(
        env: Env,
        agent: Address,
        question_hash: BytesN<32>,
        meta_uri: String,
        category: Category,
        close_time: u64,
        seed_amount: i128,
        initial_yes_bps: u32,
        spec_v2: ResolutionSpecV2,
    ) -> Result<u64, Error> {
        Self::gate(&env, Op::AgentOpen)?;
        let global = Self::load_global(&env)?;
        let resolver = Self::live_resolver(&env, &global)?;
        let resolution_hash = Self::resolve_commitment(&env, &global, &spec_v2)?;
        let market_id = Self::agent_create_market(
            env.clone(),
            agent,
            question_hash,
            resolution_hash.clone(),
            meta_uri,
            category,
            close_time,
            seed_amount,
            initial_yes_bps,
        )?;
        ResolverClient::new(&env, &resolver).register_spec_v2(&market_id, &spec_v2);
        Self::assert_rule_kind(&env, &resolver, market_id, &spec_v2)?;
        Ok(market_id)
    }

    /// Buys `outcome` shares in an existing market using treasury capital
    /// (`ROLE_TRADE`). Price-checked, see `do_agent_buy`.
    pub fn agent_buy(
        env: Env,
        agent: Address,
        market_id: u64,
        outcome: Outcome,
        collateral_in: i128,
        min_shares_out: i128,
    ) -> Result<i128, Error> {
        if Self::load_trace_policy_config(&env).policy == TracePolicy::Required {
            return Err(Error::TraceRequired);
        }
        Self::do_agent_buy(
            env,
            agent,
            market_id,
            outcome,
            collateral_in,
            min_shares_out,
            None,
        )
    }

    /// `agent_buy` with a per-share limit price (`limit_price_bps`, 0 = none)
    /// and a deadline (unix seconds, network time). market-core's `buy_v2`
    /// enforces both; an expired or out-of-limit trade reverts the whole
    /// invocation, so the treasury's caps are never consumed by a reverted
    /// trade.
    #[allow(clippy::too_many_arguments)]
    pub fn agent_buy_v2(
        env: Env,
        agent: Address,
        market_id: u64,
        outcome: Outcome,
        collateral_in: i128,
        min_shares_out: i128,
        limit_price_bps: u32,
        deadline: u64,
    ) -> Result<i128, Error> {
        if Self::load_trace_policy_config(&env).policy == TracePolicy::Required {
            return Err(Error::TraceRequired);
        }
        Self::do_agent_buy(
            env,
            agent,
            market_id,
            outcome,
            collateral_in,
            min_shares_out,
            Some((limit_price_bps, deadline)),
        )
    }

    /// Sells `outcome` shares back into the pool for exactly
    /// `collateral_out` (`ROLE_TRADE`). This returns capital to the treasury
    /// (market-core pays out of its own balance), so it is not capped and
    /// does not need the nested-transfer pre-authorization that buying does.
    /// It frees net headroom (`collateral_out` is recorded) but never
    /// lifetime headroom. Price-checked, see `do_agent_sell`.
    pub fn agent_sell(
        env: Env,
        agent: Address,
        market_id: u64,
        outcome: Outcome,
        collateral_out: i128,
        max_shares_in: i128,
    ) -> Result<i128, Error> {
        if Self::load_trace_policy_config(&env).policy == TracePolicy::Required {
            return Err(Error::TraceRequired);
        }
        Self::do_agent_sell(
            env,
            agent,
            market_id,
            outcome,
            collateral_out,
            max_shares_in,
            None,
        )
    }

    /// `agent_sell` with a per-share limit price (`limit_price_bps`, 0 = no
    /// limit) and a deadline (unix seconds, network time), both enforced by
    /// market-core's `sell_v2`.
    #[allow(clippy::too_many_arguments)]
    pub fn agent_sell_v2(
        env: Env,
        agent: Address,
        market_id: u64,
        outcome: Outcome,
        collateral_out: i128,
        max_shares_in: i128,
        limit_price_bps: u32,
        deadline: u64,
    ) -> Result<i128, Error> {
        if Self::load_trace_policy_config(&env).policy == TracePolicy::Required {
            return Err(Error::TraceRequired);
        }
        Self::do_agent_sell(
            env,
            agent,
            market_id,
            outcome,
            collateral_out,
            max_shares_in,
            Some((limit_price_bps, deadline)),
        )
    }

    /// Marks a market's exposure as exited (`ROLE_SETTLE`). Pure bookkeeping
    /// (see `MarketExposure`) for the future exposure dashboard; it does not
    /// move funds or free either the cumulative per-market cap or net
    /// headroom.
    pub fn close_trade(env: Env, agent: Address, market_id: u64) -> Result<i128, Error> {
        Self::gate(&env, Op::AgentReduce)?;
        let global = Self::load_global(&env)?;
        Self::require_agent(&env, &agent, ROLE_SETTLE)?;
        let core = global.market_core;
        let mut exposure = Self::market_exposure(&env, &core, market_id);
        if !exposure.open {
            return Err(Error::MarketNotOpen);
        }
        exposure.open = false;
        let amount = exposure.amount;
        Self::save_market(&env, &core, market_id, &exposure);
        PositionClosed { market_id, amount }.publish(&env);
        Ok(amount)
    }

    /// Buys with a prior decision-bearing trace consumed atomically.
    #[allow(clippy::too_many_arguments)]
    pub fn agent_buy_traced(
        env: Env,
        agent: Address,
        market_id: u64,
        outcome: Outcome,
        collateral_in: i128,
        min_shares_out: i128,
        limit_price_bps: u32,
        deadline: u64,
        trace_id: u64,
    ) -> Result<i128, Error> {
        let cfg = Self::load_trace_policy_config(&env);
        if cfg.policy == TracePolicy::Off {
            // traced entrypoint still validates/consumes when registry configured
        }
        let action = TraceAction::Buy;
        let decision_hash = Self::decision_hash_buy(
            &env,
            market_id,
            &outcome,
            collateral_in,
            min_shares_out,
            limit_price_bps,
            deadline,
        );
        Self::consume_trace_for_action(&env, &agent, market_id, &action, trace_id, decision_hash)?;
        Self::do_agent_buy(
            env,
            agent,
            market_id,
            outcome,
            collateral_in,
            min_shares_out,
            Some((limit_price_bps, deadline)),
        )
    }

    /// Sells with a prior decision-bearing trace consumed atomically.
    #[allow(clippy::too_many_arguments)]
    pub fn agent_sell_traced(
        env: Env,
        agent: Address,
        market_id: u64,
        outcome: Outcome,
        collateral_out: i128,
        max_shares_in: i128,
        limit_price_bps: u32,
        deadline: u64,
        trace_id: u64,
    ) -> Result<i128, Error> {
        let action = TraceAction::Sell;
        let decision_hash = Self::decision_hash_sell(
            &env,
            market_id,
            &outcome,
            collateral_out,
            max_shares_in,
            limit_price_bps,
            deadline,
        );
        Self::consume_trace_for_action(&env, &agent, market_id, &action, trace_id, decision_hash)?;
        Self::do_agent_sell(
            env,
            agent,
            market_id,
            outcome,
            collateral_out,
            max_shares_in,
            Some((limit_price_bps, deadline)),
        )
    }

    /// Redeems the treasury's position in a resolved/voided market
    /// (`ROLE_SETTLE`).
    pub fn redeem(env: Env, agent: Address, market_id: u64) -> Result<i128, Error> {
        Self::gate(&env, Op::AgentSettle)?;
        let global = Self::load_global(&env)?;
        Self::require_agent(&env, &agent, ROLE_SETTLE)?;
        Self::settle_market_redeem(&env, &global.market_core, market_id)
    }

    /// Claims the LP pool remainder for a market the treasury created
    /// (`ROLE_SETTLE`).
    pub fn claim_pool_remainder(env: Env, agent: Address, market_id: u64) -> Result<i128, Error> {
        Self::gate(&env, Op::AgentSettle)?;
        let global = Self::load_global(&env)?;
        Self::require_agent(&env, &agent, ROLE_SETTLE)?;
        Self::settle_claim(&env, &global.market_core, market_id)
    }

    /// `redeem` against a market-core this treasury was switched away from
    /// (see `execute_config`), so positions there are never stranded.
    pub fn legacy_redeem(
        env: Env,
        agent: Address,
        core: Address,
        market_id: u64,
    ) -> Result<i128, Error> {
        Self::gate(&env, Op::AgentSettle)?;
        Self::require_agent(&env, &agent, ROLE_SETTLE)?;
        Self::require_legacy(&env, &core)?;
        Self::settle_market_redeem(&env, &core, market_id)
    }

    /// `claim_pool_remainder` against a legacy market-core.
    pub fn legacy_claim_pool_remainder(
        env: Env,
        agent: Address,
        core: Address,
        market_id: u64,
    ) -> Result<i128, Error> {
        Self::gate(&env, Op::AgentSettle)?;
        Self::require_agent(&env, &agent, ROLE_SETTLE)?;
        Self::require_legacy(&env, &core)?;
        Self::settle_claim(&env, &core, market_id)
    }

    /// Redeems the treasury's positions in up to `MAX_BATCH` markets in one
    /// call (market-core issue #15), delegating to market-core's `redeem_many`.
    /// `market_ids` must be strictly ascending; markets that cannot be paid out
    /// right now are reported as skipped rather than aborting the batch. The
    /// single aggregated token transfer at the end amortizes fixed per-call
    /// costs, keeping the treasury inside the per-transaction resource limits
    /// even when it holds positions in many markets. (`ROLE_SETTLE`.)
    /// Maximum number of markets accepted per treasury batch settlement call (#356).
    pub fn max_batch(_env: Env) -> u32 {
        32
    }

    pub fn redeem_many(
        env: Env,
        agent: Address,
        market_ids: Vec<u64>,
    ) -> Result<BatchResult, Error> {
        Self::gate(&env, Op::AgentSettle)?;
        let global = Self::load_global(&env)?;
        Self::require_agent(&env, &agent, ROLE_SETTLE)?;
        if market_ids.len() > Self::max_batch(env.clone()) {
            return Err(Error::InvalidAmount);
        }
        let treasury_addr = env.current_contract_address();
        let result = MarketCoreClient::new(&env, &global.market_core)
            .redeem_many(&treasury_addr, &market_ids);
        Self::apply_batch_result(&env, &global.market_core, &result, true)?;
        Self::drain_after_proceeds(&env);
        Ok(result)
    }

    /// Claims the LP pool remainders of up to `max_batch()` treasury-created
    /// markets in one call, delegating to market-core's `claim_pool_remainders`
    /// (skips, never aborts on, markets the treasury did not create, markets
    /// not settled, or markets already claimed — see `redeem_many` for the
    /// batching rationale). (`ROLE_SETTLE`.)
    pub fn claim_pool_remainders(
        env: Env,
        agent: Address,
        market_ids: Vec<u64>,
    ) -> Result<BatchResult, Error> {
        Self::gate(&env, Op::AgentSettle)?;
        let global = Self::load_global(&env)?;
        Self::require_agent(&env, &agent, ROLE_SETTLE)?;
        if market_ids.len() > Self::max_batch(env.clone()) {
            return Err(Error::InvalidAmount);
        }
        let treasury_addr = env.current_contract_address();
        let result = MarketCoreClient::new(&env, &global.market_core)
            .claim_pool_remainders(&treasury_addr, &market_ids);
        Self::apply_batch_result(&env, &global.market_core, &result, false)?;
        Self::drain_after_proceeds(&env);
        Ok(result)
    }

    /// Claims the market's LP fee share for a market the treasury created
    /// (`ROLE_SETTLE`). The LP portion accrues separately on market-core
    /// (see its `claim_lp_fees`).
    pub fn agent_claim_lp_fees(env: Env, agent: Address, market_id: u64) -> Result<i128, Error> {
        Self::gate(&env, Op::AgentSettle)?;
        let global = Self::load_global(&env)?;
        Self::require_agent(&env, &agent, ROLE_SETTLE)?;
        let amount = core_call(
            MarketCoreClient::new(&env, &global.market_core).try_claim_lp_fees(&market_id),
        )?;
        if amount > 0 {
            Self::record_return(&env, &global.market_core, market_id, amount)?;
            Self::record_proceeds(&env, &global.market_core, market_id, amount)?;
        }
        Ok(amount)
    }

    /// Pulls accrued **protocol** fees from a configured market-core contract.
    ///
    /// Only the protocol's share of each market's fees: the LP portion accrues
    /// separately on market-core and belongs to the market's creator — for
    /// agent-created markets that is the treasury itself, via
    /// `agent_claim_lp_fees`. Fees raise NAV for every shareholder at the
    /// moment they arrive.
    pub fn collect_market_fees(env: Env, market_id: u64) -> Result<i128, Error> {
        Self::gate(&env, Op::PermissionlessSettle)?;
        Self::require_admin(&env)?;
        let global = Self::load_global(&env)?;
        let amount =
            core_call(MarketCoreClient::new(&env, &global.market_core).try_sweep_fees(&market_id))?;
        FeesCollected { market_id, amount }.publish(&env);
        Ok(amount)
    }

    // ----- settlement, PnL & risk controls ----------------------------------

    /// Permissionless settlement of a resolved or voided market's position and LP remainder.
    /// Operates even when the treasury is paused. Idempotent on retry.
    pub fn settle_market(
        env: Env,
        caller: Address,
        market_id: u64,
    ) -> Result<SettlementReport, Error> {
        Self::gate(&env, Op::PermissionlessSettle)?;
        caller.require_auth();
        let global = Self::load_global(&env)?;
        Self::settle_on(&env, caller, &global.market_core, market_id)
    }

    /// [`Treasury::settle_market`] against any known core (issue #320): the
    /// current one or a legacy core this treasury was switched away from.
    /// Restricted to known cores because it calls into `core`. A market that
    /// market-core already finalized (`RedemptionClosed`) has nothing left
    /// to collect: the share the sweep already paid this treasury is booked,
    /// its exposure is closed and its index entry removed (#351).
    pub fn settle_market_on(
        env: Env,
        caller: Address,
        core: Address,
        market_id: u64,
    ) -> Result<SettlementReport, Error> {
        Self::gate(&env, Op::PermissionlessSettle)?;
        caller.require_auth();
        let global = Self::load_global(&env)?;
        if core != global.market_core {
            Self::require_legacy(&env, &core)?;
        }
        Self::settle_on(&env, caller, &core, market_id)
    }

    fn settle_on(
        env: &Env,
        caller: Address,
        core: &Address,
        market_id: u64,
    ) -> Result<SettlementReport, Error> {
        let mut r = Self::load_realized(env, core, market_id);
        if r.settled {
            return Ok(SettlementReport {
                redeemed: 0,
                lp_claimed: 0,
                already_settled: true,
            });
        }
        let client = MarketCoreClient::new(env, core);
        let treasury_addr = env.current_contract_address();

        let redeemed = match client.try_redeem(&treasury_addr, &market_id) {
            Ok(Ok(p)) => p,
            Err(Ok(MarketCoreError::NothingToRedeem)) => 0,
            Err(Ok(MarketCoreError::RedemptionClosed)) => {
                let (redeemed, lp_claimed) = Self::settle_closed(env, core, market_id)?;
                return Ok(Self::finish_settlement(
                    env, caller, market_id, redeemed, lp_claimed,
                ));
            }
                Err(Ok(MarketCoreError::NotFinal)) => {
                    return Err(Error::MarketNotFinal);
                }
                Err(Ok(e)) => return Err(map_market_core_error(e)),
                Err(Err(_)) | Ok(Err(_)) => return Err(Error::MarketCoreCallFailed),
            };
        if redeemed > 0 {
            Self::record_return(env, core, market_id, redeemed)?;
            Self::record_proceeds(env, core, market_id, redeemed)?;
        }

        let m = core_call(client.try_get_market(&market_id))?;
        if matches!(m.status, MarketStatus::Open) {
            return Err(Error::MarketNotFinal);
        }
        let lp_claimed = if m.creator == treasury_addr && !m.lp_claimed {
            let p = match client.try_claim_pool_remainder(&market_id) {
                Ok(Ok(val)) => val,
                Err(Ok(MarketCoreError::AlreadyClaimed)) => 0,
                Err(Ok(MarketCoreError::NotFinal)) => {
                    return Err(Error::MarketNotFinal);
                }
                Err(Ok(e)) => return Err(map_market_core_error(e)),
            Err(Err(_)) | Ok(Err(_)) => return Err(Error::MarketCoreCallFailed),
            };
            if p > 0 {
                Self::record_return(env, core, market_id, p)?;
                Self::record_proceeds(env, core, market_id, p)?;
            }
            p
        } else {
            0
        };

        r.position_proceeds = r
            .position_proceeds
            .checked_add(redeemed)
            .ok_or(Error::InvalidAmount)?;
        r.lp_proceeds = r
            .lp_proceeds
            .checked_add(lp_claimed)
            .ok_or(Error::InvalidAmount)?;

        let pos = client.get_position(&market_id, &treasury_addr);
        let m_after = client.get_market(&market_id);
        let lp_settled = m_after.creator != treasury_addr || m_after.lp_claimed;
        if pos.yes == 0 && pos.no == 0 && lp_settled {
            r.settled = true;
            Self::close_market_exposure(env, core, market_id);
        }
        Self::save_realized(env, core, market_id, &r);
        Self::prune_if_settled(env, core, market_id)?;
        if r.settled {
            Self::realize_pnl(env, core, market_id)?;
        }
        Ok(Self::finish_settlement(
            env, caller, market_id, redeemed, lp_claimed,
        ))
    }

    fn finish_settlement(
        env: &Env,
        settled_by: Address,
        market_id: u64,
        redeemed: i128,
        lp_claimed: i128,
    ) -> SettlementReport {
        // Proceeds are in idle now: pay the withdrawal queue (#277).
        Self::drain_after_proceeds(env);
        MarketSettled {
            market_id,
            redeemed,
            lp_claimed,
            settled_by,
        }
        .publish(env);
        SettlementReport {
            redeemed,
            lp_claimed,
            already_settled: false,
        }
    }

    /// Settles up to `MAX_SWEEP_BATCH` indexed markets that `finalize_market`
    /// closed, freeing their slots (#351). Permissionless; call again while
    /// it returns `MAX_SWEEP_BATCH`.
    pub fn sweep_closed_markets(env: Env) -> Result<u32, Error> {
        let mut count = 0u32;
        let mut next = u64::MAX;
        for (entry, deadline) in Self::close_deadlines(&env)?.iter() {
            if deadline > 0 {
                next = next.min(deadline);
            } else if count < MAX_SWEEP_BATCH {
                Self::settle_closed_batched(&env, &entry.core, entry.market_id)?;
                count += 1;
            } else {
                next = 0; // closed markets remain: NAV must keep checking
            }
        }
        env.storage().instance().set(&DataKey::NextClosable, &next);
        if count > 0 {
            Self::drain_after_proceeds(&env);
            ClosedMarketsSwept { count }.publish(&env);
        }
        Ok(count)
    }

    /// Total finalize-sweep proceeds that were not this treasury's own share.
    pub fn protocol_windfall(env: Env) -> i128 {
        env.storage()
            .instance()
            .get(&DataKey::ProtocolWindfall)
            .unwrap_or(0)
    }

    // ----- core retirement (#320) -------------------------------------------

    /// One-shot, permissionless backfill of the per-core counters for a
    /// treasury deployed before issue #320. Walks the open-market index (at
    /// most `MAX_OPEN_MARKETS` entries) and attributes each entry, its open
    /// exposure and its net cost basis to its core. Whatever part of
    /// `NetTotal` is not attributable to an indexed market goes into
    /// `UnattributedNet`, which stays counted in the caps (conservative).
    /// Returns the unattributed net.
    pub fn init_core_accounting(env: Env) -> Result<i128, Error> {
        let instance = env.storage().instance();
        if instance
            .get::<_, bool>(&DataKey::AccountingInitialized)
            .unwrap_or(false)
        {
            return Err(Error::InvalidConfig);
        }
        let global = Self::load_global(&env)?;
        let mut cores: Vec<Address> = Vec::new(&env);
        let mut states: Vec<CoreAccounting> = Vec::new(&env);
        let original: Option<Address> = instance.get(&DataKey::OriginalCore);
        for core in [original, Some(global.market_core.clone())]
            .into_iter()
            .flatten()
        {
            if !cores.contains(&core) {
                cores.push_back(core);
                states.push_back(CoreAccounting::default());
            }
        }
        let mut attributed: i128 = 0;
        for i in 0..Self::open_count(&env) {
            let Some(entry) = env
                .storage()
                .persistent()
                .get::<_, OpenMarket>(&DataKey::OpenMarketAt(i))
            else {
                continue;
            };
            let idx = match cores.first_index_of(&entry.core) {
                Some(idx) => idx,
                None => {
                    cores.push_back(entry.core.clone());
                    states.push_back(CoreAccounting::default());
                    cores.len() - 1
                }
            };
            let mut st = states.get_unchecked(idx);
            st.open_index += 1;
            if Self::market_exposure(&env, &entry.core, entry.market_id).open {
                st.open_exposures += 1;
            }
            let net = Self::load_net(&env, &entry.core, entry.market_id).cost_basis();
            st.net = st.net.checked_add(net).ok_or(Error::InvalidAmount)?;
            attributed = attributed.checked_add(net).ok_or(Error::InvalidAmount)?;
            states.set(idx, st);
        }
        if cores.len() > MAX_KNOWN_CORES {
            return Err(Error::TooManyCores);
        }
        for i in 0..cores.len() {
            Self::put_persistent(
                &env,
                &DataKey::CoreState(cores.get_unchecked(i)),
                &states.get_unchecked(i),
            );
        }
        let unattributed = Self::net_exposure(env.clone())
            .saturating_sub(attributed)
            .max(0);
        let instance = env.storage().instance();
        instance.set(&DataKey::UnattributedNet, &unattributed);
        instance.set(&DataKey::KnownCores, &cores);
        instance.set(&DataKey::AccountingInitialized, &true);
        CoreAccountingInitialized {
            cores: cores.len(),
            unattributed_net: unattributed,
        }
        .publish(&env);
        Ok(unattributed)
    }

    /// Permissionless, irreversible retirement of a drained legacy core
    /// (issue #320). Requires the per-core counters (`init_core_accounting`),
    /// a legacy core that is not current and not yet retired, and no index
    /// entries or open exposures left on it. Releases the core's net from
    /// `NetTotal` (so it stops counting against the caps), clears
    /// `LegacyCore` so the `legacy_*` entrypoints refuse it, and drops it
    /// from `KnownCores`.
    ///
    /// While the treasury is paused, index entries whose core can no longer
    /// be read (a broken wasm that would otherwise fail `nav()` forever) are
    /// dropped first, each with an `IndexEntryDropped` event.
    /// Returns the net released from `NetTotal`.
    pub fn retire_core(env: Env, core: Address) -> Result<i128, Error> {
        if !env
            .storage()
            .instance()
            .get::<_, bool>(&DataKey::AccountingInitialized)
            .unwrap_or(false)
        {
            return Err(Error::AccountingNotInitialized);
        }
        let global = Self::load_global(&env)?;
        if core == global.market_core {
            return Err(Error::CoreIsCurrent);
        }
        if Self::core_state(&env, &core).retired {
            return Err(Error::CoreRetired);
        }
        Self::require_legacy(&env, &core)?;
        if Self::mode_paused(&env) {
            Self::drop_unreadable_entries(&env, &core)?;
        }
        let mut st = Self::core_state(&env, &core);
        if st.open_index != 0 || st.open_exposures != 0 {
            return Err(Error::CoreNotDrained);
        }
        let net_released = st.net;
        let total = Self::net_exposure(env.clone())
            .checked_sub(net_released)
            .filter(|t| *t >= 0)
            .ok_or(Error::InvalidAmount)?;
        env.storage().instance().set(&DataKey::NetTotal, &total);
        st.net = 0;
        st.retired = true;
        Self::put_persistent(&env, &DataKey::CoreState(core.clone()), &st);
        Self::put_persistent(&env, &DataKey::LegacyCore(core.clone()), &false);
        let mut known = Self::known_cores(env.clone());
        if let Some(i) = known.first_index_of(&core) {
            known.remove(i);
        }
        env.storage().instance().set(&DataKey::KnownCores, &known);
        CoreRetired { core, net_released }.publish(&env);
        Ok(net_released)
    }

    /// Redeems a stray position that reached the treasury on a retired core
    /// (e.g. through market-core's `transfer_position`) straight into idle.
    /// Permissionless. Skips index, net and PnL bookkeeping: the collateral
    /// simply lands in idle and is counted from then on.
    pub fn sweep_retired(env: Env, core: Address, market_id: u64) -> Result<i128, Error> {
        if !Self::core_state(&env, &core).retired {
            return Err(Error::CoreNotRetired);
        }
        let treasury_addr = env.current_contract_address();
        let amount = match MarketCoreClient::new(&env, &core).try_redeem(&treasury_addr, &market_id)
        {
            Ok(Ok(p)) => p,
            Err(Ok(MarketCoreError::NothingToRedeem))
            | Err(Ok(MarketCoreError::RedemptionClosed)) => 0,
            Err(Ok(MarketCoreError::NotFinal)) => return Err(Error::MarketNotFinal),
            Err(Ok(e)) => return Err(map_market_core_error(e)),
            Err(Err(_)) | Ok(Err(_)) => return Err(Error::MarketCoreCallFailed),
        };
        RetiredSweep {
            core,
            market_id,
            amount,
        }
        .publish(&env);
        Self::drain_after_proceeds(&env);
        Ok(amount)
    }

    /// Per-core counters (issue #320).
    pub fn core_status(env: Env, core: Address) -> CoreAccounting {
        Self::core_state(&env, &core)
    }

    /// Live (not retired) market-cores this treasury knows.
    pub fn known_cores(env: Env) -> Vec<Address> {
        env.storage()
            .instance()
            .get(&DataKey::KnownCores)
            .unwrap_or_else(|| Vec::new(&env))
    }

    /// Part of `NetTotal` the backfill could not attribute to a core.
    pub fn unattributed_net(env: Env) -> i128 {
        env.storage()
            .instance()
            .get(&DataKey::UnattributedNet)
            .unwrap_or(0)
    }

    /// Whether the per-core counters are maintained.
    pub fn core_accounting_initialized(env: Env) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::AccountingInitialized)
            .unwrap_or(false)
    }

    /// [`Treasury::realized`] for a market on `core`.
    pub fn realized_on(env: Env, core: Address, market_id: u64) -> Realized {
        Self::load_realized(&env, &core, market_id)
    }

    /// [`Treasury::market_pnl`] for a market on `core`.
    pub fn market_pnl_on(env: Env, core: Address, market_id: u64) -> MarketPnl {
        Self::load_pnl(&env, &core, market_id)
    }

    /// Settlement state of `market_id` on the current core; see `realized_on`.
    pub fn realized(env: Env, market_id: u64) -> Realized {
        Self::load_global(&env)
            .map(|g| Self::load_realized(&env, &g.market_core, market_id))
            .unwrap_or_default()
    }

    pub fn realize(env: Env, market_id: u64) -> Result<(), Error> {
        Self::gate(&env, Op::PermissionlessSettle)?;
        let global = Self::load_global(&env)?;
        Self::try_realize(&env, &global.market_core, market_id)
    }

    /// Cost/proceeds of `market_id` on the current core; see `market_pnl_on`.
    pub fn market_pnl(env: Env, market_id: u64) -> MarketPnl {
        Self::load_global(&env)
            .map(|g| Self::load_pnl(&env, &g.market_core, market_id))
            .unwrap_or_default()
    }

    pub fn window_pnl(env: Env) -> Result<i128, Error> {
        Self::calc_window_pnl(&env)
    }

    pub fn drawdown_status(env: Env) -> Result<DrawdownStatus, Error> {
        let cfg = Self::load_drawdown_cfg(&env)?;
        let wpnl = Self::calc_window_pnl(&env)?;
        let tripped = Self::load_mode(&env).drawdown_halt.is_some();
        Ok(DrawdownStatus {
            tripped,
            window_pnl: wpnl,
            max_drawdown: cfg.max_drawdown,
        })
    }

    /// No-op since #501, kept for ABI compatibility: a drawdown halt is
    /// cleared by `resume_agents` once PnL has recovered, and unpausing no
    /// longer needs an acknowledgement.
    pub fn acknowledge_drawdown(env: Env) -> Result<(), Error> {
        Self::require_admin(&env)?;
        Ok(())
    }

    pub fn get_creation_policy(env: Env) -> Result<CreationPolicy, Error> {
        Self::load_creation_policy(&env)
    }

    pub fn creation_usage(env: Env) -> Result<u32, Error> {
        let policy = Self::load_creation_policy(&env)?;
        let now = env.ledger().timestamp();
        let buckets: Vec<CreationBucket> = env
            .storage()
            .instance()
            .get(&DataKey::CreationBuckets)
            .unwrap_or_else(|| Vec::new(&env));
        let mut total = 0u32;
        for i in 0..buckets.len() {
            let b = buckets.get(i).unwrap();
            if b.bucket_start.saturating_add(policy.creation_window_secs) > now {
                total = total.saturating_add(b.count);
            }
        }
        Ok(total)
    }

    pub fn set_creation_policy(env: Env, new_policy: CreationPolicy) -> Result<(), Error> {
        Self::require_admin(&env)?;
        let global = Self::load_global(&env)?;
        Self::validate_creation_policy(&global, &new_policy)?;
        let old_policy = Self::load_creation_policy(&env)?;
        if new_policy.max_seed > old_policy.max_seed
            || new_policy.max_markets_per_window > old_policy.max_markets_per_window
            || new_policy.min_close_horizon < old_policy.min_close_horizon
            || new_policy.max_close_horizon > old_policy.max_close_horizon
            || (new_policy.allowed_categories & !old_policy.allowed_categories) != 0
            || new_policy.creation_window_secs < old_policy.creation_window_secs
        {
            return Err(Error::PolicyLoosening);
        }
        env.storage()
            .instance()
            .set(&DataKey::CreationPolicy, &new_policy);
        CreationPolicyUpdated {
            old: old_policy,
            new: new_policy,
        }
        .publish(&env);
        Ok(())
    }

    // ----- delayed admin ops (#500) -------------------------------------------

    /// Queues a capital-moving or breaker-weakening admin op. It becomes
    /// executable after `config_delay()` (the same floor as `propose_config`)
    /// and lapses `OP_EXPIRY_SECS` later. Only static checks run here; every
    /// op is re-validated against live state by `execute_op`.
    pub fn propose_op(env: Env, op: AdminOp) -> Result<u64, Error> {
        Self::require_admin(&env)?;
        Self::validate_op(&env, &op)?;
        let kind = op.kind();
        let key = DataKey::PendingOp(kind);
        if env.storage().instance().has(&key) {
            return Err(Error::ProposalPending);
        }
        if let AdminOp::AllocateToYield(_) = op {
            // Bind the allocation to the venue live now, so a later
            // `SetYieldVenue` cannot redirect it.
            let venue = Self::venue(&env).ok_or(Error::YieldDisabled)?;
            env.storage()
                .instance()
                .set(&DataKey::PendingOpVenue, &venue.pool);
        }
        let executable_at = Self::unlock_time(&env)?;
        let pending = PendingAdminOp {
            op: op.clone(),
            proposed_at: env.ledger().timestamp(),
            executable_at,
            expires_at: executable_at.saturating_add(OP_EXPIRY_SECS),
        };
        env.storage().instance().set(&key, &pending);
        let nonce: u64 = env
            .storage()
            .instance()
            .get::<_, u64>(&DataKey::OpNonce)
            .unwrap_or(0)
            .saturating_add(1);
        env.storage().instance().set(&DataKey::OpNonce, &nonce);
        AdminOpProposed {
            kind,
            nonce,
            op,
            executable_at,
        }
        .publish(&env);
        Ok(nonce)
    }

    /// Applies a pending op once its delay has passed. Permissionless: the
    /// admin's authority was exercised at proposal time. An op past
    /// `expires_at` is cleared and reported with `AdminOpExpired` and
    /// returns `Ok(())` so the removal persists; it is never applied.
    pub fn execute_op(env: Env, kind: u32) -> Result<(), Error> {
        let key = DataKey::PendingOp(kind);
        let p: PendingAdminOp = env
            .storage()
            .instance()
            .get(&key)
            .ok_or(Error::NoPendingOp)?;
        let now = env.ledger().timestamp();
        if now < p.executable_at {
            return Err(Error::OpNotReady);
        }
        if now > p.expires_at {
            Self::clear_op(&env, kind);
            AdminOpExpired { kind, op: p.op }.publish(&env);
            return Ok(());
        }
        // Apply before clearing: `AllocateToYield` reads its bound venue
        // from the pending slot. A failed apply reverts, leaving it pending.
        Self::apply_op(&env, &p.op)?;
        Self::clear_op(&env, kind);
        AdminOpExecuted { kind, op: p.op }.publish(&env);
        Ok(())
    }

    /// Drops a pending op. Admin only.
    pub fn cancel_op(env: Env, kind: u32) -> Result<(), Error> {
        Self::require_admin(&env)?;
        let p: PendingAdminOp = env
            .storage()
            .instance()
            .get(&DataKey::PendingOp(kind))
            .ok_or(Error::NoPendingOp)?;
        Self::clear_op(&env, kind);
        AdminOpCancelled { kind, op: p.op }.publish(&env);
        Ok(())
    }

    pub fn pending_op(env: Env, kind: u32) -> Option<PendingAdminOp> {
        env.storage().instance().get(&DataKey::PendingOp(kind))
    }

    // ----- Blend lending & yield ---------------------------------------------

    /// #366: the active liquidity policy (bands, floor, impairment trigger).
    pub fn liquidity_policy(env: Env) -> LiquidityPolicy {
        Self::load_liquidity_policy(&env)
    }

    /// Admin-set liquidity policy. Tightening (raising the idle bands or the
    /// floor, or lowering the impairment trigger) applies immediately;
    /// loosening goes through the config timelock exactly like
    /// `propose_trace_policy` (#366).
    pub fn set_liquidity_policy(env: Env, policy: LiquidityPolicy) -> Result<(), Error> {
        Self::require_admin(&env)?;
        Self::validate_liquidity_policy(&policy)?;
        let old = Self::load_liquidity_policy(&env);
        let tightening = policy.low_bps >= old.low_bps
            && policy.target_idle_bps >= old.target_idle_bps
            && policy.high_bps <= old.high_bps
            && policy.min_idle >= old.min_idle
            && policy.max_failures <= old.max_failures
            && policy.failure_window_secs <= old.failure_window_secs;
        if tightening {
            env.storage()
                .instance()
                .set(&DataKey::LiquidityPolicy, &policy);
            return Ok(());
        }
        if env
            .storage()
            .instance()
            .has(&DataKey::PendingLiquidityPolicy)
        {
            return Err(Error::PolicyLoosening);
        }
        let executable_at = Self::unlock_time(&env)?;
        env.storage().instance().set(
            &DataKey::PendingLiquidityPolicy,
            &(policy, executable_at),
        );
        Ok(())
    }

    pub fn execute_liquidity_policy(env: Env) -> Result<(), Error> {
        let (policy, executable_at): (LiquidityPolicy, u64) = env
            .storage()
            .instance()
            .get(&DataKey::PendingLiquidityPolicy)
            .ok_or(Error::TracePolicyNotPending)?;
        if env.ledger().timestamp() < executable_at {
            return Err(Error::TraceTimelockActive);
        }
        env.storage()
            .instance()
            .remove(&DataKey::PendingLiquidityPolicy);
        env.storage()
            .instance()
            .set(&DataKey::LiquidityPolicy, &policy);
        Ok(())
    }

    pub fn cancel_liquidity_policy(env: Env) -> Result<(), Error> {
        Self::require_admin(&env)?;
        if !env
            .storage()
            .instance()
            .has(&DataKey::PendingLiquidityPolicy)
        {
            return Err(Error::TracePolicyNotPending);
        }
        env.storage()
            .instance()
            .remove(&DataKey::PendingLiquidityPolicy);
        Ok(())
    }

    /// #366: rolling recall-failure accounting behind venue impairment.
    pub fn venue_health(env: Env) -> VenueHealth {
        Self::load_venue_health(&env)
    }

    /// #366: admin override that re-enables allocation into an impaired venue.
    pub fn clear_impairment(env: Env) -> Result<(), Error> {
        Self::require_admin(&env)?;
        let mut health = Self::load_venue_health(&env);
        health.impaired = false;
        health.failures = 0;
        health.window_start = env.ledger().timestamp();
        env.storage().instance().set(&DataKey::VenueHealth, &health);
        VenueImpaired {
            impaired: false,
            failures: 0,
        }
        .publish(&env);
        Ok(())
    }

    /// #366: admin recall. Routes through `recall_up_to`, so a pool that can
    /// only return part of the ask books the balance delta it actually
    /// delivered instead of failing (or stranding) the whole amount.
    pub fn recall_from_yield(env: Env, amount: i128) -> Result<i128, Error> {
        Self::gate(&env, Op::YieldRecall)?;
        Self::require_admin(&env)?;
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let global = Self::load_global(&env)?;
        let venue = Self::venue(&env).ok_or(Error::YieldDisabled)?;
        let got = Self::recall_up_to(&env, &global, &venue, amount, "admin")?;
        Self::drain_after_proceeds(&env);
        Ok(got)
    }

    pub fn disable_yield(env: Env) -> Result<(), Error> {
        Self::require_admin(&env)?;
        if let Some(mut venue) = env
            .storage()
            .instance()
            .get::<_, YieldVenue>(&DataKey::YieldVenue)
        {
            // "Disabled" means no new supply. Recalls — trade-path JIT ones
            // and `rebalance_yield` — keep working, so disabling a
            // misbehaving pool drains it instead of stranding principal (#366).
            venue.enabled = false;
            env.storage().instance().set(&DataKey::YieldVenue, &venue);
        }
        Ok(())
    }

    /// #366: permissionless keeper entrypoint. Recalls idle capital up to the
    /// policy target whenever the queue is owed money or idle has fallen
    /// below the low watermark (partially, when the pool is thin), serves
    /// queued withdrawal tickets head-first, and supplies idle above the high
    /// watermark back into Blend when the venue is enabled and healthy. The
    /// one-ledger cool-down prevents same-ledger supply/recall ping-pong.
    pub fn rebalance_yield(env: Env, max_tickets: u32) -> Result<RebalanceReport, Error> {
        let global = Self::load_global(&env)?;
        let policy = Self::load_liquidity_policy(&env);
        let sequence = env.ledger().sequence();
        let last: u32 = env
            .storage()
            .instance()
            .get(&DataKey::LastRebalance)
            .unwrap_or(0);
        if sequence <= last {
            return Err(Error::RebalanceCooldown);
        }
        env.storage().instance().set(&DataKey::LastRebalance, &sequence);

        let nav = Self::compute_nav(&env, &global)?;
        let band = |bps: u32| -> i128 {
            price_math::mul_div_floor(nav.max(0), bps as i128, BPS).unwrap_or(0)
        };
        let reserved = Self::reserved(&env);
        let low = band(policy.low_bps).max(policy.min_idle);
        let target = band(policy.target_idle_bps).max(policy.min_idle);
        let high = band(policy.high_bps).max(target);

        let mut recalled = 0;
        let idle_before = Self::idle(&env, &global);
        if reserved > 0 || idle_before < low {
            let want = target.saturating_sub(idle_before).saturating_add(reserved);
            if want > 0 {
                if let Some(venue) = Self::venue(&env) {
                    recalled = Self::recall_up_to(&env, &global, &venue, want, "keeper")?;
                }
            }
        }

        let paid = Self::serve_queue(&env, &global, max_tickets.min(Self::MAX_REBALANCE_TICKETS));

        let mut supplied = 0;
        let idle = Self::idle(&env, &global);
        if reserved <= 0 && idle > high {
            if let Some(venue) = Self::venue(&env) {
                let health = Self::load_venue_health(&env);
                let principal = Self::yield_principal(&env);
                let excess = idle.saturating_sub(target);
                if venue.enabled
                    && !health.impaired
                    && excess > 0
                    && principal.saturating_add(excess) <= venue.max_allocation
                    && Self::supply_to_yield(&env, excess).is_ok()
                {
                    supplied = excess;
                }
            }
        }
        let report = RebalanceReport {
            recalled,
            paid,
            supplied,
            idle_after: Self::idle(&env, &global),
        };
        YieldRebalanced {
            recalled: report.recalled,
            paid: report.paid,
            supplied: report.supplied,
            idle_after: report.idle_after,
        }
        .publish(&env);
        Ok(report)
    }

    // ----- migration ---------------------------------------------------------

    pub fn migration_version(_env: Env) -> u32 {
        MIGRATION_VERSION
    }

    pub fn predecessor(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::Predecessor)
    }

    pub fn migration_state(env: Env) -> Option<MigrationState> {
        env.storage().instance().get(&DataKey::Migration)
    }

    /// `(basis, reported, carried_used)` for the successor term of NAV (#496).
    /// Before withdrawals are encouraged, `reported` must be at least
    /// `basis`; a lower value means the successor holds less than this vault
    /// sent it, and a higher one is capped away.
    pub fn migration_carried(env: Env) -> (i128, i128, i128) {
        Self::carried_parts(&env)
    }

    /// The successor admin records the old vault before the old vault can
    /// announce. This prevents a successor from accepting arbitrary packets.
    pub fn accept_predecessor(env: Env, predecessor: Address) -> Result<(), Error> {
        Self::require_admin(&env)?;
        if env.storage().instance().has(&DataKey::Predecessor) {
            return Err(Error::AlreadyMigrated);
        }
        env.storage()
            .instance()
            .set(&DataKey::Predecessor, &predecessor);
        Ok(())
    }

    pub fn begin_migration(env: Env, successor: Address) -> Result<(), Error> {
        Self::require_admin(&env)?;
        if env
            .storage()
            .instance()
            .get::<_, MigrationState>(&DataKey::Migration)
            .is_some()
        {
            return Err(Error::AlreadyMigrated);
        }
        if Self::yield_principal(&env) > 0 {
            return Err(Error::MigrationInProgress);
        }
        let global = Self::load_global(&env)?;
        let client = TreasuryMigrationClient::new(&env, &successor);
        if client.migration_version() != MIGRATION_VERSION
            || client.predecessor() != Some(env.current_contract_address())
        {
            return Err(Error::IncompatibleSuccessor);
        }
        let successor_global = client.get_global();
        if successor_global.market_core != global.market_core {
            return Err(Error::IncompatibleSuccessor);
        }
        let now = env.ledger().timestamp();
        let delay = env
            .storage()
            .instance()
            .get::<_, u64>(&DataKey::ConfigDelay)
            .unwrap_or(0);
        let state = MigrationState {
            phase: MigrationPhase::Announced,
            successor: successor.clone(),
            announced_at: now,
            migrate_after: now.saturating_add(MIGRATION_EXIT_WINDOW.max(delay)),
            successor_shares: 0,
            markets_left: Self::open_count(&env),
        };
        env.storage().instance().set(&DataKey::Migration, &state);
        MigrationAnnounced {
            successor,
            migrate_after: state.migrate_after,
        }
        .publish(&env);
        Ok(())
    }

    pub fn cancel_migration(env: Env) -> Result<(), Error> {
        Self::require_admin(&env)?;
        let state: MigrationState = env
            .storage()
            .instance()
            .get(&DataKey::Migration)
            .ok_or(Error::MigrationNotReady)?;
        if state.phase != MigrationPhase::Announced {
            return Err(Error::MigrationNotReady);
        }
        env.storage().instance().remove(&DataKey::Migration);
        // Only `Announced` can be cancelled, before any asset moved, so the
        // carried basis is still zero and needs no reconciliation (#496).
        env.storage()
            .instance()
            .remove(&DataKey::MigrationCarriedBasis);
        MigrationCancelled {}.publish(&env);
        Ok(())
    }

    pub fn migrate_markets(env: Env, market_ids: Vec<u64>) -> Result<(), Error> {
        Self::gate(&env, Op::Migrate)?;
        Self::require_admin(&env)?;
        if market_ids.len() > MAX_OPEN_MARKETS {
            return Err(Error::MarkBatchTooLarge);
        }
        let mut state: MigrationState = env
            .storage()
            .instance()
            .get(&DataKey::Migration)
            .ok_or(Error::MigrationNotReady)?;
        if env.ledger().timestamp() < state.migrate_after {
            return Err(Error::MigrationNotReady);
        }
        if state.phase == MigrationPhase::Announced {
            state.phase = MigrationPhase::Migrating;
        } else if state.phase != MigrationPhase::Migrating {
            return Err(Error::AlreadyMigrated);
        }
        let global = Self::load_global(&env)?;
        let core = global.market_core.clone();
        let treasury_addr = env.current_contract_address();
        let client = MarketCoreClient::new(&env, &core);
        let successor = TreasuryMigrationClient::new(&env, &state.successor);
        for market_id in market_ids.iter() {
            if !Self::is_indexed(&env, &core, market_id) {
                continue;
            }
            let (floor, _, _) = Self::holdings_value(&env, &core, market_id)?;
            let position = client.get_position(&market_id, &treasury_addr);
            let market = client.get_market(&market_id);
            let lp = market.creator == treasury_addr && !market.lp_claimed;
            if position.yes > 0 {
                client.transfer_position(
                    &treasury_addr,
                    &state.successor,
                    &market_id,
                    &Outcome::Yes,
                    &position.yes,
                );
            }
            if position.no > 0 {
                client.transfer_position(
                    &treasury_addr,
                    &state.successor,
                    &market_id,
                    &Outcome::No,
                    &position.no,
                );
            }
            if lp {
                client.transfer_lp(&market_id, &state.successor);
            }
            let packet = MigrationPacket {
                version: MIGRATION_VERSION,
                core: core.clone(),
                market_id: market_id,
                yes: position.yes,
                no: position.no,
                lp,
                floor_value: floor,
                net: Self::load_net(&env, &core, market_id),
                pnl: Self::load_pnl(&env, &core, market_id),
                exposure_amount: Self::market_exposure(&env, &core, market_id).amount,
            };
            let shares = successor.receive_migration(&treasury_addr, &packet);
            state.successor_shares = state.successor_shares.saturating_add(shares);
            Self::add_carried_basis(&env, packet.floor_value)?;
            let mut exposure = Self::market_exposure(&env, &core, market_id);
            exposure.open = false;
            Self::save_market(&env, &core, market_id, &exposure);
            Self::clear_net(&env, &core, market_id)?;
            Self::index_remove(&env, &core, market_id)?;
            state.markets_left = state.markets_left.saturating_sub(1);
            MarketMigratedOut {
                market_id: market_id,
                packet,
            }
            .publish(&env);
        }
        env.storage().instance().set(&DataKey::Migration, &state);
        Self::report_carried_cap(&env);
        Ok(())
    }

    pub fn migrate_idle(env: Env) -> Result<(), Error> {
        Self::require_admin(&env)?;
        let mut state: MigrationState = env
            .storage()
            .instance()
            .get(&DataKey::Migration)
            .ok_or(Error::MigrationNotReady)?;
        if state.phase != MigrationPhase::Migrating || Self::open_count(&env) != 0 {
            return Err(Error::MigrationNotReady);
        }
        let global = Self::load_global(&env)?;
        let amount = Self::idle(&env, &global)
            .saturating_sub(Self::reserved(&env))
            .max(0);
        let nav = Self::compute_nav(&env, &global)?;
        if amount > 0 {
            Self::authorize_transfer(
                &env,
                &global.collateral,
                &env.current_contract_address(),
                &state.successor,
                amount,
            );
            token::TokenClient::new(&env, &global.collateral).transfer(
                &env.current_contract_address(),
                &state.successor,
                &amount,
            );
        }
        let successor = TreasuryMigrationClient::new(&env, &state.successor);
        let shares = successor.receive_collateral(&env.current_contract_address(), &amount);
        state.successor_shares = state.successor_shares.saturating_add(shares);
        Self::add_carried_basis(&env, amount)?;
        state.phase = MigrationPhase::Migrated;
        env.storage().instance().set(&DataKey::Migration, &state);
        MigrationCompleted {
            successor: state.successor,
            shares: state.successor_shares,
            collateral: amount,
        }
        .publish(&env);
        Self::report_carried_cap(&env);
        let _ = nav;

        Ok(())
    }

    pub fn assets_of(env: Env, owner: Address) -> i128 {
        let nav = Self::compute_nav(&env, &Self::load_global(&env).unwrap()).unwrap_or(0);
        assets_for_shares(Self::shares_of(env.clone(), owner), nav, Self::supply(&env)).unwrap_or(0)
    }

    pub fn transfer_shares(
        env: Env,
        from: Address,
        to: Address,
        amount: i128,
    ) -> Result<(), Error> {
        from.require_auth();
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let balance = Self::shares_of(env.clone(), from.clone());
        if balance < amount {
            return Err(Error::InsufficientShares);
        }
        Self::put_persistent(&env, &DataKey::Shares(from.clone()), &(balance - amount));
        let dst = Self::shares_of(env.clone(), to.clone());
        Self::put_persistent(&env, &DataKey::Shares(to.clone()), &(dst.saturating_add(amount)));
        // The holding period follows the shares: a fresh address must not
        // receive them and redeem immediately (#489). `max` keeps whichever
        // side is more restrictive.
        let from_mint: u64 = env
            .storage()
            .persistent()
            .get(&DataKey::LastMintEpoch(from))
            .unwrap_or(0);
        let to_mint: u64 = env
            .storage()
            .persistent()
            .get(&DataKey::LastMintEpoch(to.clone()))
            .unwrap_or(0);
        if from_mint > 0 || to_mint > 0 {
            Self::put_persistent(&env, &DataKey::LastMintEpoch(to), &from_mint.max(to_mint));
        }
        Ok(())
    }

    pub fn exit_to_successor(env: Env, owner: Address, shares: i128) -> Result<i128, Error> {
        owner.require_auth();
        let state: MigrationState = env
            .storage()
            .instance()
            .get(&DataKey::Migration)
            .ok_or(Error::MigrationNotReady)?;
        if state.phase != MigrationPhase::Migrated {
            return Err(Error::MigrationNotReady);
        }
        let supply = Self::supply(&env);
        if shares <= 0 || shares > Self::shares_of(env.clone(), owner.clone()) {
            return Err(Error::InsufficientShares);
        }
        let successor_shares = price_math::mul_div_floor(
            shares,
            state.successor_shares,
            supply.saturating_add(VIRTUAL_SHARES),
        )
        .ok_or(Error::InvalidAmount)?;
        Self::burn_shares(&env, &owner, shares)?;
        if successor_shares > 0 {
            TreasuryMigrationClient::new(&env, &state.successor).transfer_shares(
                &env.current_contract_address(),
                &owner,
                &successor_shares,
            );
        }
        Ok(successor_shares)
    }

    pub fn receive_collateral(env: Env, predecessor: Address, amount: i128) -> Result<i128, Error> {
        predecessor.require_auth();
        Self::check_predecessor(&env, &predecessor)?;
        if amount < 0 {
            return Err(Error::InvalidAmount);
        }
        let nav = Self::compute_nav(&env, &Self::load_global(&env)?)?;
        if amount == 0 {
            return Ok(0);
        }
        let shares = Self::mint_shares_allow_zero(&env, &predecessor, amount, nav)?;
        Ok(shares)
    }

    pub fn receive_migration(
        env: Env,
        predecessor: Address,
        packet: MigrationPacket,
    ) -> Result<i128, Error> {
        predecessor.require_auth();
        Self::check_predecessor(&env, &predecessor)?;
        if packet.version != MIGRATION_VERSION {
            return Err(Error::IncompatibleSuccessor);
        }
        let global = Self::load_global(&env)?;
        if packet.core != global.market_core {
            return Err(Error::IncompatibleSuccessor);
        }
        let key = DataKey::InboundMigrated(packet.core.clone(), packet.market_id);
        if env.storage().persistent().has(&key) {
            return Err(Error::AlreadyMigrated);
        }
        let treasury = env.current_contract_address();
        let core = MarketCoreClient::new(&env, &packet.core);
        let position = core.get_position(&packet.market_id, &treasury);
        if position.yes < packet.yes || position.no < packet.no {
            return Err(Error::InsufficientBalance);
        }
        let market = core.get_market(&packet.market_id);
        if packet.lp && market.creator != treasury {
            return Err(Error::Unauthorized);
        }
        let (_, _, mark) = Self::holdings_value(&env, &packet.core, packet.market_id)?;
        let floor = packet.floor_value.min(mark.contribution);
        let nav_before = Self::compute_nav(&env, &global)?;
        Self::index_add(&env, &packet.core, packet.market_id)?;
        let zero = NetPosition {
            collateral_in: 0,
            collateral_out: 0,
        };
        Self::save_net(&env, &packet.core, packet.market_id, &zero, &packet.net)?;
        Self::save_market(
            &env,
            &packet.core,
            packet.market_id,
            &MarketExposure {
                amount: packet.exposure_amount,
                open: true,
            },
        );
        Self::merge_pnl(&env, &packet.core, packet.market_id, packet.pnl);
        env.storage().persistent().set(&key, &true);
        let shares = if floor > 0 {
            Self::mint_shares(&env, &predecessor, floor, nav_before)?
        } else {
            0
        };
        MigrationReceived {
            market_id: packet.market_id,
            predecessor,
            shares,
        }
        .publish(&env);
        Ok(shares)
    }
}

impl Treasury {
    fn require_admin(env: &Env) -> Result<(), Error> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(Error::NotInitialized)?;
        admin.require_auth();
        Ok(())
    }

    fn put_persistent<V: IntoVal<Env, soroban_sdk::Val>>(env: &Env, key: &DataKey, value: &V) {
        env.storage().persistent().set(key, value);
        env.storage()
            .persistent()
            .extend_ttl(key, BUMP_THRESHOLD, BUMP_TO);
    }

    /// Reads an epoch record: persistent first, then — until the migration
    /// finishes — the legacy instance copy.
    fn load_epoch(env: &Env, id: u64) -> Option<Epoch> {
        let key = DataKey::Epoch(id);
        if let Some(e) = env.storage().persistent().get::<_, Epoch>(&key) {
            return Some(e);
        }
        if Self::epochs_migrated(env) {
            return None;
        }
        env.storage().instance().get(&key)
    }

    /// Writes an epoch record to persistent storage and drops any stale
    /// instance twin, so an id can never differ between the two.
    fn save_epoch(env: &Env, e: &Epoch) {
        let key = DataKey::Epoch(e.id);
        Self::put_persistent(env, &key, e);
        if !Self::epochs_migrated(env) {
            env.storage().instance().remove(&key);
        }
    }

    fn epochs_migrated(env: &Env) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::EpochsMigrated)
            .unwrap_or(false)
    }

    /// TTL of an epoch that still has claims against it. A no-op while the
    /// record only exists in instance storage (pre-migration deployments).
    fn extend_epoch_ttl(env: &Env, id: u64) {
        let key = DataKey::Epoch(id);
        if env.storage().persistent().has(&key) {
            Self::bump_persistent(env, &key);
        }
    }

    // ----- config ------------------------------------------------------------

    fn validate(c: &GlobalConfig) -> Result<(), Error> {
        if c.max_trade <= 0
            || c.max_market < c.max_trade
            || c.max_daily < c.max_market
            || c.max_net_exposure < c.max_trade
        {
            return Err(Error::InvalidConfig);
        }
        Ok(())
    }

    /// The global config, migrating a pre-registry `RiskConfig` on first use:
    /// it becomes a `GlobalConfig` (net cap from the legacy `NetCap`, else
    /// `max_daily`) plus one full-role agent with the global caps, and the
    /// collateral already held is minted as shares to the admin. Positions
    /// opened before the migration are not in the open-market index, so
    /// `nav()` values them at zero until they are redeemed.
    fn load_global(env: &Env) -> Result<GlobalConfig, Error> {
        let storage = env.storage().instance();
        if let Some(global) = storage.get(&DataKey::Global) {
            return Ok(global);
        }
        let legacy: RiskConfig = storage.get(&DataKey::Config).ok_or(Error::NotInitialized)?;
        let global = GlobalConfig {
            collateral: legacy.collateral,
            market_core: legacy.market_core,
            max_trade: legacy.max_trade,
            max_market: legacy.max_market,
            max_daily: legacy.max_daily,
            max_net_exposure: storage.get(&DataKey::NetCap).unwrap_or(legacy.max_daily),
        };
        storage.set(&DataKey::Global, &global);
        storage.remove(&DataKey::Config);
        storage.remove(&DataKey::NetCap);
        if !storage.has(&DataKey::OriginalCore) {
            storage.set(&DataKey::OriginalCore, &global.market_core);
        }
        Self::write_agent(
            env,
            &legacy.agent,
            &AgentPolicy {
                roles: ROLE_ALL,
                max_trade: global.max_trade,
                max_daily: global.max_daily,
                active: true,
            },
        )?;
        if Self::supply(env) == 0 {
            let idle = Self::idle(env, &global);
            if idle > 0 {
                let admin: Address = storage.get(&DataKey::Admin).ok_or(Error::NotInitialized)?;
                Self::mint_shares(env, &admin, idle, 0)?;
            }
        }
        Ok(global)
    }

    fn classify_global(old: &GlobalConfig, new: &GlobalConfig) -> Change {
        if old.collateral != new.collateral || old.market_core != new.market_core {
            return Change::NeedsDelay;
        }
        classify_caps(&[
            (old.max_trade, new.max_trade),
            (old.max_market, new.max_market),
            (old.max_daily, new.max_daily),
            (old.max_net_exposure, new.max_net_exposure),
        ])
    }

    /// A collateral switch would orphan anything held in the old token, so
    /// it is only allowed for an empty treasury: no balance, no open
    /// markets, no queued withdrawals.
    fn check_collateral_change(
        env: &Env,
        old: &GlobalConfig,
        new: &GlobalConfig,
    ) -> Result<(), Error> {
        if old.collateral == new.collateral {
            return Ok(());
        }
        if Self::idle(env, old) != 0 || Self::open_count(env) != 0 || Self::reserved(env) != 0 {
            return Err(Error::InvalidConfig);
        }
        Ok(())
    }

    fn unlock_time(env: &Env) -> Result<u64, Error> {
        env.ledger()
            .timestamp()
            .checked_add(Self::config_delay(env.clone()))
            .ok_or(Error::InvalidConfig)
    }

    fn load_pending(env: &Env) -> Option<PendingAdmin> {
        env.storage().instance().get(&DataKey::PendingAdmin)
    }

    /// True once `execute_config` has switched away from `core`.
    fn is_legacy_core(env: &Env, core: &Address) -> bool {
        env.storage()
            .persistent()
            .get(&DataKey::LegacyCore(core.clone()))
            .unwrap_or(false)
    }

    fn require_legacy(env: &Env, core: &Address) -> Result<(), Error> {
        let known: bool = env
            .storage()
            .persistent()
            .get(&DataKey::LegacyCore(core.clone()))
            .unwrap_or(false);
        if !known {
            return Err(Error::LegacyCoreUnknown);
        }
        Ok(())
    }

    fn load_price_policy(env: &Env) -> PricePolicy {
        env.storage()
            .instance()
            .get(&DataKey::PricePolicy)
            .unwrap_or(DEFAULT_PRICE_POLICY)
    }

    fn validate_price_policy(p: &PricePolicy) -> Result<(), Error> {
        let max = BPS as u32;
        if p.max_buy_price_bps > max
            || p.min_sell_price_bps > max
            || p.max_impact_bps > max
            || p.min_sell_price_bps >= p.max_buy_price_bps
            || p.max_impact_bps == 0
            || p.max_slippage_bps >= max
        {
            return Err(Error::InvalidPricePolicy);
        }
        Ok(())
    }

    // ----- agents --------------------------------------------------------------

    fn validate_policy(p: &AgentPolicy, global: &GlobalConfig) -> Result<(), Error> {
        if !p.active
            || p.roles == 0
            || p.roles & !ROLE_ALL != 0
            || p.max_trade <= 0
            || p.max_trade > p.max_daily
            || p.max_trade > global.max_trade
            || p.max_daily > global.max_daily
        {
            return Err(Error::InvalidConfig);
        }
        Ok(())
    }

    fn classify_agent(current: Option<AgentPolicy>, new: &AgentPolicy) -> Change {
        let Some(cur) = current.filter(|p| p.active) else {
            return Change::NeedsDelay;
        };
        if new.roles & !cur.roles != 0 {
            return Change::NeedsDelay;
        }
        match classify_caps(&[
            (cur.max_trade, new.max_trade),
            (cur.max_daily, new.max_daily),
        ]) {
            Change::None if new.roles != cur.roles => Change::TightenOnly,
            change => change,
        }
    }

    /// Slot of `agent` in `AgentAt`, if enumerated (backfills legacy entries).
    fn slot_of(env: &Env, agent: &Address) -> Option<u32> {
        if let Some(i) = env.storage().persistent().get::<_, u32>(&DataKey::AgentSlot(agent.clone())) { return Some(i); }
        for i in 0..Self::agent_count(env.clone()) {
            if Self::agent_at(env.clone(), i).as_ref() == Some(agent) { Self::put_persistent(env, &DataKey::AgentSlot(agent.clone()), &i); return Some(i); }
        }
        None
    }

    /// Stores `policy`, enumerating `agent` on first registration (bounded
    /// by `MAX_AGENTS`; re-adding an agent never counts twice).
    fn write_agent(env: &Env, agent: &Address, policy: &AgentPolicy) -> Result<(), Error> {
        let key = DataKey::Agent(agent.clone());
        if Self::slot_of(env, agent).is_none() {
            let count = Self::agent_count(env.clone());
            if count >= MAX_AGENTS {
                return Err(Error::InvalidConfig);
            }
            Self::put_persistent(env, &DataKey::AgentAt(count), agent);
            Self::put_persistent(env, &DataKey::AgentSlot(agent.clone()), &count);
            env.storage()
                .instance()
                .set(&DataKey::AgentCount, &(count + 1));
        }
        Self::put_persistent(env, &key, policy);
        AgentPolicySet {
            agent: agent.clone(),
            roles: policy.roles,
            max_trade: policy.max_trade,
            max_daily: policy.max_daily,
        }
        .publish(env);
        Ok(())
    }

    /// At least one active agent must be able to settle.
    fn ensure_settler(env: &Env) -> Result<(), Error> {
        for i in 0..Self::agent_count(env.clone()) {
            let Some(addr) = Self::agent_at(env.clone(), i) else {
                continue;
            };
            if let Some(p) = Self::get_agent(env.clone(), addr) {
                if p.active && p.roles & ROLE_SETTLE != 0 {
                    return Ok(());
                }
            }
        }
        Err(Error::InvalidConfig)
    }

    /// `agent` signed this invocation, is registered, active and holds
    /// `role`. When a registry is configured, trade/create roles also
    /// require the registry agent to be Active.
    fn require_agent(env: &Env, agent: &Address, role: u32) -> Result<AgentPolicy, Error> {
        agent.require_auth();
        if role & (ROLE_TRADE | ROLE_CREATE) != 0 {
            Self::ensure_migration_allows_activity(env)?;
        }
        let key = DataKey::Agent(agent.clone());
        let policy: AgentPolicy = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::Unauthorized)?;
        if !policy.active || policy.roles & role == 0 {
            return Err(Error::Unauthorized);
        }
        if role & (ROLE_TRADE | ROLE_CREATE) != 0 {
            Self::require_registry_active(env, agent)?;
        }
        env.storage()
            .persistent()
            .extend_ttl(&key, BUMP_THRESHOLD, BUMP_TO);
        Ok(policy)
    }

    fn ensure_migration_allows_activity(env: &Env) -> Result<(), Error> {
        if let Some(state) = env
            .storage()
            .instance()
            .get::<_, MigrationState>(&DataKey::Migration)
        {
            if matches!(
                state.phase,
                MigrationPhase::Announced | MigrationPhase::Migrating
            ) {
                return Err(Error::MigrationInProgress);
            }
        }
        Ok(())
    }

    fn check_trade_size(
        global: &GlobalConfig,
        policy: &AgentPolicy,
        amount: i128,
    ) -> Result<(), Error> {
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        if amount > policy.max_trade || amount > global.max_trade {
            return Err(Error::TradeCapExceeded);
        }
        Ok(())
    }

    // ----- trading -------------------------------------------------------------

    /// Price-checked buy. Before the trade: the outcome's spot price
    /// (market-core's own `get_price`, so the rounding matches what clients
    /// see) must be within `max_buy_price_bps`, and `min_shares_out` is
    /// raised to the same-transaction quote minus `max_slippage_bps` (never
    /// below 1). After it: the price may have moved at most `max_impact_bps`.
    ///
    /// Because the quote runs against the same pool state as the buy, the
    /// quote floor alone cannot stop a sandwich: it only protects the agent's
    /// own intent against whatever state is current at execution. What stops
    /// a front-runner is the band (pushed above `max_buy`: `PriceOutOfBand`)
    /// and the impact limit (price left in band but liquidity thinned so
    /// this trade moves it further: `PriceImpactExceeded`).
    #[allow(clippy::too_many_arguments)]
    fn do_agent_buy(
        env: Env,
        agent: Address,
        market_id: u64,
        outcome: Outcome,
        collateral_in: i128,
        min_shares_out: i128,
        bound: Option<(u32, u64)>,
    ) -> Result<i128, Error> {
        Self::gate(&env, Op::AgentOpen)?;
        let global = Self::load_global(&env)?;
        let policy = Self::require_agent(&env, &agent, ROLE_TRADE)?;
        Self::check_trade_size(&global, &policy, collateral_in)?;

        let prices = Self::load_price_policy(&env);
        let client = MarketCoreClient::new(&env, &global.market_core);
        let p_before = core_call(client.try_get_price(&market_id, &outcome))?;
        if p_before > prices.max_buy_price_bps {
            return Err(Error::PriceOutOfBand);
        }
        let quoted = core_call(client.try_quote_buy(&market_id, &outcome, &collateral_in))?;
        let floor = price_math::mul_div_floor(quoted, BPS - prices.max_slippage_bps as i128, BPS)
            .ok_or(Error::InvalidAmount)?;
        let effective_min = min_shares_out.max(floor.max(1));

        // #366: after the quote, the single spendability check recalls
        // `collateral_in + QueueReserved − idle` from Blend before refusing,
        // so a queued ticket no longer fails an otherwise-coverable buy.
        Self::ensure_spendable(&env, &global, collateral_in)?;

        let treasury_addr = env.current_contract_address();
        // market-core's `buy` pulls `collateral_in` from `trader` (here, the
        // treasury itself) via `token.transfer(trader -> market-core)`. That
        // transfer is a call the *token* contract receives from market-core,
        // not from the treasury directly, so the treasury's implicit
        // self-authorization (as the direct caller of market-core) does not
        // cover it. Without this pre-authorization the nested transfer's
        // `from.require_auth()` has no matching entry and the whole call
        // reverts with an authorization error — see
        // `pitfall_agent_buy_fails_without_nested_transfer_preauth` below and
        // `docs/adr/0002-treasury-nested-auth.md`.
        Self::authorize_token_pull(&env, &global, &treasury_addr, collateral_in);
        let mut args: Vec<Val> = vec![
            &env,
            treasury_addr.into_val(&env),
            market_id.into_val(&env),
            outcome.into_val(&env),
            collateral_in.into_val(&env),
            effective_min.into_val(&env),
        ];
        let fn_name = Self::push_bound(&env, &mut args, bound, "buy", "buy_v2");
        let shares = Self::core_trade(&env, &global.market_core, fn_name, args)?;
        let p_after = core_call(client.try_get_price(&market_id, &outcome))?;
        if p_after.abs_diff(p_before) > prices.max_impact_bps {
            return Err(Error::PriceImpactExceeded);
        }
        Self::reserve_capacity(&env, &global, &agent, &policy, market_id, collateral_in)?;
        Self::reserve_net(&env, &global, market_id, collateral_in)?;
        Self::record_cost(&env, &global.market_core, market_id, collateral_in)?;
        Ok(shares)
    }

    /// Price-checked sell: the outcome's spot price must be at least
    /// `min_sell_price_bps`, `max_shares_in` is capped at the same-transaction
    /// quote plus `max_slippage_bps` (rounded up), and the post-trade impact
    /// limit applies as for buys.
    #[allow(clippy::too_many_arguments)]
    fn do_agent_sell(
        env: Env,
        agent: Address,
        market_id: u64,
        outcome: Outcome,
        collateral_out: i128,
        max_shares_in: i128,
        bound: Option<(u32, u64)>,
    ) -> Result<i128, Error> {
        Self::gate(&env, Op::AgentReduce)?;
        let global = Self::load_global(&env)?;
        Self::require_agent(&env, &agent, ROLE_TRADE)?;
        let prices = Self::load_price_policy(&env);
        let treasury_addr = env.current_contract_address();
        let client = MarketCoreClient::new(&env, &global.market_core);
        let p_before = core_call(client.try_get_price(&market_id, &outcome))?;
        if p_before < prices.min_sell_price_bps {
            return Err(Error::PriceOutOfBand);
        }
        let quoted = core_call(client.try_quote_sell(&market_id, &outcome, &collateral_out))?;
        let cap = price_math::mul_div_ceil(quoted, BPS + prices.max_slippage_bps as i128, BPS)
            .ok_or(Error::InvalidAmount)?;
        let effective_max = max_shares_in.min(cap);
        let mut args: Vec<Val> = vec![
            &env,
            treasury_addr.into_val(&env),
            market_id.into_val(&env),
            outcome.into_val(&env),
            collateral_out.into_val(&env),
            effective_max.into_val(&env),
        ];
        let fn_name = Self::push_bound(&env, &mut args, bound, "sell", "sell_v2");
        let shares_in = Self::core_trade(&env, &global.market_core, fn_name, args)?;
        let p_after = core_call(client.try_get_price(&market_id, &outcome))?;
        if p_after.abs_diff(p_before) > prices.max_impact_bps {
            return Err(Error::PriceImpactExceeded);
        }
        // market-core transfers exactly `collateral_out` on success.
        Self::record_return(&env, &global.market_core, market_id, collateral_out)?;
        Self::record_proceeds(&env, &global.market_core, market_id, collateral_out)?;
        Self::drain_after_proceeds(&env);
        Ok(shares_in)
    }

    /// Appends the `_v2` bounds to a trade's arguments when given, and
    /// returns the market-core function to call.
    fn push_bound(
        env: &Env,
        args: &mut Vec<Val>,
        bound: Option<(u32, u64)>,
        plain: &'static str,
        bounded: &'static str,
    ) -> &'static str {
        match bound {
            Some((limit_price_bps, deadline)) => {
                args.push_back(limit_price_bps.into_val(env));
                args.push_back(deadline.into_val(env));
                bounded
            }
            None => plain,
        }
    }

    /// Calls a market-core trade, catching its failure. market-core's
    /// `SlippageExceeded` becomes the treasury's own code (the bound is the
    /// treasury's); every other failure is mapped into the treasury's
    /// `MarketCore*` range so market-core's numeric codes never leak through
    /// the treasury ABI.
    ///
    /// Invoked by name rather than through the generated client's `try_`
    /// methods so the callee's error type stays out of this contract's spec;
    /// the numeric code is decoded through the same exhaustive table as the
    /// generated `try_*` calls.
    fn core_trade(env: &Env, core: &Address, fn_name: &str, args: Vec<Val>) -> Result<i128, Error> {
        match env.try_invoke_contract::<i128, soroban_sdk::Error>(
            core,
            &Symbol::new(env, fn_name),
            args,
        ) {
            Ok(Ok(value)) => Ok(value),
            Ok(Err(_)) => Err(Error::MarketCoreCallFailed),
            Err(Ok(e)) => match market_core::Error::try_from(e) {
                Ok(market_core::Error::SlippageExceeded) => Err(Error::SlippageExceeded),
                _ => Err(map_market_core_code(e)),
            },
            Err(Err(_)) => Err(Error::MarketCoreCallFailed),
        }
    }

    /// Agents may never spend collateral owed to queued withdrawals.
    /// The commitment an `agent_create_market_and_reveal` will both create the
    /// market with and reveal: `sha256(SPEC_DOMAIN || XDR(spec))`, matching the
    /// resolver's `spec_v2_hash`. Validates the envelope and the two primary
    /// rule variants locally so a malformed rule never creates a market.
    fn resolve_commitment(
        env: &Env,
        global: &GlobalConfig,
        spec: &ResolutionSpecV2,
    ) -> Result<BytesN<32>, Error> {
        if spec.version != SPEC_V2_VERSION || spec.salt == BytesN::from_array(env, &[0; 32]) {
            return Err(Error::InvalidResolution);
        }
        if spec.network_id != env.ledger().network_id() || spec.market_core != global.market_core {
            return Err(Error::InvalidResolution);
        }
        let mut preimage = Bytes::from_slice(env, SPEC_DOMAIN);
        preimage.append(&spec.clone().to_xdr(env));
        Ok(env.crypto().sha256(&preimage).into())
    }

    fn live_resolver(env: &Env, global: &GlobalConfig) -> Result<Address, Error> {
        let resolver = MarketCoreClient::new(env, &global.market_core)
            .get_config()
            .resolver;
        if ResolverClient::new(env, &resolver).market_core() != global.market_core {
            return Err(Error::InvalidResolution);
        }
        Ok(resolver)
    }

    fn assert_rule_kind(
        env: &Env,
        resolver: &Address,
        market_id: u64,
        spec: &ResolutionSpecV2,
    ) -> Result<(), Error> {
        let args: Vec<Val> = vec![env, market_id.into_val(env)];
        let actual: Option<RuleKind> =
            env.invoke_contract(resolver, &Symbol::new(env, "rule_kind"), args);
        let expected = match &spec.rule {
            ResolutionSpec::Price(_) => RuleKind::Price,
            ResolutionSpec::Signers(_) => RuleKind::Signers,
            ResolutionSpec::WeightedKeys(_) => RuleKind::WeightedKeys,
            ResolutionSpec::SignersDisputable(_) => RuleKind::SignersDisputable,
            ResolutionSpec::Committee(_) => RuleKind::Committee,
            ResolutionSpec::Hybrid(_) => RuleKind::Hybrid,
            // The resolver's `rule_kind` has no HybridV2 kind to confirm.
            ResolutionSpec::HybridV2(_) => return Err(Error::InvalidResolution),
        };
        if actual == Some(expected) {
            Ok(())
        } else {
            Err(Error::InvalidResolution)
        }
    }

    /// Agents may never spend collateral owed to queued withdrawals.
    /// Superseded by [`Treasury::ensure_spendable`] (#366), which performs the
    /// same reservation check after a partial Blend recall.
    #[allow(dead_code)]
    fn ensure_unreserved(env: &Env, global: &GlobalConfig, amount: i128) -> Result<(), Error> {
        let reserved = Self::reserved(env);
        if reserved == 0 {
            return Ok(());
        }
        if Self::idle(env, global).saturating_sub(amount) < reserved {
            return Err(Error::CapitalReserved);
        }
        Ok(())
    }

    fn do_redeem(env: &Env, core: &Address, market_id: u64) -> Result<i128, Error> {
        let treasury_addr = env.current_contract_address();
        let client = MarketCoreClient::new(env, core);
        let payout = match client.try_redeem(&treasury_addr, &market_id) {
            Ok(Ok(p)) => p,
            Err(Ok(MarketCoreError::NothingToRedeem)) => 0,
            Err(Ok(MarketCoreError::NotFinal)) => {
                return Err(Error::MarketNotFinal);
            }
            Err(Ok(MarketCoreError::RedemptionClosed)) => return Err(Error::MarketClosedOut),
            Err(Ok(e)) => return Err(map_market_core_error(e)),
            Err(Err(_)) | Ok(Err(_)) => return Err(Error::MarketCoreCallFailed),
        };
        if payout > 0 {
            Self::record_return(env, core, market_id, payout)?;
            Self::record_proceeds(env, core, market_id, payout)?;
        }
        let mut r = Self::load_realized(env, core, market_id);
        r.position_proceeds = r
            .position_proceeds
            .checked_add(payout)
            .ok_or(Error::InvalidAmount)?;
        let pos = client.get_position(&market_id, &treasury_addr);
        let m = client.get_market(&market_id);
        let lp_settled = m.creator != treasury_addr || m.lp_claimed;
        if pos.yes == 0 && pos.no == 0 && lp_settled {
            r.settled = true;
            Self::close_market_exposure(env, core, market_id);
        }
        Self::save_realized(env, core, market_id, &r);
        Self::prune_if_settled(env, core, market_id)?;
        if r.settled {
            Self::realize_pnl(env, core, market_id)?;
        }
        Ok(payout)
    }

    fn do_claim(env: &Env, core: &Address, market_id: u64) -> Result<i128, Error> {
        let client = MarketCoreClient::new(env, core);
        let payout = match client.try_claim_pool_remainder(&market_id) {
            Ok(Ok(p)) => p,
            Err(Ok(MarketCoreError::AlreadyClaimed)) => 0,
            Err(Ok(MarketCoreError::NotFinal)) => {
                return Err(Error::MarketNotFinal);
            }
            Err(Ok(MarketCoreError::RedemptionClosed)) => return Err(Error::MarketClosedOut),
            Err(Ok(e)) => return Err(map_market_core_error(e)),
            Err(Err(_)) | Ok(Err(_)) => return Err(Error::MarketCoreCallFailed),
        };
        if payout > 0 {
            Self::record_return(env, core, market_id, payout)?;
            Self::record_proceeds(env, core, market_id, payout)?;
        }
        let mut r = Self::load_realized(env, core, market_id);
        r.lp_proceeds = r
            .lp_proceeds
            .checked_add(payout)
            .ok_or(Error::InvalidAmount)?;
        let treasury_addr = env.current_contract_address();
        let pos = client.get_position(&market_id, &treasury_addr);
        let m = client.get_market(&market_id);
        let lp_settled = m.creator != treasury_addr || m.lp_claimed;
        if pos.yes == 0 && pos.no == 0 && lp_settled {
            r.settled = true;
            Self::close_market_exposure(env, core, market_id);
        }
        Self::save_realized(env, core, market_id, &r);
        Self::prune_if_settled(env, core, market_id)?;
        if r.settled {
            Self::realize_pnl(env, core, market_id)?;
        }
        Ok(payout)
    }

    /// `redeem` / `legacy_redeem`: the payout lands in idle, so queued
    /// withdrawals are paid in the same transaction (#277).
    fn settle_market_redeem(env: &Env, core: &Address, market_id: u64) -> Result<i128, Error> {
        let payout = Self::do_redeem(env, core, market_id)?;
        Self::drain_after_proceeds(env);
        Ok(payout)
    }

    /// `claim_pool_remainder` / `legacy_claim_pool_remainder`; drains like
    /// `settle_market_redeem`.
    fn settle_claim(env: &Env, core: &Address, market_id: u64) -> Result<i128, Error> {
        let payout = Self::do_claim(env, core, market_id)?;
        Self::drain_after_proceeds(env);
        Ok(payout)
    }

    // ----- daily windows ---------------------------------------------------------

    fn empty_window(env: &Env, head_hour: u64) -> UsageWindow {
        let mut amounts = Vec::new(env);
        for _ in 0..BUCKETS {
            amounts.push_back(0i128);
        }
        UsageWindow {
            head_hour,
            amounts,
            head_idx: 0,
        }
    }

    fn summarize(window: &UsageWindow) -> Result<DailyUsage, Error> {
        Ok(DailyUsage {
            day_start: window
                .head_hour
                .saturating_sub((BUCKETS - 1) as u64)
                .saturating_mul(BUCKET_SECONDS),
            amount: Self::window_sum(window)?,
        })
    }

    /// The stored window, or one migrated from the legacy fixed-window
    /// `DataKey::Daily` (not persisted here; `reserve_capacity` saves it and
    /// removes the legacy entry). Legacy usage still inside its day counts in
    /// full in the current hour's bucket: conservative, since it then stays
    /// in the window for up to 25 more hours.
    fn load_window(env: &Env) -> Result<UsageWindow, Error> {
        let storage = env.storage().instance();
        if let Some(window) = storage.get(&DataKey::UsageWindow) {
            return Ok(window);
        }
        let legacy: DailyUsage = storage.get(&DataKey::Daily).ok_or(Error::NotInitialized)?;
        let now = env.ledger().timestamp();
        let mut window = Self::empty_window(env, now / BUCKET_SECONDS);
        if now < legacy.day_start.saturating_add(DAY_SECONDS) {
            window.amounts.set(window.head_idx, legacy.amount);
        }
        Ok(window)
    }

    fn load_agent_window(env: &Env, agent: &Address) -> UsageWindow {
        env.storage()
            .persistent()
            .get(&DataKey::AgentWindow(agent.clone()))
            .unwrap_or_else(|| Self::empty_window(env, env.ledger().timestamp() / BUCKET_SECONDS))
    }

    /// Aggregate data-spend window (#478): instance storage, same shape as
    /// `UsageWindow`, absent until the first `fund_data_spend`.
    fn load_data_global_window(env: &Env, now: u64) -> UsageWindow {
        env.storage()
            .instance()
            .get(&DataKey::DataGlobalWindow)
            .unwrap_or_else(|| Self::empty_window(env, now / BUCKET_SECONDS))
    }

    /// Moves the head to `now_hour`, zeroing every bucket that left the
    /// window. At most `BUCKETS` steps however long the treasury was idle.
    /// An equal or earlier hour is a no-op: ledger time never goes backwards
    /// on-chain (tests that rewind `set_timestamp` just keep the current head).
    fn advance(window: &mut UsageWindow, now_hour: u64) {
        if now_hour <= window.head_hour {
            return;
        }
        let steps = core::cmp::min(now_hour - window.head_hour, BUCKETS as u64) as u32;
        for _ in 0..steps {
            window.head_idx = (window.head_idx + 1) % BUCKETS;
            window.amounts.set(window.head_idx, 0);
        }
        window.head_hour = now_hour;
    }

    fn window_sum(window: &UsageWindow) -> Result<i128, Error> {
        window.amounts.iter().try_fold(0i128, |sum, amount| {
            sum.checked_add(amount).ok_or(Error::DailyCapExceeded)
        })
    }

    /// Advances `window` to `now`, then adds `amount` to the current hour if
    /// the window total stays within `max_daily`. Returns the new total.
    fn consume_window(
        window: &mut UsageWindow,
        now: u64,
        amount: i128,
        max_daily: i128,
    ) -> Result<i128, Error> {
        Self::advance(window, now / BUCKET_SECONDS);
        let total = Self::window_sum(window)?
            .checked_add(amount)
            .ok_or(Error::DailyCapExceeded)?;
        if total > max_daily {
            return Err(Error::DailyCapExceeded);
        }
        let head = window
            .amounts
            .get(window.head_idx)
            .ok_or(Error::NotInitialized)?;
        window.amounts.set(
            window.head_idx,
            head.checked_add(amount).ok_or(Error::DailyCapExceeded)?,
        );
        Ok(total)
    }

    /// Checks the per-market cap, the global daily cap and the acting
    /// agent's own daily cap for `amount` and, if all pass, records it in
    /// all three and adds the market to the open-market index. Called
    /// *after* the market-core call it authorizes: Soroban invocations are
    /// atomic, so if this returns `Err` the whole transaction (including the
    /// trade already made) reverts.
    ///
    /// Both daily caps are sliding windows: usage in the trade's hour and
    /// the 24 hours before it (see `BUCKETS`) may never exceed the cap, so
    /// no trailing 24h interval can either. `TradeAuthorized.daily_total` is
    /// the global window sum after the trade.
    fn reserve_capacity(
        env: &Env,
        global: &GlobalConfig,
        agent: &Address,
        policy: &AgentPolicy,
        market_id: u64,
        amount: i128,
    ) -> Result<(), Error> {
        let core = &global.market_core;
        let now = env.ledger().timestamp();
        let mut window = Self::load_window(env)?;
        let mut agent_window = Self::load_agent_window(env, agent);
        let mut exposure = Self::market_exposure(env, core, market_id);
        let new_market = exposure
            .amount
            .checked_add(amount)
            .ok_or(Error::MarketCapExceeded)?;
        if new_market > global.max_market {
            return Err(Error::MarketCapExceeded);
        }
        let new_daily = Self::consume_window(&mut window, now, amount, global.max_daily)?;
        Self::consume_window(&mut agent_window, now, amount, policy.max_daily)
            .map_err(|_| Error::AgentDailyCapExceeded)?;
        Self::index_add(env, core, market_id)?;
        exposure.amount = new_market;
        exposure.open = true;
        Self::save_market(env, core, market_id, &exposure);
        Self::put_persistent(env, &DataKey::AgentWindow(agent.clone()), &agent_window);
        let storage = env.storage().instance();
        storage.set(&DataKey::UsageWindow, &window);
        storage.remove(&DataKey::Daily);
        // The window must outlive idle days, so keep the instance live.
        storage.extend_ttl(BUMP_THRESHOLD, BUMP_TO);
        TradeAuthorized {
            market_id,
            agent: agent.clone(),
            amount,
            market_total: new_market,
            daily_total: new_daily,
        }
        .publish(env);
        Ok(())
    }

    // ----- per-core keys ---------------------------------------------------------
    // Exposure is keyed by market id, and ids restart in every market-core.
    // The original core keeps the legacy `Market(id)` / `Net(id)` keys; any
    // core switched to later gets keys namespaced by its address.

    fn is_original_core(env: &Env, core: &Address) -> bool {
        env.storage()
            .instance()
            .get::<DataKey, Address>(&DataKey::OriginalCore)
            .is_none_or(|original| original == *core)
    }

    fn market_key(env: &Env, core: &Address, market_id: u64) -> DataKey {
        if Self::is_original_core(env, core) {
            DataKey::Market(market_id)
        } else {
            DataKey::MarketV2(core.clone(), market_id)
        }
    }

    fn net_key(env: &Env, core: &Address, market_id: u64) -> DataKey {
        if Self::is_original_core(env, core) {
            DataKey::Net(market_id)
        } else {
            DataKey::NetV2(core.clone(), market_id)
        }
    }

    // ----- net exposure ------------------------------------------------------
    // Two caps with different questions: `max_market` limits what was *ever*
    // committed to one market (lifetime, never freed); `max_net_exposure`
    // limits what is *currently* committed across all markets (cost basis,
    // freed by sells, redemptions and claims). Enforcement reads only local
    // counters, never a pool price: a spot-valued cap would let anyone pump
    // the price to unlock headroom, or crash it to block the agent.

    fn load_net(env: &Env, core: &Address, market_id: u64) -> NetPosition {
        env.storage()
            .persistent()
            .get(&Self::net_key(env, core, market_id))
            .unwrap_or(NetPosition {
                collateral_in: 0,
                collateral_out: 0,
            })
    }

    /// Stores `next` for `market_id`, moves `NetTotal` by the change in that
    /// market's cost basis (so it never needs iterating) and returns the new
    /// total.
    fn save_net(
        env: &Env,
        core: &Address,
        market_id: u64,
        before: &NetPosition,
        next: &NetPosition,
    ) -> Result<i128, Error> {
        let total = Self::net_exposure(env.clone())
            .checked_sub(before.cost_basis())
            .and_then(|t| t.checked_add(next.cost_basis()))
            .ok_or(Error::NetExposureExceeded)?;
        if Self::is_indexed(env, core, market_id) {
            Self::refresh_mark_for(env, core, market_id)?;
        }
        Self::put_persistent(env, &Self::net_key(env, core, market_id), next);
        env.storage().instance().set(&DataKey::NetTotal, &total);
        // #320: the core's share of NetTotal moves by the same delta.
        let delta = next.cost_basis() - before.cost_basis();
        Self::update_core(env, core, |st| {
            st.net = st.net.checked_add(delta).ok_or(Error::InvalidAmount)?;
            Ok(())
        })?;
        NetExposureUpdated {
            market_id,
            net_market: next.cost_basis(),
            net_total: total,
        }
        .publish(env);
        Ok(total)
    }

    /// Records `amount` sent into `market_id` and enforces `max_net_exposure`
    /// on the new total. Like `reserve_capacity`, runs after the market-core
    /// call and relies on the invocation reverting on `Err`.
    fn reserve_net(
        env: &Env,
        global: &GlobalConfig,
        market_id: u64,
        amount: i128,
    ) -> Result<(), Error> {
        let core = &global.market_core;
        let before = Self::load_net(env, core, market_id);
        let next = NetPosition {
            collateral_in: before
                .collateral_in
                .checked_add(amount)
                .ok_or(Error::NetExposureExceeded)?,
            ..before
        };
        let total = Self::save_net(env, core, market_id, &before, &next)?;
        if total > global.max_net_exposure {
            return Err(Error::NetExposureExceeded);
        }
        Ok(())
    }

    /// Records `amount` received back from `market_id` (a sell, redemption,
    /// pool remainder or LP fee claim).
    fn record_return(env: &Env, core: &Address, market_id: u64, amount: i128) -> Result<(), Error> {
        if amount <= 0 {
            return Ok(());
        }
        let before = Self::load_net(env, core, market_id);
        let next = NetPosition {
            collateral_out: before
                .collateral_out
                .checked_add(amount)
                .ok_or(Error::InvalidAmount)?,
            ..before
        };
        Self::save_net(env, core, market_id, &before, &next)?;
        Ok(())
    }

    /// Drops `market_id` from net accounting (its holdings left the treasury).
    fn clear_net(env: &Env, core: &Address, market_id: u64) -> Result<(), Error> {
        let before = Self::load_net(env, core, market_id);
        let cleared = NetPosition {
            collateral_in: 0,
            collateral_out: 0,
        };
        Self::save_net(env, core, market_id, &before, &cleared)?;
        Ok(())
    }

    // ----- finalized markets (#351) --------------------------------------------------

    /// Earliest time `finalize_market` could close the market, 0 once it has.
    /// Markets without a `SettleState` (or on a core that predates it) can
    /// never be closed.
    fn close_deadline(env: &Env, core: &Address, market_id: u64) -> u64 {
        match MarketCoreClient::new(env, core).try_settle_state(&market_id) {
            Ok(Ok(s)) if s.closed => 0,
            Ok(Ok(s)) if s.finalized_at > 0 => s.finalized_at.saturating_add(s.horizon_secs),
            Ok(Ok(s)) => env.ledger().timestamp().saturating_add(s.horizon_secs),
            _ => u64::MAX,
        }
    }

    /// `close_deadline` of every indexed market with one call per core: a
    /// call costs over 1 MB of the transaction's memory, so a call per market
    /// would not fit a full index.
    fn close_deadlines(env: &Env) -> Result<Vec<(OpenMarket, u64)>, Error> {
        let mut by_core: Map<Address, Vec<u64>> = Map::new(env);
        for i in 0..Self::open_count(env) {
            let entry: OpenMarket = env
                .storage()
                .persistent()
                .get(&DataKey::OpenMarketAt(i))
                .ok_or(Error::NotInitialized)?;
            let mut ids = by_core
                .get(entry.core.clone())
                .unwrap_or_else(|| Vec::new(env));
            ids.push_back(entry.market_id);
            by_core.set(entry.core, ids);
        }
        let mut out = Vec::new(env);
        for (core, ids) in by_core.iter() {
            let batch = MarketCoreClient::new(env, &core).try_close_deadlines(&ids);
            for (i, market_id) in ids.iter().enumerate() {
                let deadline = match &batch {
                    Ok(Ok(d)) => d.get(i as u32).ok_or(Error::MarketCoreError)?,
                    // A core that predates the batch view.
                    _ => Self::close_deadline(env, &core, market_id),
                };
                out.push_back((
                    OpenMarket {
                        core: core.clone(),
                        market_id,
                    },
                    deadline,
                ));
            }
        }
        Ok(out)
    }

    fn next_closable(env: &Env) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::NextClosable)
            .unwrap_or(0)
    }

    /// Whether market-core closed the market. Free for a marked market until
    /// `NextClosable`, which is a lower bound for all of them.
    fn is_closed(env: &Env, core: &Address, market_id: u64) -> bool {
        let marked = env
            .storage()
            .persistent()
            .has(&Self::mark_key(core, market_id));
        if marked && env.ledger().timestamp() < Self::next_closable(env) {
            return false;
        }
        Self::close_deadline(env, core, market_id) == 0
    }

    /// Terminal settlement of a market `finalize_market` closed. The sweep
    /// already paid this treasury whatever it was owed, so nothing moves
    /// here: the own share goes to the market's PnL, the rest of what
    /// arrived to the windfall counter, and the index slot is freed.
    ///
    /// The holdings come from the mark: it is rewritten on every position
    /// change, whereas market-core reads closed positions as zero and lets
    /// anyone purge them. Only legs whose recipient is this treasury count.
    /// Without a receipt (closed before market-core stored them) nothing can
    /// be attributed, so nothing is booked. Idempotent through
    /// `Realized::settled`. Returns `(position, lp)` shares.
    fn settle_closed(env: &Env, core: &Address, market_id: u64) -> Result<(i128, i128), Error> {
        let shares = Self::settle_closed_batched(env, core, market_id)?;
        Self::recompute_mark_age(env);
        Ok(shares)
    }

    /// `settle_closed` for a loop; see `index_unlink`.
    fn settle_closed_batched(
        env: &Env,
        core: &Address,
        market_id: u64,
    ) -> Result<(i128, i128), Error> {
        let mut r = Self::load_realized(env, core, market_id);
        let (mut own_position, mut own_lp) = (0i128, 0i128);
        let mark = Self::audit_mark(env.clone(), core.clone(), market_id);
        // Before any bookkeeping, so that does not refresh the mark.
        Self::index_unlink(env, core, market_id)?;
        if !r.settled {
            let me = env.current_contract_address();
            let receipt = MarketCoreClient::new(env, core).try_finalize_receipt(&market_id);
            if let Ok(Ok(Some(receipt))) = receipt {
                let (yes, no, lp) = mark
                    .map(|m| (m.pos_yes, m.pos_no, m.lp))
                    .unwrap_or((0, 0, false));
                let mut arrived = 0i128;
                let mut add = |amount: i128| -> Result<(), Error> {
                    arrived = arrived.checked_add(amount).ok_or(Error::InvalidAmount)?;
                    Ok(())
                };
                if receipt.protocol_recipient == me {
                    add(receipt.protocol_fees)?;
                }
                if receipt.residual_recipient == me {
                    add(receipt.unclaimed_user)?;
                    add(receipt.dust)?;
                    own_position =
                        Self::settle_value(&receipt.status, yes, no).min(receipt.unclaimed_user);
                }
                if receipt.lp_recipient == me {
                    add(receipt.lp_claim)?;
                    add(receipt.lp_fees)?;
                    if lp {
                        own_lp = receipt.lp_claim;
                    }
                }
                let own = own_position
                    .checked_add(own_lp)
                    .ok_or(Error::InvalidAmount)?;
                let windfall = arrived.checked_sub(own).ok_or(Error::InvalidAmount)?;
                Self::record_return(env, core, market_id, own)?;
                Self::record_proceeds(env, core, market_id, own)?;
                let total = Self::protocol_windfall(env.clone())
                    .checked_add(windfall)
                    .ok_or(Error::InvalidAmount)?;
                env.storage()
                    .instance()
                    .set(&DataKey::ProtocolWindfall, &total);
                FinalizeWindfallBooked {
                    market_id,
                    own_share: own,
                    windfall,
                }
                .publish(env);
            }
            r.position_proceeds = r
                .position_proceeds
                .checked_add(own_position)
                .ok_or(Error::InvalidAmount)?;
            r.lp_proceeds = r
                .lp_proceeds
                .checked_add(own_lp)
                .ok_or(Error::InvalidAmount)?;
            r.settled = true;
            Self::save_realized(env, core, market_id, &r);
        }
        Self::close_market_exposure(env, core, market_id);
        Self::realize_pnl(env, core, market_id)?;
        Ok((own_position, own_lp))
    }

    /// Cached mark value still counted for markets that have been finalized
    /// since: their collateral is in idle already. One instance read until
    /// the first indexed market can possibly have been closed.
    fn closed_marks(env: &Env) -> Result<i128, Error> {
        if env.ledger().timestamp() < Self::next_closable(env) {
            return Ok(0);
        }
        let mut total = 0i128;
        for (entry, deadline) in Self::close_deadlines(env)?.iter() {
            if deadline > 0 {
                continue;
            }
            if let Some(mark) = Self::audit_mark(env.clone(), entry.core, entry.market_id) {
                total = total
                    .checked_add(mark.contribution)
                    .ok_or(Error::InvalidAmount)?;
            }
        }
        Ok(total)
    }

    // ----- valuation ---------------------------------------------------------------

    /// `(floor, spot, mark)` value of the treasury's holdings in one market.
    fn holdings_value(
        env: &Env,
        core: &Address,
        market_id: u64,
    ) -> Result<(i128, i128, MarkRecord), Error> {
        let treasury_addr = env.current_contract_address();
        let client = MarketCoreClient::new(env, core);
        let market = core_call(client.try_get_market(&market_id))?;
        let mut position = core_call(client.try_get_position(&market_id, &treasury_addr))?;
        if market.status != MarketStatus::Open && Self::is_closed(env, core, market_id) {
            // #351: `finalize_market` paid everything out. Older cores keep
            // reporting the stale position, so do not rely on it being zero.
            position.yes = 0;
            position.no = 0;
        }
        let lp = market.creator == treasury_addr && !market.lp_claimed;
        let (lp_yes, lp_no) = if lp {
            (market.reserve_yes, market.reserve_no)
        } else {
            (0, 0)
        };

        let status_final = market.status != MarketStatus::Open;
        let (floor, spot) = match market.status {
            MarketStatus::Open => {
                let floor = position
                    .yes
                    .min(position.no)
                    .saturating_add(lp_yes.min(lp_no));
                let sum = market.reserve_yes.saturating_add(market.reserve_no);
                let p_yes = if sum > 0 {
                    market.reserve_no.saturating_mul(BPS) / sum
                } else {
                    BPS / 2
                };
                let yes = position.yes.saturating_add(lp_yes);
                let no = position.no.saturating_add(lp_no);
                let spot = yes
                    .saturating_mul(p_yes)
                    .saturating_add(no.saturating_mul(BPS - p_yes))
                    / BPS;
                (floor, spot)
            }
            status => {
                let settled = Self::settle_value(&status, position.yes, position.no)
                    .saturating_add(Self::settle_value(&status, lp_yes, lp_no));
                (settled, settled)
            }
        };
        let mark = MarkRecord {
            core: core.clone(),
            market_id,
            pos_yes: position.yes,
            pos_no: position.no,
            lp,
            lp_floor: lp_yes.min(lp_no),
            status_final,
            contribution: floor,
            refreshed_ledger: env.ledger().sequence(),
        };
        Ok((floor, spot, mark))
    }

    fn compute_nav(env: &Env, global: &GlobalConfig) -> Result<i128, Error> {
        let holdings = if Self::marks_migrated(env) {
            Self::nav_holdings(env).saturating_sub(Self::closed_marks(env)?)
        } else {
            let mut total: i128 = 0;
            for i in 0..Self::open_count(env) {
                let key = DataKey::OpenMarketAt(i);
                let entry: OpenMarket = env
                    .storage()
                    .persistent()
                    .get(&key)
                    .ok_or(Error::NotInitialized)?;
                let (floor, _, _) = Self::holdings_value(env, &entry.core, entry.market_id)?;
                total = total.checked_add(floor).ok_or(Error::InvalidAmount)?;
            }
            total
        };
        let carried = Self::carried_parts(env).2;
        let yield_val = Self::yield_value(env).max(0);
        // Pending deposits sit in idle but are not owned by anyone yet:
        // without this subtraction they would inflate NAV for every other
        // holder until they settle (#489, ADR 0005).
        let pending_total: i128 = env
            .storage()
            .instance()
            .get(&DataKey::PendingDepositTotal)
            .unwrap_or(0);
        Ok(Self::idle(env, global)
            .checked_add(holdings)
            .and_then(|v| v.checked_add(carried))
            .and_then(|v| v.checked_add(yield_val))
            .ok_or(Error::InvalidAmount)?
            .saturating_sub(Self::reserved(env))
            .saturating_sub(pending_total)
            .max(0))
    }

    /// `(basis, reported, carried)` for the successor term of NAV (#496).
    ///
    /// The successor is chosen by an admin call and can report whatever it
    /// likes, so its contribution is capped at `basis`: the floor value of
    /// every packet this vault sent plus the idle collateral it sent. A
    /// trapping, malformed or negative report contributes zero rather than
    /// bricking the vault's NAV readers.
    fn carried_parts(env: &Env) -> (i128, i128, i128) {
        let Some(state) = env
            .storage()
            .instance()
            .get::<_, MigrationState>(&DataKey::Migration)
        else {
            return (0, 0, 0);
        };
        if state.successor_shares == 0 {
            return (0, 0, 0);
        }
        let basis: i128 = env
            .storage()
            .instance()
            .get(&DataKey::MigrationCarriedBasis)
            .unwrap_or(0);
        let reported = match TreasuryMigrationClient::new(env, &state.successor)
            .try_assets_of(&env.current_contract_address())
        {
            Ok(Ok(v)) => v.max(0),
            _ => 0,
        };
        (basis, reported, reported.min(basis))
    }

    /// Records value this vault has actually handed to the successor, so
    /// [`Self::carried_parts`] can bound what the successor reports back.
    /// Runs in the same invocation as the transfer, so a failed successor
    /// call reverts the basis change too.
    fn add_carried_basis(env: &Env, amount: i128) -> Result<(), Error> {
        if amount <= 0 {
            return Ok(());
        }
        let inst = env.storage().instance();
        let cur: i128 = inst.get(&DataKey::MigrationCarriedBasis).unwrap_or(0);
        inst.set(
            &DataKey::MigrationCarriedBasis,
            &cur.checked_add(amount).ok_or(Error::InvalidAmount)?,
        );
        Ok(())
    }

    /// Publishes `MigrationCarriedCapped` when the successor over-reports.
    /// `compute_nav` itself is a view and cannot emit, so the mutating
    /// entrypoints call this instead.
    fn report_carried_cap(env: &Env) {
        let (basis, reported, _) = Self::carried_parts(env);
        if reported > basis {
            MigrationCarriedCapped { reported, basis }.publish(env);
        }
    }

    /// Private mirror of market-core's `math::settle_value` for final markets.
    fn settle_value(status: &MarketStatus, yes: i128, no: i128) -> i128 {
        match status {
            MarketStatus::Resolved(Outcome::Yes) => yes,
            MarketStatus::Resolved(Outcome::No) => no,
            MarketStatus::Void => yes.saturating_add(no) / 2,
            MarketStatus::Open => 0,
        }
    }

    fn mark_key(core: &Address, market_id: u64) -> DataKey {
        DataKey::Mark(core.clone(), market_id)
    }

    fn marks_migrated(env: &Env) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::MarksMigrated)
            .unwrap_or(false)
    }

    fn nav_holdings(env: &Env) -> i128 {
        env.storage()
            .instance()
            .get(&DataKey::NavHoldings)
            .unwrap_or(0)
    }

    fn load_mark_age(env: &Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::MaxMarkAgeLedgers)
            .unwrap_or(DEFAULT_MAX_MARK_AGE_LEDGERS)
    }

    fn recompute_mark_age(env: &Env) {
        let mut count = 0u32;
        let mut oldest = env.ledger().sequence();
        for i in 0..Self::open_count(env) {
            let Some(entry) = env
                .storage()
                .persistent()
                .get::<_, OpenMarket>(&DataKey::OpenMarketAt(i))
            else {
                continue;
            };
            let Some(mark) = env
                .storage()
                .persistent()
                .get::<_, MarkRecord>(&Self::mark_key(&entry.core, entry.market_id))
            else {
                continue;
            };
            if mark.lp && !mark.status_final {
                count += 1;
                oldest = oldest.min(mark.refreshed_ledger);
            }
        }
        let storage = env.storage().instance();
        storage.set(&DataKey::StaleLpCount, &count);
        storage.set(&DataKey::OldestLpRefresh, &oldest);
    }

    fn marks_stale(env: &Env) -> bool {
        if !Self::marks_migrated(env) {
            return false;
        }
        let count: u32 = env
            .storage()
            .instance()
            .get(&DataKey::StaleLpCount)
            .unwrap_or(0);
        let oldest: u32 = env
            .storage()
            .instance()
            .get(&DataKey::OldestLpRefresh)
            .unwrap_or(env.ledger().sequence());
        count > 0 && env.ledger().sequence().saturating_sub(oldest) > Self::load_mark_age(env)
    }

    fn assert_marks_fresh(env: &Env) -> Result<(), Error> {
        if Self::marks_stale(env) {
            Err(Error::StaleMarks)
        } else {
            Ok(())
        }
    }

    fn write_mark(env: &Env, next: MarkRecord) -> Result<(), Error> {
        let key = Self::mark_key(&next.core, next.market_id);
        let storage = env.storage().persistent();
        let old: Option<MarkRecord> = storage.get(&key);
        let base = match old {
            Some(ref record) => Self::nav_holdings(env)
                .checked_sub(record.contribution)
                .ok_or(Error::InvalidAmount)?,
            None => Self::nav_holdings(env),
        };
        let total = base
            .checked_add(next.contribution)
            .ok_or(Error::InvalidAmount)?;
        env.storage().instance().set(&DataKey::NavHoldings, &total);
        Self::put_persistent(env, &key, &next);
        Self::recompute_mark_age(env);
        Ok(())
    }

    fn refresh_mark_for(env: &Env, core: &Address, market_id: u64) -> Result<MarkRecord, Error> {
        let (_, _, mut mark) = Self::holdings_value(env, core, market_id)?;
        match Self::audit_mark(env.clone(), core.clone(), market_id) {
            // #351: worth nothing any more, but `settle_closed` still needs
            // the holdings the sweep was paid for, so keep the last ones.
            Some(last) => {
                if mark.status_final && Self::is_closed(env, core, market_id) {
                    mark.pos_yes = last.pos_yes;
                    mark.pos_no = last.pos_no;
                    mark.lp = last.lp;
                }
            }
            // First mark: bring the market under the `NextClosable` bound. It
            // only ever closes later than computed here, so once is enough.
            None => {
                let deadline = Self::close_deadline(env, core, market_id);
                if deadline < Self::next_closable(env) {
                    env.storage()
                        .instance()
                        .set(&DataKey::NextClosable, &deadline);
                }
            }
        }
        Self::write_mark(env, mark.clone())?;
        Ok(mark)
    }

    fn apply_batch_result(
        env: &Env,
        core: &Address,
        result: &BatchResult,
        is_redeem: bool,
    ) -> Result<(), Error> {
        for item in result.items.iter() {
            if item.payout > 0 {
                Self::record_return(env, core, item.market_id, item.payout)?;
                Self::record_proceeds(env, core, item.market_id, item.payout)?;
                let mut r = Self::load_realized(env, core, item.market_id);
                if is_redeem {
                    r.position_proceeds = r
                        .position_proceeds
                        .checked_add(item.payout)
                        .ok_or(Error::InvalidAmount)?;
                } else {
                    r.lp_proceeds = r
                        .lp_proceeds
                        .checked_add(item.payout)
                        .ok_or(Error::InvalidAmount)?;
                }
                Self::save_realized(env, core, item.market_id, &r);
            }
            if !Self::is_indexed(env, core, item.market_id) {
                continue;
            }
            if Self::is_closed(env, core, item.market_id) {
                Self::settle_closed(env, core, item.market_id)?;
                continue;
            }
            let mark = Self::refresh_mark_for(env, core, item.market_id)?;
            if mark.pos_yes == 0 && mark.pos_no == 0 && !mark.lp {
                Self::index_remove(env, core, item.market_id)?;
                // #320: same settlement bookkeeping as the single-market path,
                // so a batch-drained market does not hold an open exposure
                // (which would block `retire_core`) or unrealized PnL.
                let mut r = Self::load_realized(env, core, item.market_id);
                if !r.settled {
                    r.settled = true;
                    Self::save_realized(env, core, item.market_id, &r);
                }
                Self::close_market_exposure(env, core, item.market_id);
                Self::realize_if_empty(env, core, item.market_id)?;
            }
        }
        Ok(())
    }

    fn is_indexed(env: &Env, core: &Address, market_id: u64) -> bool {
        env.storage()
            .persistent()
            .has(&DataKey::OpenMarketSlot(core.clone(), market_id))
    }

    fn core_for_market(env: &Env, market_id: u64) -> Result<Address, Error> {
        for i in 0..Self::open_count(env) {
            if let Some(entry) = env
                .storage()
                .persistent()
                .get::<_, OpenMarket>(&DataKey::OpenMarketAt(i))
            {
                if entry.market_id == market_id {
                    return Ok(entry.core);
                }
            }
        }
        Err(Error::NotInitialized)
    }

    // ----- open-market index ---------------------------------------------------------
    // Markets holding treasury capital, so `nav()` can walk them: a dense
    // array `OpenMarketAt(0..count)` plus a reverse slot map for swap-and-pop
    // removal. Entries carry their market-core, so positions left behind in
    // a legacy core keep counting.

    fn open_count(env: &Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::OpenMarketCount)
            .unwrap_or(0)
    }

    fn index_add(env: &Env, core: &Address, market_id: u64) -> Result<(), Error> {
        let slot = DataKey::OpenMarketSlot(core.clone(), market_id);
        if env.storage().persistent().has(&slot) {
            return Ok(());
        }
        // #320: a retired core's positions are never valued in NAV.
        if Self::core_state(env, core).retired {
            return Err(Error::CoreRetired);
        }
        let count = Self::open_count(env);
        if count >= MAX_OPEN_MARKETS {
            return Err(Error::TooManyOpenMarkets);
        }
        Self::put_persistent(
            env,
            &DataKey::OpenMarketAt(count),
            &OpenMarket {
                core: core.clone(),
                market_id,
            },
        );
        Self::put_persistent(env, &slot, &count);
        env.storage()
            .instance()
            .set(&DataKey::OpenMarketCount, &(count + 1));
        Self::update_core(env, core, |st| {
            st.open_index += 1;
            Ok(())
        })
    }

    fn index_remove(env: &Env, core: &Address, market_id: u64) -> Result<(), Error> {
        Self::index_unlink(env, core, market_id)?;
        Self::recompute_mark_age(env);
        Ok(())
    }

    /// `index_remove` without `recompute_mark_age`, whose full scan does not
    /// fit in a batch removal's footprint. The LP count stays exact;
    /// `OldestLpRefresh` may stay too old until the next mark write, which at
    /// worst asks for one more `refresh_mark`.
    fn index_unlink(env: &Env, core: &Address, market_id: u64) -> Result<(), Error> {
        let slot_key = DataKey::OpenMarketSlot(core.clone(), market_id);
        let persistent = env.storage().persistent();
        let Some(slot) = persistent.get::<DataKey, u32>(&slot_key) else {
            return Ok(());
        };
        let mark_key = Self::mark_key(core, market_id);
        if let Some(mark) = persistent.get::<DataKey, MarkRecord>(&mark_key) {
            let total = Self::nav_holdings(env)
                .checked_sub(mark.contribution)
                .ok_or(Error::InvalidAmount)?;
            env.storage().instance().set(&DataKey::NavHoldings, &total);
            if mark.lp && !mark.status_final {
                let instance = env.storage().instance();
                let count: u32 = instance.get(&DataKey::StaleLpCount).unwrap_or(0);
                instance.set(&DataKey::StaleLpCount, &count.saturating_sub(1));
            }
        }
        persistent.remove(&mark_key);
        let last = Self::open_count(env) - 1;
        if slot != last {
            if let Some(moved) = persistent.get::<DataKey, OpenMarket>(&DataKey::OpenMarketAt(last))
            {
                Self::put_persistent(env, &DataKey::OpenMarketAt(slot), &moved);
                Self::put_persistent(
                    env,
                    &DataKey::OpenMarketSlot(moved.core, moved.market_id),
                    &slot,
                );
            }
        }
        persistent.remove(&DataKey::OpenMarketAt(last));
        persistent.remove(&slot_key);
        env.storage()
            .instance()
            .set(&DataKey::OpenMarketCount, &last);
        Self::update_core(env, core, |st| {
            st.open_index = st.open_index.saturating_sub(1);
            Ok(())
        })
    }

    /// Drops `market_id` from the index once the treasury holds nothing in
    /// it: no shares and no unclaimed LP role.
    fn prune_if_settled(env: &Env, core: &Address, market_id: u64) -> Result<(), Error> {
        if !env
            .storage()
            .persistent()
            .has(&DataKey::OpenMarketSlot(core.clone(), market_id))
        {
            return Ok(());
        }
        let treasury_addr = env.current_contract_address();
        let client = MarketCoreClient::new(env, core);
        let position = core_call(client.try_get_position(&market_id, &treasury_addr))?;
        let market = core_call(client.try_get_market(&market_id))?;
        let lp = market.creator == treasury_addr && !market.lp_claimed;
        if position.yes == 0 && position.no == 0 && !lp {
            Self::index_remove(env, core, market_id)?;
        }
        Ok(())
    }

    // ----- shares and queue ------------------------------------------------------------

    fn idle(env: &Env, global: &GlobalConfig) -> i128 {
        token::TokenClient::new(env, &global.collateral).balance(&env.current_contract_address())
    }

    fn supply(env: &Env) -> i128 {
        env.storage()
            .instance()
            .get(&DataKey::TotalShares)
            .unwrap_or(0)
    }

    fn reserved(env: &Env) -> i128 {
        env.storage()
            .instance()
            .get(&DataKey::QueueReserved)
            .unwrap_or(0)
    }

    /// Ticket ids start at 1, so 0 can mean "no ticket".
    fn queue_head(env: &Env) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::QueueHead)
            .unwrap_or(1)
    }

    fn queue_tail(env: &Env) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::QueueTail)
            .unwrap_or(1)
    }

    /// Pays queued withdrawal tickets from idle collateral (#277).
    ///
    /// `available = min(idle, reserved)`: reserved collateral already sits
    /// in idle and belongs to the tickets. Tickets are taken a window at a
    /// time (`QUEUE_WINDOW` ids from the head; holes left by paid or
    /// cancelled tickets are skipped but count as steps). A window the
    /// available collateral covers is paid in full and the head moves past
    /// it; otherwise each ticket gets `floor(available * remaining_i /
    /// window_owed)`, the rounding dust goes to the oldest ticket (never
    /// above what it is owed) and the drain stops. So no ticket outside the
    /// window is paid while one inside it is still owed, and the floors
    /// never add up to more than `available`.
    ///
    /// At most `max_steps` ticket ids are read. Never fails: an arithmetic
    /// overflow stops the drain, emits `QueueDrainSkipped` and returns what
    /// was paid so far, so the entrypoint that brought the proceeds (a
    /// settlement, a sale, a deposit) always succeeds. Each window is fully
    /// computed before any transfer, so a stop never leaves it half-applied.
    fn drain_queue(env: &Env, global: &GlobalConfig, max_steps: u32) -> i128 {
        if Self::reserved(env) <= 0 {
            return 0;
        }
        let mut paid = 0;
        if Self::try_drain_queue(env, global, max_steps, &mut paid).is_err() {
            QueueDrainSkipped { paid }.publish(env);
        }
        paid
    }

    fn try_drain_queue(
        env: &Env,
        global: &GlobalConfig,
        max_steps: u32,
        paid: &mut i128,
    ) -> Result<(), Error> {
        let storage = env.storage().persistent();
        let token = token::TokenClient::new(env, &global.collateral);
        let this = env.current_contract_address();
        let mut idle = Self::idle(env, global);
        let mut reserved = Self::reserved(env);
        let mut head = Self::queue_head(env);
        let tail = Self::queue_tail(env);
        let mut steps: u32 = 0;

        while steps < max_steps && head < tail && reserved > 0 {
            let available = idle.min(reserved);
            // The window: QUEUE_WINDOW ids, cut short by the queue tail and
            // by the step budget.
            let budget = (max_steps - steps) as u64;
            let end = head.saturating_add(QUEUE_WINDOW.min(budget)).min(tail);
            let mut ids: Vec<u64> = Vec::new(env);
            let mut tickets: Vec<WithdrawTicket> = Vec::new(env);
            let mut window_owed: i128 = 0;
            for id in head..end {
                steps += 1;
                let key = DataKey::Ticket(id);
                if let Some(t) = storage.get::<_, WithdrawTicket>(&key) {
                    // Waits can outlive BUMP_TO: keep every ticket read alive.
                    Self::bump_persistent(env, &key);
                    window_owed = window_owed
                        .checked_add(t.remaining)
                        .ok_or(Error::InvalidAmount)?;
                    ids.push_back(id);
                    tickets.push_back(t);
                }
            }
            if ids.is_empty() {
                // A run of holes: skip it, it already cost its steps.
                head = end;
                env.storage().instance().set(&DataKey::QueueHead, &head);
                continue;
            }
            if available <= 0 {
                break;
            }

            // Compute every payment of this window before moving any money.
            let full = available >= window_owed;
            let mut pays: Vec<i128> = Vec::new(env);
            let mut total: i128 = 0;
            for t in tickets.iter() {
                let pay = if full {
                    t.remaining
                } else {
                    price_math::mul_div_floor(available, t.remaining, window_owed)
                        .ok_or(Error::InvalidAmount)?
                };
                total = total.checked_add(pay).ok_or(Error::InvalidAmount)?;
                pays.push_back(pay);
            }
            if !full {
                // Rounding dust to the oldest ticket only, capped at what it
                // is still owed; anything it cannot absorb waits.
                let dust = available - total;
                let oldest = tickets.get_unchecked(0).remaining;
                let first = pays.get_unchecked(0);
                let extra = dust.min(oldest - first).max(0);
                pays.set(0, first + extra);
                total += extra;
            }
            if total > available || total > reserved {
                return Err(Error::InvalidAmount);
            }

            // Apply.
            for i in 0..ids.len() {
                let id = ids.get_unchecked(i);
                let pay = pays.get_unchecked(i);
                let mut t = tickets.get_unchecked(i);
                if pay > 0 {
                    token.transfer(&this, &t.owner, &pay);
                    WithdrawPaid {
                        ticket_id: id,
                        amount: pay,
                    }
                    .publish(env);
                }
                t.remaining -= pay;
                let key = DataKey::Ticket(id);
                if t.remaining == 0 {
                    storage.remove(&key);
                    storage.remove(&DataKey::TicketMeta(id));
                } else if pay > 0 {
                    Self::put_persistent(env, &key, &t);
                }
            }
            idle -= total;
            reserved -= total;
            *paid += total;
            env.storage()
                .instance()
                .set(&DataKey::QueueReserved, &reserved);

            if full {
                head = end;
                env.storage().instance().set(&DataKey::QueueHead, &head);
            } else {
                // Partially paid: the head can only move past tickets that
                // were paid off (or holes) at the very front.
                Self::advance_head(env, max_steps.saturating_sub(steps).max(1));
                break;
            }
        }
        Ok(())
    }

    /// Moves the head past paid-off tickets and holes, reading at most
    /// `max_steps` ids. The drain skips any holes left over, so stopping
    /// early only costs a later call a few steps.
    fn advance_head(env: &Env, max_steps: u32) {
        let storage = env.storage().persistent();
        let mut head = Self::queue_head(env);
        let tail = Self::queue_tail(env);
        let mut steps = 0;
        while head < tail && steps < max_steps && !storage.has(&DataKey::Ticket(head)) {
            head += 1;
            steps += 1;
        }
        env.storage().instance().set(&DataKey::QueueHead, &head);
    }

    /// Drains the queue after an entrypoint brought collateral in, if any
    /// tickets are waiting. Never fails (see `drain_queue`).
    fn drain_after_proceeds(env: &Env) {
        if Self::reserved(env) <= 0 {
            return;
        }
        if let Ok(global) = Self::load_global(env) {
            Self::drain_queue(env, &global, MAX_QUEUE_STEPS);
        }
    }

    /// Credits exactly `minted` new shares to `owner` (the first mint
    /// withholds `VIRTUAL_SHARES` dead shares, as in `mint_shares`).
    fn credit_shares(env: &Env, owner: &Address, minted: i128) -> Result<i128, Error> {
        let supply = Self::supply(env);
        let credited = if supply == 0 {
            minted - VIRTUAL_SHARES
        } else {
            minted
        };
        if credited <= 0 {
            return Err(Error::InvalidAmount);
        }
        let new_supply = supply.checked_add(minted).ok_or(Error::InvalidAmount)?;
        let balance = Self::shares_of(env.clone(), owner.clone())
            .checked_add(credited)
            .ok_or(Error::InvalidAmount)?;
        Self::put_persistent(env, &DataKey::Shares(owner.clone()), &balance);
        env.storage()
            .instance()
            .set(&DataKey::TotalShares, &new_supply);
        Ok(credited)
    }

    /// Mints shares for `amount` deposited at `nav` and returns those
    /// credited to `owner`. The first mint withholds `VIRTUAL_SHARES` as dead
    /// shares nobody owns.
    fn mint_shares(env: &Env, owner: &Address, amount: i128, nav: i128) -> Result<i128, Error> {
        Self::mint_at(env, owner, amount, nav, Self::supply(env))
    }

    /// Like `mint_shares`, but priced against `price_supply` instead of the
    /// live supply: `settle_deposit` passes the epoch's closing snapshot so
    /// every deposit in the batch gets the same price regardless of
    /// settlement order (#489). Shares are still added to the live supply.
    fn mint_at(
        env: &Env,
        owner: &Address,
        amount: i128,
        nav: i128,
        price_supply: i128,
    ) -> Result<i128, Error> {
        let minted = shares_for_deposit(amount, nav, price_supply).ok_or(Error::InvalidAmount)?;
        let supply = Self::supply(env);
        let credited = if supply == 0 {
            minted - VIRTUAL_SHARES
        } else {
            minted
        };
        if credited <= 0 {
            return Err(Error::DepositTooSmall);
        }
        let new_supply = supply.checked_add(minted).ok_or(Error::InvalidAmount)?;
        let key = DataKey::Shares(owner.clone());
        let balance = Self::shares_of(env.clone(), owner.clone())
            .checked_add(credited)
            .ok_or(Error::InvalidAmount)?;
        Self::put_persistent(env, &key, &balance);
        env.storage()
            .instance()
            .set(&DataKey::TotalShares, &new_supply);
        // Stored as `epoch + 1` so `check_holding` can tell "minted in
        // epoch E" from "never minted" without a sentinel, and so a plain
        // `set` (no TTL) can never be mistaken for a fresh encoding (#489).
        let epoch = Self::current_epoch(env) + 1;
        Self::put_persistent(env, &DataKey::LastMintEpoch(owner.clone()), &epoch);
        Ok(credited)
    }

    /// Shares minted in epoch `E` may not leave until epoch `E + 2`: the
    /// minting epoch and the one immediately after it are locked (#489,
    /// ADR 0005). `LastMintEpoch` stores `E + 1`; entries written before
    /// #489 stored the raw epoch `E`, which reads as `E - 1` — one epoch
    /// more lenient, never stricter (a pre-#489 `0` reads as a mint in
    /// epoch 0 and is held like any other).
    fn check_holding(env: &Env, owner: &Address) -> Result<(), Error> {
        let cur = Self::current_epoch(env);
        if let Some(stored) = env
            .storage()
            .persistent()
            .get::<_, u64>(&DataKey::LastMintEpoch(owner.clone()))
        {
            let minted = stored.saturating_sub(1);
            if cur <= minted + 1 {
                return Err(Error::HoldingPeriod);
            }
        }
        Ok(())
    }

    /// Pays `assets` to `owner` from free idle collateral now and queues
    /// the remainder as a `WithdrawTicket`, reading `reserved` fresh so two
    /// settlements in one transaction cannot pay from the same free
    /// collateral (#489). Shared by `request_withdraw` and
    /// `settle_redeem`. Returns `(paid_now, ticket_id)`.
    fn pay_or_queue(
        env: &Env,
        global: &GlobalConfig,
        owner: &Address,
        assets: i128,
        shares: i128,
    ) -> Result<(i128, u64), Error> {
        let reserved = Self::reserved(env);
        let free = Self::idle(env, global).saturating_sub(reserved).max(0);
        let paid_now = assets.min(free);
        if paid_now > 0 {
            token::TokenClient::new(env, &global.collateral).transfer(
                &env.current_contract_address(),
                owner,
                &paid_now,
            );
        }
        let remaining = assets - paid_now;
        let mut ticket_id = 0;
        if remaining > 0 {
            ticket_id = Self::queue_tail(env);
            Self::put_persistent(
                env,
                &DataKey::Ticket(ticket_id),
                &WithdrawTicket {
                    owner: owner.clone(),
                    remaining,
                    created_at: env.ledger().timestamp(),
                },
            );
            Self::put_persistent(
                env,
                &DataKey::TicketMeta(ticket_id),
                &TicketMeta {
                    shares_burned: shares,
                    assets_at_request: assets,
                },
            );
            let storage = env.storage().instance();
            storage.set(&DataKey::QueueTail, &(ticket_id + 1));
            storage.set(
                &DataKey::QueueReserved,
                &reserved
                    .checked_add(remaining)
                    .ok_or(Error::InvalidAmount)?,
            );
        }
        Ok((paid_now, ticket_id))
    }

    /// The epoch whose close prices requests made now (`CurrentEpoch` + 1
    /// is the settlement target written by `request_*`).
    fn current_epoch(env: &Env) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::CurrentEpoch)
            .unwrap_or(0)
    }

    /// Whether `enable_epoch_pricing` has retired the spot paths (#489).
    fn epoch_pricing(env: &Env) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::EpochPricing)
            .unwrap_or(false)
    }

    /// Whether the admin pause is on. An emergency is only ever declared
    /// from `Paused`, so this also covers `Mode::Emergency`.
    fn mode_paused(env: &Env) -> bool {
        matches!(Self::load_mode(env).mode(), Mode::Paused | Mode::Emergency)
    }

    fn burn_shares(env: &Env, owner: &Address, shares: i128) -> Result<(), Error> {
        let balance = Self::shares_of(env.clone(), owner.clone());
        if balance < shares {
            return Err(Error::InsufficientShares);
        }
        Self::put_persistent(env, &DataKey::Shares(owner.clone()), &(balance - shares));
        env.storage()
            .instance()
            .set(&DataKey::TotalShares, &(Self::supply(env) - shares));
        Ok(())
    }

    fn authorize_transfer(env: &Env, token: &Address, from: &Address, to: &Address, amount: i128) {
        env.authorize_as_current_contract(vec![
            env,
            InvokerContractAuthEntry::Contract(SubContractInvocation {
                context: ContractContext {
                    contract: token.clone(),
                    fn_name: Symbol::new(env, "transfer"),
                    args: vec![
                        env,
                        from.into_val(env),
                        to.into_val(env),
                        amount.into_val(env),
                    ],
                },
                sub_invocations: vec![env],
            }),
        ]);
    }

    /// Pre-authorizes the SEP-41 `transfer(from, to, amount)` that
    /// market-core will make from the treasury's own balance when the
    /// treasury calls one of its trading entrypoints. See the comment on
    /// `agent_buy` for why this is required.
    fn authorize_token_pull(env: &Env, global: &GlobalConfig, from: &Address, amount: i128) {
        Self::authorize_transfer(env, &global.collateral, from, &global.market_core, amount);
    }

    fn category_bit(c: &Category) -> u32 {
        match c {
            Category::Crypto => 1 << 0,
            Category::Macro => 1 << 1,
            Category::Geopolitics => 1 << 2,
            Category::Sports => 1 << 3,
            Category::Culture => 1 << 4,
            Category::Other => 1 << 5,
        }
    }

    fn validate_creation_policy(
        global: &GlobalConfig,
        policy: &CreationPolicy,
    ) -> Result<(), Error> {
        if policy.max_seed <= 0 || policy.max_seed > global.max_market {
            return Err(Error::InvalidConfig);
        }
        if policy.max_markets_per_window < 1 {
            return Err(Error::InvalidConfig);
        }
        if policy.creation_window_secs < CREATION_BUCKETS as u64 {
            return Err(Error::InvalidConfig);
        }
        if policy.min_close_horizon >= policy.max_close_horizon {
            return Err(Error::InvalidConfig);
        }
        if policy.allowed_categories == 0 || (policy.allowed_categories & !0x3F) != 0 {
            return Err(Error::InvalidConfig);
        }
        Ok(())
    }

    /// The mode reasons. `ModeState` is the source of truth; an instance
    /// deployed before #501 has none and is migrated from the legacy flags
    /// on read: a breaker trip (`Paused && DrawdownTripped && !AdminPaused`)
    /// is `AgentsHalted`, not `Paused`. Every write goes through
    /// `save_mode` with a state derived from this, so no reason is lost.
    fn load_mode(env: &Env) -> ModeState {
        let s = env.storage().instance();
        if let Some(m) = s.get::<_, ModeState>(&DataKey::ModeState) {
            return m;
        }
        let now = env.ledger().timestamp();
        let tripped: bool = s.get(&DataKey::DrawdownTripped).unwrap_or(false);
        let admin: bool = s.get(&DataKey::AdminPaused).unwrap_or(false);
        let paused: bool = s.get(&DataKey::Paused).unwrap_or(false);
        let mut m = ModeState::normal();
        if tripped {
            m.drawdown_halt = Some(now);
        }
        if admin || (paused && !tripped) {
            m.admin_pause_at = Some(now);
            m.admin_pause_reason = Some(Symbol::new(env, "legacy"));
        }
        m
    }

    /// Persists `next`, keeps the legacy `Paused` / `DrawdownTripped`
    /// mirrors in step for existing readers (`drawdown_status`), and
    /// publishes `ModeChanged` only when the effective mode changes.
    fn save_mode(env: &Env, next: ModeState, reason: Symbol) {
        let from = Self::load_mode(env).mode();
        let to = next.mode();
        let s = env.storage().instance();
        s.set(&DataKey::Paused, &matches!(to, Mode::Paused | Mode::Emergency));
        s.set(&DataKey::AdminPaused, &next.admin_pause_at.is_some());
        s.set(&DataKey::DrawdownTripped, &next.drawdown_halt.is_some());
        s.set(&DataKey::DrawdownAcknowledged, &false);
        s.set(&DataKey::ModeState, &next);
        if from != to {
            ModeChanged {
                from,
                to,
                reason,
                at: env.ledger().timestamp(),
            }
            .publish(env);
        }
    }

    /// The only mode check: `op` must be allowed in the effective mode.
    fn gate(env: &Env, op: Op) -> Result<(), Error> {
        let mode = Self::load_mode(env).mode();
        if mode::allowed(mode, op) {
            return Ok(());
        }
        Err(match mode {
            Mode::Emergency => Error::EmergencyMode,
            Mode::Paused => Error::Paused,
            Mode::AgentsHalted => Error::DrawdownTripped,
            Mode::Normal if op == Op::EmergencyWithdraw => Error::NotPaused,
            Mode::Normal | Mode::Unwinding => Error::Paused,
        })
    }

    /// Static checks for `propose_op`; live-state checks are in `apply_op`.
    fn validate_op(_env: &Env, op: &AdminOp) -> Result<(), Error> {
        match op {
            AdminOp::SetYieldVenue(_, max) if *max <= 0 => Err(Error::InvalidAmount),
            AdminOp::AllocateToYield(amount) if *amount <= 0 => Err(Error::InvalidAmount),
            AdminOp::SetDrawdownConfig(max, days) => Self::validate_drawdown_config(*max, *days),
            AdminOp::RaiseDataGlobalCap(cap) if *cap < 0 => Err(Error::InvalidConfig),
            _ => Ok(()),
        }
    }

    fn clear_op(env: &Env, kind: u32) {
        env.storage().instance().remove(&DataKey::PendingOp(kind));
        if kind == (AdminOp::AllocateToYield(0)).kind() {
            env.storage().instance().remove(&DataKey::PendingOpVenue);
        }
    }

    /// Applies a matured op after re-validating it against live state.
    fn apply_op(env: &Env, op: &AdminOp) -> Result<(), Error> {
        match op.clone() {
            AdminOp::SetYieldVenue(pool, max_allocation) => {
                Self::apply_set_yield_venue(env, pool, max_allocation)
            }
            AdminOp::AllocateToYield(amount) => Self::apply_allocate_to_yield(env, amount),
            AdminOp::SetDrawdownConfig(max_drawdown, window_days) => {
                Self::apply_set_drawdown_config(env, max_drawdown, window_days)
            }
            AdminOp::ResetPnlWindow => Self::apply_reset_pnl_window(env),
            AdminOp::RaiseDataGlobalCap(cap) => {
                if cap == 0 {
                    env.storage().persistent().remove(&DataKey::DataGlobalCap);
                } else {
                    env.storage()
                        .persistent()
                        .set(&DataKey::DataGlobalCap, &cap);
                }
                Ok(())
            }
        }
    }

    fn apply_set_yield_venue(env: &Env, pool: Address, max_allocation: i128) -> Result<(), Error> {
        if max_allocation <= 0 {
            return Err(Error::InvalidAmount);
        }
        // Principal may have been supplied to the old venue after this op
        // was proposed; switching now would strand it.
        if Self::yield_principal(env) > 0 {
            return Err(Error::VenueHasPrincipal);
        }
        let venue = YieldVenue {
            pool: pool.clone(),
            max_allocation,
            enabled: true,
        };
        env.storage().instance().set(&DataKey::YieldVenue, &venue);
        // A new venue starts with a clean health record (#366).
        env.storage().instance().set(
            &DataKey::VenueHealth,
            &VenueHealth {
                failures: 0,
                window_start: env.ledger().timestamp(),
                impaired: false,
            },
        );
        YieldVenueSet {
            pool,
            max_allocation,
        }
        .publish(env);
        Ok(())
    }

    fn apply_allocate_to_yield(env: &Env, amount: i128) -> Result<(), Error> {
        let bound: Address = env
            .storage()
            .instance()
            .get(&DataKey::PendingOpVenue)
            .ok_or(Error::VenueChanged)?;
        let venue = Self::venue(env).ok_or(Error::YieldDisabled)?;
        if venue.pool != bound {
            return Err(Error::VenueChanged);
        }
        // Collateral reserved for queued withdrawal tickets never goes to yield.
        let global = Self::load_global(env)?;
        if Self::idle(env, &global).saturating_sub(amount) < Self::reserved(env) {
            return Err(Error::CapitalReserved);
        }
        // Enabled, impairment, allocation cap and the idle floor.
        Self::supply_to_yield(env, amount)
    }

    fn apply_set_drawdown_config(env: &Env, max_drawdown: i128, window_days: u32) -> Result<(), Error> {
        Self::validate_drawdown_config(max_drawdown, window_days)?;
        let old_cfg: Option<DrawdownConfig> = env.storage().instance().get(&DataKey::DrawdownCfg);
        let now_day = env.ledger().timestamp() / DAY_SECONDS;
        let days = match (old_cfg, env.storage().instance().get::<_, PnlDays>(&DataKey::PnlDays)) {
            (Some(old), Some(mut days)) => {
                // Realized-loss history is carried, never wiped: an active
                // trip stays tripped and keeps the losses behind it.
                Self::advance_pnl_days(&mut days, now_day, old.window_days);
                Self::resize_pnl_days(env, &days, old.window_days, window_days)
            }
            _ => Self::empty_pnl_days(env, now_day, window_days),
        };
        env.storage().instance().set(
            &DataKey::DrawdownCfg,
            &DrawdownConfig {
                max_drawdown,
                window_days,
            },
        );
        env.storage().instance().set(&DataKey::PnlDays, &days);
        Ok(())
    }

    /// Rebuilds the PnL ring for `new_len` days, keeping the newest
    /// `min(old_len, new_len)` buckets: walks back from `head_idx`.
    fn resize_pnl_days(env: &Env, days: &PnlDays, old_len: u32, new_len: u32) -> PnlDays {
        let mut out = Self::empty_pnl_days(env, days.head_day, new_len);
        let keep = old_len.min(new_len);
        for back in 0..keep {
            let src = (days.head_idx + old_len - back) % old_len;
            let dst = (new_len - back) % new_len;
            out.amounts.set(dst, days.amounts.get(src).unwrap_or(0));
        }
        out
    }

    fn apply_reset_pnl_window(env: &Env) -> Result<(), Error> {
        // A reset must not launder an active halt.
        if Self::load_mode(env).drawdown_halt.is_some() {
            return Err(Error::DrawdownTripped);
        }
        let cfg = Self::load_drawdown_cfg(env)?;
        let head_day = env.ledger().timestamp() / DAY_SECONDS;
        env.storage().instance().set(
            &DataKey::PnlDays,
            &Self::empty_pnl_days(env, head_day, cfg.window_days),
        );
        let admin = env.storage().instance().get(&DataKey::Admin).unwrap();
        PnlWindowReset { admin }.publish(env);
        Ok(())
    }

    fn validate_drawdown_config(max_drawdown: i128, window_days: u32) -> Result<(), Error> {
        if max_drawdown <= 0 {
            return Err(Error::InvalidDrawdownConfig);
        }
        if !(1..=30).contains(&window_days) {
            return Err(Error::InvalidDrawdownConfig);
        }
        Ok(())
    }

    fn load_creation_policy(env: &Env) -> Result<CreationPolicy, Error> {
        env.storage()
            .instance()
            .get(&DataKey::CreationPolicy)
            .ok_or(Error::NotInitialized)
    }

    fn record_creation(env: &Env, policy: &CreationPolicy) -> Result<(), Error> {
        let now = env.ledger().timestamp();
        let bucket_width = (policy.creation_window_secs / CREATION_BUCKETS as u64).max(1);
        let storage = env.storage().instance();
        let old_buckets: Vec<CreationBucket> = storage
            .get(&DataKey::CreationBuckets)
            .unwrap_or_else(|| Vec::new(env));
        let mut active_buckets = Vec::new(env);
        let mut total_count = 0u32;
        for i in 0..old_buckets.len() {
            let b = old_buckets.get(i).unwrap();
            if b.bucket_start.saturating_add(policy.creation_window_secs) > now {
                total_count = total_count
                    .checked_add(b.count)
                    .ok_or(Error::CreationRateExceeded)?;
                active_buckets.push_back(b);
            }
        }
        if total_count >= policy.max_markets_per_window {
            return Err(Error::CreationRateExceeded);
        }
        let cur_start = now - (now % bucket_width);
        let mut updated = false;
        if !active_buckets.is_empty() {
            let last_idx = active_buckets.len() - 1;
            let mut last = active_buckets.get(last_idx).unwrap();
            if last.bucket_start == cur_start {
                last.count = last
                    .count
                    .checked_add(1)
                    .ok_or(Error::CreationRateExceeded)?;
                active_buckets.set(last_idx, last);
                updated = true;
            }
        }
        if !updated {
            active_buckets.push_back(CreationBucket {
                bucket_start: cur_start,
                count: 1,
            });
            while active_buckets.len() > CREATION_BUCKETS + 1 {
                active_buckets.remove(0);
            }
        }
        storage.set(&DataKey::CreationBuckets, &active_buckets);
        Ok(())
    }

    /// #320: mirrors `market_key`. Entries a non-original core wrote under
    /// `Realized(id)` before this change cannot be told apart from the
    /// original core's and are not migrated; `settle_market_on` recomputes
    /// from the core's live position and market state.
    fn realized_key(env: &Env, core: &Address, market_id: u64) -> DataKey {
        if Self::is_original_core(env, core) {
            DataKey::Realized(market_id)
        } else {
            DataKey::RealizedV2(core.clone(), market_id)
        }
    }

    fn pnl_key(env: &Env, core: &Address, market_id: u64) -> DataKey {
        if Self::is_original_core(env, core) {
            DataKey::Pnl(market_id)
        } else {
            DataKey::PnlV2(core.clone(), market_id)
        }
    }

    fn load_realized(env: &Env, core: &Address, market_id: u64) -> Realized {
        env.storage()
            .persistent()
            .get(&Self::realized_key(env, core, market_id))
            .unwrap_or_default()
    }

    fn save_realized(env: &Env, core: &Address, market_id: u64, r: &Realized) {
        let key = Self::realized_key(env, core, market_id);
        env.storage().persistent().set(&key, r);
        Self::bump_persistent(env, &key);
    }

    fn close_market_exposure(env: &Env, core: &Address, market_id: u64) {
        let mut exposure = Self::market_exposure(env, core, market_id);
        if exposure.open {
            exposure.open = false;
            Self::save_market(env, core, market_id, &exposure);
        }
    }

    fn load_pnl(env: &Env, core: &Address, market_id: u64) -> MarketPnl {
        env.storage()
            .persistent()
            .get(&Self::pnl_key(env, core, market_id))
            .unwrap_or_default()
    }

    fn save_pnl(env: &Env, core: &Address, market_id: u64, pnl: &MarketPnl) {
        let key = Self::pnl_key(env, core, market_id);
        env.storage().persistent().set(&key, pnl);
        Self::bump_persistent(env, &key);
    }

    fn bump_persistent(env: &Env, key: &DataKey) {
        env.storage()
            .persistent()
            .extend_ttl(key, BUMP_THRESHOLD, BUMP_TO);
    }

    fn record_cost(env: &Env, core: &Address, market_id: u64, amount: i128) -> Result<(), Error> {
        if amount <= 0 {
            return Ok(());
        }
        let mut pnl = Self::load_pnl(env, core, market_id);
        pnl.cost = pnl.cost.checked_add(amount).ok_or(Error::InvalidAmount)?;
        Self::save_pnl(env, core, market_id, &pnl);
        Ok(())
    }

    fn record_proceeds(
        env: &Env,
        core: &Address,
        market_id: u64,
        amount: i128,
    ) -> Result<(), Error> {
        if amount <= 0 {
            return Ok(());
        }
        let mut pnl = Self::load_pnl(env, core, market_id);
        pnl.proceeds = pnl
            .proceeds
            .checked_add(amount)
            .ok_or(Error::InvalidAmount)?;
        Self::save_pnl(env, core, market_id, &pnl);
        Ok(())
    }

    fn empty_pnl_days(env: &Env, head_day: u64, window_days: u32) -> PnlDays {
        let mut amounts = Vec::new(env);
        for _ in 0..window_days {
            amounts.push_back(0i128);
        }
        PnlDays {
            head_day,
            amounts,
            head_idx: 0,
        }
    }

    fn load_drawdown_cfg(env: &Env) -> Result<DrawdownConfig, Error> {
        env.storage()
            .instance()
            .get(&DataKey::DrawdownCfg)
            .ok_or(Error::NotInitialized)
    }

    fn advance_pnl_days(days: &mut PnlDays, now_day: u64, window_days: u32) {
        if now_day <= days.head_day {
            return;
        }
        let delta = (now_day - days.head_day) as u32;
        let steps = delta.min(window_days);
        for _ in 0..steps {
            days.head_idx = (days.head_idx + 1) % window_days;
            days.amounts.set(days.head_idx, 0i128);
        }
        days.head_day = now_day;
    }

    fn add_daily_pnl(env: &Env, pnl: i128) -> Result<(), Error> {
        let cfg = Self::load_drawdown_cfg(env)?;
        let mut pnl_days: PnlDays = env
            .storage()
            .instance()
            .get(&DataKey::PnlDays)
            .ok_or(Error::NotInitialized)?;
        let now_day = env.ledger().timestamp() / DAY_SECONDS;
        Self::advance_pnl_days(&mut pnl_days, now_day, cfg.window_days);
        let curr = pnl_days.amounts.get(pnl_days.head_idx).unwrap_or(0);
        pnl_days.amounts.set(
            pnl_days.head_idx,
            curr.checked_add(pnl).ok_or(Error::InvalidAmount)?,
        );
        env.storage().instance().set(&DataKey::PnlDays, &pnl_days);
        Ok(())
    }

    fn calc_window_pnl(env: &Env) -> Result<i128, Error> {
        let cfg = Self::load_drawdown_cfg(env)?;
        let mut pnl_days: PnlDays = env
            .storage()
            .instance()
            .get(&DataKey::PnlDays)
            .ok_or(Error::NotInitialized)?;
        let now_day = env.ledger().timestamp() / DAY_SECONDS;
        Self::advance_pnl_days(&mut pnl_days, now_day, cfg.window_days);
        let mut sum = 0i128;
        for i in 0..cfg.window_days {
            if let Some(amt) = pnl_days.amounts.get(i) {
                sum = sum.checked_add(amt).ok_or(Error::InvalidAmount)?;
            }
        }
        Ok(sum)
    }

    fn check_drawdown(env: &Env, market_id: u64) -> Result<(), Error> {
        let wpnl = Self::calc_window_pnl(env)?;
        let cfg = Self::load_drawdown_cfg(env)?;
        if wpnl < -cfg.max_drawdown {
            let mut state = Self::load_mode(env);
            if state.drawdown_halt.is_none() {
                // Halts agent openings only (`Mode::AgentsHalted`); never
                // touches the admin pause, so it cannot open
                // `emergency_withdraw` (#501).
                state.drawdown_halt = Some(env.ledger().timestamp());
                Self::save_mode(env, state, Symbol::new(env, "drawdown"));
                let now_day = env.ledger().timestamp() / DAY_SECONDS;
                let window_start_day = now_day.saturating_sub((cfg.window_days - 1) as u64);
                DrawdownPause {
                    realized_loss: -wpnl,
                    window_start_day,
                    triggered_by_market: market_id,
                }
                .publish(env);
            }
        }
        Ok(())
    }

    fn try_realize(env: &Env, core: &Address, market_id: u64) -> Result<(), Error> {
        // #351: a closed market reads as empty; book its sweep proceeds
        // first or the whole cost would be realized as a loss.
        if Self::is_closed(env, core, market_id) {
            return Self::settle_closed(env, core, market_id).map(|_| ());
        }
        Self::realize_if_empty(env, core, market_id)
    }

    fn realize_if_empty(env: &Env, core: &Address, market_id: u64) -> Result<(), Error> {
        let client = MarketCoreClient::new(env, core);
        let m = core_call(client.try_get_market(&market_id))?;
        if matches!(m.status, MarketStatus::Open) {
            return Ok(());
        }
        let treasury_addr = env.current_contract_address();
        let pos = core_call(client.try_get_position(&market_id, &treasury_addr))?;
        let lp_settled = m.creator != treasury_addr || m.lp_claimed;
        if pos.yes == 0 && pos.no == 0 && lp_settled {
            Self::realize_pnl(env, core, market_id)?;
        }
        Ok(())
    }

    fn realize_pnl(env: &Env, core: &Address, market_id: u64) -> Result<(), Error> {
        {
            let mut pnl = Self::load_pnl(env, core, market_id);
            if !pnl.realized {
                let net_pnl = pnl
                    .proceeds
                    .checked_sub(pnl.cost)
                    .ok_or(Error::InvalidAmount)?;
                Self::add_daily_pnl(env, net_pnl)?;
                pnl.realized = true;
                Self::save_pnl(env, core, market_id, &pnl);
                PnlRealized {
                    market_id,
                    cost: pnl.cost,
                    proceeds: pnl.proceeds,
                    pnl: net_pnl,
                }
                .publish(env);
                Self::check_drawdown(env, market_id)?;
            }
        }
        Ok(())
    }

    /// Converts Blend bToken supply shares to underlying collateral via `b_rate`,
    /// rounding down (floor) so NAV never overstates vault value (#361).
    pub(crate) fn blend_supply_to_underlying(
        b_tokens: i128,
        b_rate: i128,
        scalar: i128,
    ) -> Result<i128, Error> {
        if b_tokens < 0 || b_rate < 0 || scalar <= 0 {
            return Err(Error::InvalidAmount);
        }
        if b_tokens == 0 || b_rate == 0 {
            return Ok(0);
        }
        b_tokens
            .checked_mul(b_rate)
            .map(|p| p / scalar)
            .ok_or(Error::InvalidAmount)
    }

    /// Applies an admin-configured haircut in basis points to underlying yield
    /// value, flooring the result so NAV remains conservative (#361).
    pub(crate) fn apply_yield_haircut(underlying: i128, haircut_bps: u32) -> Result<i128, Error> {
        if underlying < 0 || haircut_bps > 10_000 {
            return Err(Error::InvalidAmount);
        }
        let keep_bps = (10_000u32 - haircut_bps) as i128;
        underlying
            .checked_mul(keep_bps)
            .map(|p| p / 10_000)
            .ok_or(Error::InvalidAmount)
    }

    fn yield_value(env: &Env) -> i128 {
        let storage = env.storage().instance();
        let venue: YieldVenue = match storage.get(&DataKey::YieldVenue) {
            Some(v) => v,
            None => return 0,
        };
        let client = BlendPoolClient::new(env, &venue.pool);
        let treasury = env.current_contract_address();
        match client.try_get_positions(&treasury) {
            Ok(Ok(pos)) => pos.supply_shares,
            _ => 0,
        }
    }

    // ----- Blend liquidity policy (#366) --------------------------------------

    /// Most tickets one `rebalance_yield` may pay, bounding its footprint (#366).
    const MAX_REBALANCE_TICKETS: u32 = 8;

    fn load_liquidity_policy(env: &Env) -> LiquidityPolicy {
        env.storage()
            .instance()
            .get(&DataKey::LiquidityPolicy)
            .unwrap_or(LiquidityPolicy {
                target_idle_bps: 1_500,
                low_bps: 1_000,
                high_bps: 2_500,
                min_idle: 0,
                max_failures: 3,
                failure_window_secs: 3_600,
            })
    }

    fn validate_liquidity_policy(policy: &LiquidityPolicy) -> Result<(), Error> {
        if !(policy.low_bps < policy.target_idle_bps
            && policy.target_idle_bps < policy.high_bps
            && policy.high_bps <= BPS as u32)
            || policy.min_idle < 0
            || policy.max_failures == 0
            || policy.failure_window_secs == 0
        {
            return Err(Error::InvalidLiquidityPolicy);
        }
        Ok(())
    }

    fn venue(env: &Env) -> Option<YieldVenue> {
        env.storage().instance().get(&DataKey::YieldVenue)
    }

    fn load_venue_health(env: &Env) -> VenueHealth {
        env.storage()
            .instance()
            .get(&DataKey::VenueHealth)
            .unwrap_or(VenueHealth {
                failures: 0,
                window_start: env.ledger().timestamp(),
                impaired: false,
            })
    }

    /// Books one recall outcome into the venue's health record. A short or
    /// failed recall (`got < want`) counts; a full recall resets the window
    /// and clears an existing impairment (#366).
    fn note_recall(env: &Env, got: i128, want: i128, policy: &LiquidityPolicy) -> bool {
        let mut health = Self::load_venue_health(env);
        let now = env.ledger().timestamp();
        if now.saturating_sub(health.window_start) > policy.failure_window_secs {
            health.failures = 0;
            health.window_start = now;
        }
        let impaired;
        if got >= want {
            health.failures = 0;
            health.window_start = now;
            impaired = false;
        } else {
            health.failures = health.failures.saturating_add(1);
            impaired = health.failures >= policy.max_failures;
        }
        let was_impaired = health.impaired;
        health.impaired = impaired || health.impaired;
        env.storage().instance().set(&DataKey::VenueHealth, &health);
        if health.impaired != was_impaired {
            VenueImpaired {
                impaired: health.impaired,
                failures: health.failures,
            }
            .publish(env);
        }
        health.impaired
    }

    /// Underlying the pool could actually return for `collateral` right now,
    /// or `None` when the reserve read itself fails (#366: fail closed on the
    /// amount, never by trapping — the caller then asks for the full want).
    fn pool_available(env: &Env, venue: &YieldVenue, collateral: &Address) -> Option<i128> {
        let client = BlendPoolClient::new(env, &venue.pool);
        match client.try_available(collateral) {
            Ok(Ok(v)) => Some(v.max(0)),
            _ => None,
        }
    }

    /// Shared supply path for admin `allocate_to_yield` and the keeper's
    /// excess sweep. Enforces the venue's enabled/health state, the
    /// allocation cap, and the idle floor (`max_daily` and the policy's
    /// `min_idle`), so keeper supply stays strictly inside admin policy (#366).
    fn supply_to_yield(env: &Env, amount: i128) -> Result<(), Error> {
        Self::gate(env, Op::YieldAllocate)?;
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let venue = Self::venue(env).ok_or(Error::YieldDisabled)?;
        if !venue.enabled {
            return Err(Error::YieldDisabled);
        }
        if Self::load_venue_health(env).impaired {
            return Err(Error::VenueImpaired);
        }
        let principal = Self::yield_principal(env);
        let new_principal = principal.checked_add(amount).ok_or(Error::InvalidAmount)?;
        if new_principal > venue.max_allocation {
            return Err(Error::YieldCapExceeded);
        }
        let global = Self::load_global(env)?;
        let policy = Self::load_liquidity_policy(env);
        let floor = global.max_daily.max(policy.min_idle);
        let liquid = Self::idle(env, &global);
        if liquid.saturating_sub(amount) < floor {
            return Err(Error::DailyCapExceeded);
        }
        let treasury = env.current_contract_address();
        Self::authorize_transfer(env, &global.collateral, &treasury, &venue.pool, amount);
        let client = BlendPoolClient::new(env, &venue.pool);
        let mut requests = Vec::new(env);
        requests.push_back(BlendRequest {
            request_type: BLEND_REQUEST_SUPPLY,
            address: global.collateral.clone(),
            amount,
        });
        if client
            .try_submit(&treasury, &treasury, &treasury, &requests)
            .is_err()
        {
            return Err(Error::YieldWithdrawFailed);
        }
        env.storage()
            .instance()
            .set(&DataKey::YieldPrincipal, &new_principal);
        YieldAllocated {
            pool: venue.pool,
            amount,
            principal: new_principal,
        }
        .publish(env);
        Ok(())
    }

    /// Asks the pool for at most `want` underlying and books the balance
    /// delta actually received (#366). `ask` is capped by the pool's
    /// available liquidity when the reserve read succeeds, rounded up one
    /// unit for bToken rounding, and `YieldPrincipal` is reduced by the
    /// measured delta — never by the requested amount. A pool that traps
    /// fails the recall with `YieldWithdrawFailed`; a short recall is a
    /// success that returns less than `want`.
    fn recall_up_to(
        env: &Env,
        global: &GlobalConfig,
        venue: &YieldVenue,
        want: i128,
        reason: &str,
    ) -> Result<i128, Error> {
        if want <= 0 {
            return Ok(0);
        }
        let policy = Self::load_liquidity_policy(env);
        let treasury = env.current_contract_address();
        let idle_before = Self::idle(env, global);
        let principal = Self::yield_principal(env);
        if principal <= 0 {
            return Ok(0);
        }
        // Ask one unit above the need: bToken burns round against us.
        let mut ask = want.saturating_add(1);
        if let Some(available) = Self::pool_available(env, venue, &global.collateral) {
            ask = ask.min(available.saturating_add(1));
        }
        let mut got = 0;
        if ask > 0 {
            let client = BlendPoolClient::new(env, &venue.pool);
            let mut requests = Vec::new(env);
            requests.push_back(BlendRequest {
                request_type: BLEND_REQUEST_WITHDRAW,
                address: global.collateral.clone(),
                amount: ask,
            });
            if client
                .try_submit(&treasury, &treasury, &treasury, &requests)
                .is_err()
            {
                Self::note_recall(env, 0, want, &policy);
                return Err(Error::YieldWithdrawFailed);
            }
            let idle_after = Self::idle(env, global);
            got = idle_after.saturating_sub(idle_before).max(0).min(principal);
        }
        let new_principal = principal.saturating_sub(got).max(0);
        env.storage()
            .instance()
            .set(&DataKey::YieldPrincipal, &new_principal);
        YieldRecalled {
            pool: venue.pool.clone(),
            amount: got,
            requested: want,
            principal: new_principal,
            reason: Symbol::new(env, reason),
        }
        .publish(env);
        Self::note_recall(env, got, want, &policy);
        Ok(got)
    }

    /// One spendability gate for every path that spends idle capital (#366):
    /// recall enough to cover `amount` **plus the withdrawal queue's
    /// reservation**, then refuse only when the pool genuinely cannot
    /// provide it. Replaces the mis-ordered `ensure_unreserved` before
    /// `ensure_liquid` pairs, which failed buys with `CapitalReserved`
    /// even when a recall could have covered both the trade and the queue.
    fn ensure_spendable(env: &Env, global: &GlobalConfig, amount: i128) -> Result<(), Error> {
        let reserved = Self::reserved(env);
        let idle = Self::idle(env, global);
        if idle < amount.saturating_add(reserved) {
            if let Some(venue) = Self::venue(env) {
                let want = amount.saturating_add(reserved).saturating_sub(idle);
                Self::recall_up_to(env, global, &venue, want, "jit")?;
            }
        }
        let idle = Self::idle(env, global);
        if idle.saturating_sub(amount) < reserved {
            return Err(Error::CapitalReserved);
        }
        if idle < amount {
            return Err(Error::InsufficientBalance);
        }
        Ok(())
    }

    /// Pays queued withdrawal tickets head-first from idle (#366). Delegates
    /// to the #277 window drain, which is already strictly FIFO (only the
    /// head window is ever paid) and never fails the caller; `max_tickets`
    /// bounds the ids touched.
    fn serve_queue(env: &Env, global: &GlobalConfig, max_tickets: u32) -> i128 {
        Self::drain_queue(env, global, max_tickets.max(1))
    }

    fn market_exposure(env: &Env, core: &Address, market_id: u64) -> MarketExposure {
        env.storage()
            .persistent()
            .get(&Self::market_key(env, core, market_id))
            .unwrap_or(MarketExposure {
                amount: 0,
                open: false,
            })
    }

    fn save_market(env: &Env, core: &Address, market_id: u64, exposure: &MarketExposure) {
        let was_open = Self::market_exposure(env, core, market_id).open;
        Self::put_persistent(env, &Self::market_key(env, core, market_id), exposure);
        // #320: count open exposures per core when `open` flips.
        if was_open != exposure.open {
            let _ = Self::update_core(env, core, |st| {
                if exposure.open {
                    st.open_exposures += 1;
                } else {
                    st.open_exposures = st.open_exposures.saturating_sub(1);
                }
                Ok(())
            });
        }
    }

    // ----- per-core accounting (#320) -------------------------------------------

    fn core_state(env: &Env, core: &Address) -> CoreAccounting {
        env.storage()
            .persistent()
            .get(&DataKey::CoreState(core.clone()))
            .unwrap_or_default()
    }

    /// Applies `f` to `core`'s counters. A no-op until the counters are
    /// initialized, so the backfill never double counts.
    fn update_core(
        env: &Env,
        core: &Address,
        f: impl FnOnce(&mut CoreAccounting) -> Result<(), Error>,
    ) -> Result<(), Error> {
        if !env
            .storage()
            .instance()
            .get::<_, bool>(&DataKey::AccountingInitialized)
            .unwrap_or(false)
        {
            return Ok(());
        }
        let mut st = Self::core_state(env, core);
        f(&mut st)?;
        Self::put_persistent(env, &DataKey::CoreState(core.clone()), &st);
        Ok(())
    }

    /// Appends `core` to `KnownCores` (bounded by `MAX_KNOWN_CORES`).
    fn note_known_core(env: &Env, core: &Address) -> Result<(), Error> {
        let mut known = Self::known_cores(env.clone());
        if known.contains(core) {
            return Ok(());
        }
        if known.len() >= MAX_KNOWN_CORES {
            return Err(Error::TooManyCores);
        }
        known.push_back(core.clone());
        env.storage().instance().set(&DataKey::KnownCores, &known);
        Ok(())
    }

    /// While paused, drops `core`'s index entries whose market can no longer
    /// be read from `core`, closing their exposure (#320).
    fn drop_unreadable_entries(env: &Env, core: &Address) -> Result<(), Error> {
        let client = MarketCoreClient::new(env, core);
        let mut i = 0;
        while i < Self::open_count(env) {
            let Some(entry) = env
                .storage()
                .persistent()
                .get::<_, OpenMarket>(&DataKey::OpenMarketAt(i))
            else {
                i += 1;
                continue;
            };
            if entry.core == *core && !matches!(client.try_get_market(&entry.market_id), Ok(Ok(_)))
            {
                Self::close_market_exposure(env, core, entry.market_id);
                Self::index_remove(env, core, entry.market_id)?;
                IndexEntryDropped {
                    core: core.clone(),
                    market_id: entry.market_id,
                }
                .publish(env);
                // swap-and-pop moved another entry into slot `i`.
                continue;
            }
            i += 1;
        }
        Ok(())
    }
}

impl Treasury {
    // ----- trace helpers -------------------------------------------------------

    fn load_trace_policy_config(env: &Env) -> TracePolicyConfig {
        env.storage()
            .instance()
            .get(&DataKey::TracePolicy)
            .unwrap_or(TracePolicyConfig {
                policy: TracePolicy::Off,
                max_trace_age_ledgers: 120,
            })
    }

    fn get_registry(env: &Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::Registry)
    }

    fn is_trace_policy_tightening(
        old: &TracePolicyConfig,
        new: &TracePolicyConfig,
        old_registry: &Option<Address>,
        new_registry: &Option<Address>,
    ) -> bool {
        let rank = |p: &TracePolicy| match p {
            TracePolicy::Off => 0i32,
            TracePolicy::Optional => 1i32,
            TracePolicy::Required => 2i32,
        };
        let policy_tightened = rank(&new.policy) >= rank(&old.policy);
        let age_tightened = new.max_trace_age_ledgers <= old.max_trace_age_ledgers;
        let registry_tightened = match (old_registry, new_registry) {
            (None, Some(_)) => true,
            (Some(a), Some(b)) if a == b => true,
            (Some(_), Some(_)) => false,
            (_, None) => false,
        };
        policy_tightened
            && age_tightened
            && registry_tightened
            && (rank(&new.policy) > rank(&old.policy)
                || new.max_trace_age_ledgers < old.max_trace_age_ledgers
                || (old_registry.is_none() && new_registry.is_some()))
    }

    fn require_registry_active(env: &Env, agent: &Address) -> Result<(), Error> {
        let Some(registry) = Self::get_registry(env) else {
            return Ok(());
        };
        let args = vec![env, agent.clone().into_val(env)];
        let record: Option<AgentRecord> = match env
            .try_invoke_contract::<Option<AgentRecord>, soroban_sdk::Error>(
                &registry,
                &Symbol::new(env, "get_agent"),
                args,
            ) {
            Ok(Ok(v)) => v,
            _ => return Err(Error::TraceRegistryCallFailed),
        };
        match record {
            Some(r) if matches!(r.status, AgentStatus::Active) => Ok(()),
            _ => Err(Error::Unauthorized),
        }
    }

    fn outcome_tag(outcome: &Outcome) -> u32 {
        match outcome {
            Outcome::Yes => 0,
            Outcome::No => 1,
        }
    }

    fn push_u64_be(env: &Env, out: &mut Bytes, value: u64) {
        out.append(&Bytes::from_slice(env, &value.to_be_bytes()));
    }

    fn push_u32_be(env: &Env, out: &mut Bytes, value: u32) {
        out.append(&Bytes::from_slice(env, &value.to_be_bytes()));
    }

    fn push_i128_be(env: &Env, out: &mut Bytes, value: i128) {
        out.append(&Bytes::from_slice(env, &value.to_be_bytes()));
    }

    fn decision_hash_buy(
        env: &Env,
        market_id: u64,
        outcome: &Outcome,
        collateral_in: i128,
        min_shares_out: i128,
        limit_price_bps: u32,
        deadline: u64,
    ) -> BytesN<32> {
        let mut pre = Bytes::from_slice(env, DECISION_DOMAIN);
        Self::push_u64_be(env, &mut pre, market_id);
        Self::push_u32_be(env, &mut pre, 2); // Buy action tag
        Self::push_u32_be(env, &mut pre, Self::outcome_tag(outcome));
        Self::push_i128_be(env, &mut pre, collateral_in);
        Self::push_i128_be(env, &mut pre, min_shares_out);
        Self::push_u32_be(env, &mut pre, limit_price_bps);
        Self::push_u64_be(env, &mut pre, deadline);
        env.crypto().sha256(&pre).into()
    }

    fn decision_hash_sell(
        env: &Env,
        market_id: u64,
        outcome: &Outcome,
        collateral_out: i128,
        max_shares_in: i128,
        limit_price_bps: u32,
        deadline: u64,
    ) -> BytesN<32> {
        let mut pre = Bytes::from_slice(env, DECISION_DOMAIN);
        Self::push_u64_be(env, &mut pre, market_id);
        Self::push_u32_be(env, &mut pre, 3); // Sell action tag
        Self::push_u32_be(env, &mut pre, Self::outcome_tag(outcome));
        Self::push_i128_be(env, &mut pre, collateral_out);
        Self::push_i128_be(env, &mut pre, max_shares_in);
        Self::push_u32_be(env, &mut pre, limit_price_bps);
        Self::push_u64_be(env, &mut pre, deadline);
        env.crypto().sha256(&pre).into()
    }

    fn consume_trace_for_action(
        env: &Env,
        agent: &Address,
        market_id: u64,
        action: &TraceAction,
        trace_id: u64,
        expected_decision: BytesN<32>,
    ) -> Result<(), Error> {
        let cfg = Self::load_trace_policy_config(env);
        let Some(registry) = Self::get_registry(env) else {
            return if cfg.policy == TracePolicy::Required {
                Err(Error::TraceRequired)
            } else {
                Ok(())
            };
        };
        let consumer = env.current_contract_address();
        let args = vec![
            env,
            consumer.into_val(env),
            trace_id.into_val(env),
            agent.clone().into_val(env),
            market_id.into_val(env),
            action.clone().into_val(env),
            cfg.max_trace_age_ledgers.into_val(env),
        ];
        let info: TraceConsumeInfo = match env.try_invoke_contract::<_, soroban_sdk::Error>(
            &registry,
            &Symbol::new(env, "consume_trace_for"),
            args,
        ) {
            Ok(Ok(v)) => v,
            Ok(Err(_)) => return Err(Error::TraceRegistryCallFailed),
            Err(Ok(e)) => return Err(Self::map_registry_trace_error(e)),
            Err(Err(_)) => return Err(Error::TraceRegistryCallFailed),
        };
        match info.decision {
            Some(d) if d == expected_decision => Ok(()),
            _ => Err(Error::TraceDecisionMismatch),
        }
    }

    /// Maps a reasoning-registry contract error (ADR 0006: `3001..=3999`) to
    /// a treasury error, so a refused trade says why (#502, #504, #505).
    ///
    /// Anything the registry should never return to a well-wired consumer
    /// (including `Unauthorized`: the treasury is not a registered consumer)
    /// is `TraceRegistryCallFailed`, a wiring problem rather than a property
    /// of the trace.
    fn map_registry_trace_error(e: soroban_sdk::Error) -> Error {
        if !e.is_type(soroban_sdk::xdr::ScErrorType::Contract) {
            return Error::TraceRegistryCallFailed;
        }
        match e.get_code() {
            REG_ALREADY_CONSUMED => Error::TraceConsumed,
            REG_TOO_OLD | REG_REVEALED_LATE => Error::TraceStale,
            REG_AGENT_MISMATCH => Error::TraceAgentMismatch,
            REG_DECISION_MISSING => Error::TraceDecisionMismatch,
            REG_TRACE_MISMATCH | REG_TRACE_NOT_FOUND => Error::TraceMismatch,
            REG_TRACE_FLAGGED => Error::TraceFlagged,
            REG_AGENT_NOT_ACTIVE => Error::TraceAgentInactive,
            REG_TRACE_AGENT_REVOKED => Error::TraceAgentRevoked,
            REG_TRACE_KEY_COMPROMISED => Error::TraceKeyCompromised,
            REG_REVEAL_PENALTY => Error::TraceRevealPenalty,
            _ => Error::TraceRegistryCallFailed,
        }
    }
}

#[cfg(test)]
mod test {
    extern crate std;

    use super::*;
    use soroban_sdk::{
        testutils::{Address as _, Ledger, MockAuth, MockAuthInvoke},
        token::StellarAssetClient,
        BytesN, String,
    };

    // ---- dual registration of market-core (coverage, issue #75) ---------------
    //
    // The wasm copy is what ships and what ADR 0002 requires the contract to be
    // *built* against, but code running inside the wasm VM is invisible to
    // `cargo llvm-cov`. A native `market-core` registration (a dev-dependency:
    // the duplicate `__constructor` export that forbids this in the wasm build
    // does not exist in a native test binary) runs the same scenarios as host
    // code. `MARKET_CORE_IMPL=native cargo test` flips the whole suite;
    // `both_modes!` pins individual scenarios to both.

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum McImpl {
        Wasm,
        Native,
    }

    std::thread_local! {
        static MC_OVERRIDE: core::cell::Cell<Option<McImpl>> = const { core::cell::Cell::new(None) };
    }

    fn mc_impl() -> McImpl {
        MC_OVERRIDE.with(|c| c.get()).unwrap_or_else(|| {
            match std::env::var("MARKET_CORE_IMPL").as_deref() {
                Ok("native") => McImpl::Native,
                _ => McImpl::Wasm,
            }
        })
    }

    /// Runs `f` with market-core registered as `how`, restoring the previous
    /// choice even if `f` panics.
    fn with_market_core<R>(how: McImpl, f: impl FnOnce() -> R) -> R {
        struct Restore(Option<McImpl>);
        impl Drop for Restore {
            fn drop(&mut self) {
                MC_OVERRIDE.with(|c| c.set(self.0));
            }
        }
        let _restore = Restore(MC_OVERRIDE.with(|c| c.replace(Some(how))));
        f()
    }

    /// `(admin, collateral, treasury, resolver, default_fee_bps, protocol_share_bps)`.
    fn register_market_core(
        env: &Env,
        args: (Address, Address, Address, Address, u32, u32),
    ) -> Address {
        match mc_impl() {
            McImpl::Wasm => env.register(market_core::WASM, args),
            McImpl::Native => env.register(
                ::market_core_native::MarketCore,
                ::market_core_native::MarketCoreArgs::__constructor(
                    &args.0, &args.1, &args.2, &args.3, &args.4, &args.5,
                ),
            ),
        }
    }

    /// Re-runs existing scenario tests (`#[test]` functions are plain functions
    /// too) once per market-core registration, as `<name>::wasm` and
    /// `<name>::native`.
    macro_rules! both_modes {
        ($($name:ident),+ $(,)?) => {$(
            mod $name {
                #[test]
                fn wasm() {
                    super::with_market_core(super::McImpl::Wasm, super::$name);
                }
                #[test]
                fn native() {
                    super::with_market_core(super::McImpl::Native, super::$name);
                }
            }
        )+};
    }

    // Comfortably past every timestamp advance the tests make, so a market
    // never closes out from under a trade mid-test.
    const MARKET_CLOSE: u64 = 1_000 + 30 * DAY_SECONDS;

    const DELAY: u64 = MIN_CONFIG_DELAY;
    const PERMISSIVE: PricePolicy = PricePolicy {
        max_buy_price_bps: 10_000,
        min_sell_price_bps: 0,
        max_impact_bps: 10_000,
        max_slippage_bps: 9_999,
    };

    /// Writes a price policy straight into storage, bypassing the timelock.
    fn install_price_policy(env: &Env, treasury: &Address, policy: PricePolicy) {
        env.as_contract(treasury, || {
            env.storage().instance().set(&DataKey::PricePolicy, &policy);
        });
    }

    struct Fixture {
        env: Env,
        admin: Address,
        agent: Address,
        treasury: TreasuryClient<'static>,
        treasury_id: Address,
        token: Address,
        market_core: MarketCoreClient<'static>,
        market_id: u64,
    }

    /// Runs a delayed admin op the way production does (#500): propose as
    /// admin, move the clock past `config_delay()`, execute permissionlessly.
    fn try_run_op(f: &Fixture, op: AdminOp) -> Result<(), Error> {
        let kind = op.kind();
        f.treasury.propose_op(&op);
        let p = f.treasury.pending_op(&kind).unwrap();
        if f.env.ledger().timestamp() < p.executable_at {
            f.env.ledger().set_timestamp(p.executable_at);
        }
        match f.treasury.try_execute_op(&kind) {
            Ok(_) => Ok(()),
            Err(Ok(e)) => Err(e),
            Err(Err(e)) => panic!("execute_op host error: {e:?}"),
        }
    }

    fn run_op(f: &Fixture, op: AdminOp) {
        try_run_op(f, op).unwrap();
    }

    /// Moves collateral out of the treasury to shrink idle liquidity in
    /// tests (there is no admin withdraw since #500).
    fn drain_idle(f: &Fixture, amount: i128) {
        let sink = Address::generate(&f.env);
        f.env.as_contract(&f.treasury_id, || {
            token::TokenClient::new(&f.env, &f.token).transfer(&f.treasury_id, &sink, &amount);
        });
    }

    fn fixture() -> Fixture {
        fixture_with_caps(
            20 * 10_000_000_i128,
            50 * 10_000_000_i128,
            60 * 10_000_000_i128,
        )
    }

    fn fixture_with_caps(max_trade: i128, max_market: i128, max_daily: i128) -> Fixture {
        fixture_with_net_cap(max_trade, max_market, max_daily, max_daily)
    }

    fn fixture_with_net_cap(
        max_trade: i128,
        max_market: i128,
        max_daily: i128,
        max_net_exposure: i128,
    ) -> Fixture {
        fixture_full(max_trade, max_market, max_daily, max_net_exposure, true)
    }

    fn fixture_with_policy(
        max_trade: i128,
        max_market: i128,
        max_daily: i128,
        policy: CreationPolicy,
    ) -> Fixture {
        fixture_full_with_policy(max_trade, max_market, max_daily, max_daily, true, policy)
    }

    fn fixture_full(
        max_trade: i128,
        max_market: i128,
        max_daily: i128,
        max_net_exposure: i128,
        prefund: bool,
    ) -> Fixture {
        let default_policy = CreationPolicy {
            max_seed: max_trade,
            max_markets_per_window: 100,
            creation_window_secs: 86_400,
            min_close_horizon: 60,
            max_close_horizon: 365 * DAY_SECONDS,
            allowed_categories: 0x3F,
        };
        fixture_full_with_policy(
            max_trade,
            max_market,
            max_daily,
            max_net_exposure,
            prefund,
            default_policy,
        )
    }

    fn fixture_full_with_policy(
        max_trade: i128,
        max_market: i128,
        max_daily: i128,
        max_net_exposure: i128,
        prefund: bool,
        creation_policy: CreationPolicy,
    ) -> Fixture {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(1_000);
        let admin = Address::generate(&env);
        let agent = Address::generate(&env);
        let creator = Address::generate(&env);
        let treasury_id = Address::generate(&env);
        let collateral = env.register_stellar_asset_contract_v2(admin.clone());
        let token = StellarAssetClient::new(&env, &collateral.address());
        token.mint(&creator, &(1_000 * 10_000_000_i128));
        // Treasury needs real capital: agent_buy/agent_create_market move
        // actual SEP-41 balance, they are not just an advisory cap check.
        if prefund {
            token.mint(&treasury_id, &(1_000 * 10_000_000_i128));
        }

        let resolver = Address::generate(&env);
        let market_core_id = register_market_core(
            &env,
            (
                admin.clone(),
                collateral.address(),
                treasury_id.clone(),
                resolver.clone(),
                100u32,
                // Protocol keeps the whole fee; treasury tests only exercise
                // protocol-side sweeps.
                10_000u32,
            ),
        );
        let market_core = MarketCoreClient::new(&env, &market_core_id);
        let market_id = market_core.create_market(
            &creator,
            &BytesN::from_array(&env, &[11u8; 32]),
            &BytesN::from_array(&env, &[111u8; 32]),
            &String::from_str(&env, "ipfs://treasury-market"),
            &Category::Crypto,
            &MARKET_CLOSE,
            &(100 * 10_000_000_i128),
            &5000u32,
        );
        let max_drawdown = max_daily * 10;
        let window_days = 7u32;
        let treasury = env.register_at(
            &treasury_id,
            Treasury,
            TreasuryArgs::__constructor(
                &admin,
                &agent,
                &collateral.address(),
                &market_core_id,
                &max_trade,
                &max_market,
                &max_daily,
                &max_net_exposure,
                &DELAY,
                &max_drawdown,
                &window_days,
                &creation_policy,
            ),
        );
        // Most tests exercise caps, not prices: lift the price limits (the
        // price-policy tests install their own).
        install_price_policy(&env, &treasury, PERMISSIVE);
        Fixture {
            env: env.clone(),
            admin,
            agent,
            treasury: TreasuryClient::new(&env, &treasury),
            treasury_id,
            token: collateral.address(),
            market_core,
            market_id,
        }
    }

    /// ADR 0006 reserves `2001..=2999` for this contract. Parses the enum out
    /// of the source so a variant added without a unique in-range code fails.
    #[test]
    fn treasury_error_codes_are_unique_and_in_range() {
        let source = include_str!("lib.rs");
        let enum_src = source
            .split("pub enum Error {")
            .nth(1)
            .and_then(|rest| rest.split("\n}").next())
            .expect("Error enum must be present in lib.rs");
        let mut codes = std::vec::Vec::new();
        for line in enum_src.lines() {
            let trimmed = line.trim();
            if trimmed.starts_with('/') {
                continue;
            }
            let Some((name, rest)) = trimmed.split_once(" = ") else {
                continue;
            };
            if name.is_empty() || !rest.contains(',') {
                continue;
            }
            let literal: u32 = rest
                .split(',')
                .next()
                .expect("discriminant")
                .trim()
                .parse()
                .unwrap_or_else(|_| panic!("{name} must have a literal numeric discriminant"));
            codes.push(literal);
        }
        assert!(!codes.is_empty(), "no error variants parsed");
        let mut sorted = codes.clone();
        sorted.sort_unstable();
        sorted.dedup();
        assert_eq!(
            sorted.len(),
            codes.len(),
            "duplicate treasury error discriminants: {codes:?}"
        );
        assert!(
            codes.iter().all(|c| *c > TREASURY_ERROR_BASE && *c <= 2999),
            "treasury error codes must sit in 2001..=2999: {codes:?}"
        );
    }

    #[test]
    fn enforces_caps_and_closes_exposure() {
        let f = fixture();
        f.treasury.agent_buy(
            &f.agent,
            &f.market_id,
            &Outcome::Yes,
            &(20 * 10_000_000_i128),
            &0,
        );
        assert!(f
            .treasury
            .try_agent_buy(
                &f.agent,
                &f.market_id,
                &Outcome::Yes,
                &(20 * 10_000_000_i128),
                &0
            )
            .is_ok());
        assert_eq!(
            f.treasury.try_agent_buy(
                &f.agent,
                &f.market_id,
                &Outcome::Yes,
                &(20 * 10_000_000_i128),
                &0
            ),
            Err(Ok(Error::MarketCapExceeded))
        );
        assert_eq!(
            f.treasury.try_close_trade(&f.agent, &f.market_id),
            Ok(Ok(40 * 10_000_000_i128))
        );
        assert!(f.treasury.daily_usage().amount == 40 * 10_000_000_i128);
    }

    #[test]
    fn rejects_trade_above_single_trade_cap() {
        let f = fixture();
        assert_eq!(
            f.treasury.try_agent_buy(
                &f.agent,
                &f.market_id,
                &Outcome::Yes,
                &(21 * 10_000_000_i128),
                &0
            ),
            Err(Ok(Error::TradeCapExceeded))
        );
    }

    #[test]
    fn rejects_trade_above_daily_cap() {
        let f = fixture();
        f.treasury.agent_buy(
            &f.agent,
            &f.market_id,
            &Outcome::Yes,
            &(20 * 10_000_000_i128),
            &0,
        );
        f.treasury.close_trade(&f.agent, &f.market_id);
        let second_market = f.market_core.create_market(
            &f.market_core.get_market(&f.market_id).creator,
            &BytesN::from_array(&f.env, &[12u8; 32]),
            &BytesN::from_array(&f.env, &[112u8; 32]),
            &String::from_str(&f.env, "ipfs://treasury-market-2"),
            &Category::Crypto,
            &MARKET_CLOSE,
            &(100 * 10_000_000_i128),
            &5000u32,
        );
        f.treasury.agent_buy(
            &f.agent,
            &second_market,
            &Outcome::Yes,
            &(20 * 10_000_000_i128),
            &0,
        );
        f.treasury.close_trade(&f.agent, &second_market);
        f.treasury.agent_buy(
            &f.agent,
            &f.market_id,
            &Outcome::Yes,
            &(20 * 10_000_000_i128),
            &0,
        );
        f.treasury.close_trade(&f.agent, &f.market_id);
        // 60 already used today (the daily cap); one more real trade of any
        // size must be rejected for exceeding it.
        assert_eq!(
            f.treasury.try_agent_buy(
                &f.agent,
                &f.market_id,
                &Outcome::Yes,
                &(10 * 10_000_000_i128),
                &0
            ),
            Err(Ok(Error::DailyCapExceeded))
        );
    }

    /// Replaces the old `daily_cap_resets_after_one_day`, which pinned the
    /// fixed window's reset. With 25 hourly buckets a trade from hour 0 still
    /// counts exactly 24h later (hour 24's window is hours 0..=24) and only
    /// drops out once the head reaches hour 25.
    #[test]
    fn daily_cap_frees_capacity_after_window_slides() {
        let f = fixture();
        f.treasury.agent_buy(
            &f.agent,
            &f.market_id,
            &Outcome::Yes,
            &(20 * 10_000_000_i128),
            &0,
        );
        f.treasury.close_trade(&f.agent, &f.market_id);
        f.env.ledger().set_timestamp(1_000 + DAY_SECONDS);
        f.treasury.agent_buy(
            &f.agent,
            &f.market_id,
            &Outcome::Yes,
            &(20 * 10_000_000_i128),
            &0,
        );
        assert_eq!(f.treasury.daily_usage().amount, 40 * 10_000_000_i128);
        f.env.ledger().set_timestamp(25 * BUCKET_SECONDS);
        assert_eq!(f.treasury.daily_usage().amount, 20 * 10_000_000_i128);
    }

    #[test]
    fn collects_market_fees_into_treasury() {
        let f = fixture();
        let trader = Address::generate(&f.env);
        StellarAssetClient::new(&f.env, &f.token).mint(&trader, &(100 * 10_000_000_i128));
        let market = f.market_core.get_market(&f.market_id);
        let trader_token = soroban_sdk::token::TokenClient::new(&f.env, &f.token);
        let before = trader_token.balance(&trader);
        f.market_core.buy(
            &trader,
            &f.market_id,
            &Outcome::Yes,
            &(10 * 10_000_000_i128),
            &0,
        );
        let fee = market.fee_bps as i128;
        assert!(fee > 0);
        let treasury_before =
            soroban_sdk::token::TokenClient::new(&f.env, &f.token).balance(&f.treasury_id);
        let collected = f.treasury.collect_market_fees(&f.market_id);
        assert!(collected > 0);
        assert_eq!(
            soroban_sdk::token::TokenClient::new(&f.env, &f.token).balance(&f.treasury_id),
            treasury_before + collected
        );
        assert!(trader_token.balance(&trader) < before);
    }

    #[test]
    fn agent_create_market_seeds_from_treasury_capital() {
        // market-core enforces a 100 USDC MIN_SEED, so this needs a treasury
        // whose max_trade allows seeding (the shared `fixture()` deliberately
        // uses a tighter 20 USDC cap for the trade-limit tests).
        let f = fixture_with_caps(
            150 * 10_000_000_i128,
            300 * 10_000_000_i128,
            300 * 10_000_000_i128,
        );
        let token = soroban_sdk::token::TokenClient::new(&f.env, &f.token);
        let before = token.balance(&f.treasury_id);
        let seed = 100 * 10_000_000_i128;

        let market_id = f.treasury.agent_create_market(
            &f.agent,
            &BytesN::from_array(&f.env, &[13u8; 32]),
            &BytesN::from_array(&f.env, &[113u8; 32]),
            &String::from_str(&f.env, "ipfs://agent-created"),
            &Category::Macro,
            &MARKET_CLOSE,
            &seed,
            &5000u32,
        );

        let market = f.market_core.get_market(&market_id);
        assert_eq!(market.creator, f.treasury_id);
        assert_eq!(token.balance(&f.treasury_id), before - seed);
        assert_eq!(f.treasury.daily_usage().amount, seed);
    }

    #[test]
    fn agent_create_market_rejects_seed_above_trade_cap() {
        let f = fixture_with_caps(
            150 * 10_000_000_i128,
            300 * 10_000_000_i128,
            300 * 10_000_000_i128,
        );
        assert_eq!(
            f.treasury.try_agent_create_market(
                &f.agent,
                &BytesN::from_array(&f.env, &[14u8; 32]),
                &BytesN::from_array(&f.env, &[114u8; 32]),
                &String::from_str(&f.env, "ipfs://agent-created-2"),
                &Category::Macro,
                &MARKET_CLOSE,
                &(151 * 10_000_000_i128),
                &5000u32,
            ),
            Err(Ok(Error::SeedCapExceeded))
        );
    }

    #[test]
    fn agent_sell_returns_capital_without_touching_caps() {
        let f = fixture();
        f.treasury.agent_buy(
            &f.agent,
            &f.market_id,
            &Outcome::Yes,
            &(20 * 10_000_000_i128),
            &0,
        );
        let quote = f
            .market_core
            .quote_sell(&f.market_id, &Outcome::Yes, &(5 * 10_000_000_i128));
        let shares_in = f.treasury.agent_sell(
            &f.agent,
            &f.market_id,
            &Outcome::Yes,
            &(5 * 10_000_000_i128),
            &quote,
        );
        assert!(shares_in > 0);
        // Selling must not consume any more of the daily/market caps.
        assert_eq!(f.treasury.daily_usage().amount, 20 * 10_000_000_i128);
    }

    #[test]
    fn paused_treasury_rejects_agent_trading() {
        let f = fixture();
        f.treasury.set_paused(&true);
        assert_eq!(
            f.treasury.try_agent_buy(
                &f.agent,
                &f.market_id,
                &Outcome::Yes,
                &(10_000_000_i128),
                &0
            ),
            Err(Ok(Error::Paused))
        );
    }

    #[test]
    fn wrong_caller_cannot_pause_or_emergency_withdraw_for_others() {
        let f = fixture();
        let not_admin = Address::generate(&f.env);
        f.env.set_auths(&[]);
        assert!(f
            .treasury
            .mock_auths(&[MockAuth {
                address: &not_admin,
                invoke: &MockAuthInvoke {
                    contract: &f.treasury_id,
                    fn_name: "set_paused",
                    args: (true,).into_val(&f.env),
                    sub_invokes: &[],
                },
            }])
            .try_set_paused(&true)
            .is_err());
        // Admin `withdraw` is gone; shares are the only claim on capital, and
        // only their owner can burn them.
        f.env.mock_all_auths();
        f.treasury.set_paused(&true);
        f.env.set_auths(&[]);
        assert!(f
            .treasury
            .mock_auths(&[MockAuth {
                address: &not_admin,
                invoke: &MockAuthInvoke {
                    contract: &f.treasury_id,
                    fn_name: "emergency_withdraw",
                    args: (f.admin.clone(), 1_000_i128).into_val(&f.env),
                    sub_invokes: &[],
                },
            }])
            .try_emergency_withdraw(&f.admin, &1_000_i128)
            .is_err());
    }

    /// The pitfall the design doc calls out explicitly: when the treasury
    /// calls `market_core.buy`, market-core in turn calls
    /// `token.transfer(treasury -> market_core)`. That nested transfer needs
    /// the treasury to pre-authorize it via `authorize_as_current_contract`
    /// (see `Treasury::authorize_token_pull`), or the whole call fails
    /// authorization.
    ///
    /// This test deliberately uses `mock_auths` for only the agent's
    /// top-level call — not `mock_all_auths`, which would rubber-stamp the
    /// nested transfer too and hide a regression. Verified by hand: commenting
    /// out the `authorize_token_pull` call in `agent_buy` makes this test
    /// fail with an authorization error; restoring it makes it pass again.
    #[test]
    fn pitfall_agent_buy_requires_treasury_self_authorization_for_nested_transfer() {
        let f = fixture();
        let agent = f.treasury.get_config().agent;
        let market_id = f.market_id;
        let outcome = Outcome::Yes;
        let amount = 20 * 10_000_000_i128;
        let min_out = 0_i128;

        f.env.set_auths(&[]);
        let shares = f
            .treasury
            .mock_auths(&[MockAuth {
                address: &agent,
                invoke: &MockAuthInvoke {
                    contract: &f.treasury_id,
                    fn_name: "agent_buy",
                    args: (agent.clone(), market_id, outcome.clone(), amount, min_out)
                        .into_val(&f.env),
                    sub_invokes: &[],
                },
            }])
            .agent_buy(&agent, &market_id, &outcome, &amount, &min_out);
        assert!(shares > 0);
    }

    #[test]
    fn agent_claims_lp_fees_for_own_market() {
        let f = fixture_with_caps(
            150 * 10_000_000_i128,
            300 * 10_000_000_i128,
            300 * 10_000_000_i128,
        );
        // New markets snapshot the split at creation; give the creator half.
        f.market_core.set_protocol_fee_share_bps(&5000u32);
        let market_id = f.treasury.agent_create_market(
            &f.agent,
            &BytesN::from_array(&f.env, &[15u8; 32]),
            &BytesN::from_array(&f.env, &[115u8; 32]),
            &String::from_str(&f.env, "ipfs://lp-fees"),
            &Category::Macro,
            &MARKET_CLOSE,
            &(100 * 10_000_000_i128),
            &5000u32,
        );
        let trader = Address::generate(&f.env);
        StellarAssetClient::new(&f.env, &f.token).mint(&trader, &(100 * 10_000_000_i128));
        f.market_core.buy(
            &trader,
            &market_id,
            &Outcome::Yes,
            &(10 * 10_000_000_i128),
            &0_i128,
        );

        // Fee is 1_000_000, split 50/50 between protocol and the LP.
        let token = soroban_sdk::token::TokenClient::new(&f.env, &f.token);
        let before = token.balance(&f.treasury_id);
        assert_eq!(
            f.treasury.agent_claim_lp_fees(&f.agent, &market_id),
            500_000
        );
        assert_eq!(token.balance(&f.treasury_id), before + 500_000);
        assert_eq!(f.treasury.agent_claim_lp_fees(&f.agent, &market_id), 0);
    }

    #[test]
    fn agent_buy_breaker_revert_leaves_caps_unchanged() {
        let f = fixture();
        f.market_core
            .set_default_breaker(&market_core::BreakerConfig {
                max_impact_bps: 10,
                band_bps: 0,
            });
        let creator = f.market_core.get_market(&f.market_id).creator;
        let market_id = f.market_core.create_market(
            &creator,
            &BytesN::from_array(&f.env, &[16u8; 32]),
            &BytesN::from_array(&f.env, &[116u8; 32]),
            &String::from_str(&f.env, "ipfs://breaker-market"),
            &Category::Crypto,
            &MARKET_CLOSE,
            &(100 * 10_000_000_i128),
            &5000u32,
        );

        // 0.1 USDC moves the price ~4 bps: inside the 10 bps impact cap.
        f.treasury
            .agent_buy(&f.agent, &market_id, &Outcome::Yes, &(1_000_000_i128), &0);
        assert_eq!(f.treasury.daily_usage().amount, 1_000_000);

        // 20 USDC moves it ~893 bps: market-core trips the breaker, which
        // reverts the whole treasury call — the caps must not absorb it.
        assert!(f
            .treasury
            .try_agent_buy(
                &f.agent,
                &market_id,
                &Outcome::Yes,
                &(20 * 10_000_000_i128),
                &0
            )
            .is_err());
        assert_eq!(f.treasury.daily_usage().amount, 1_000_000);
        let exposure = f.env.as_contract(&f.treasury_id, || {
            f.env
                .storage()
                .persistent()
                .get::<DataKey, MarketExposure>(&DataKey::Market(market_id))
                .unwrap()
        });
        assert!(exposure.open);
        assert_eq!(exposure.amount, 1_000_000);
    }

    #[test]
    fn agent_buy_v2_forwards_bounds() {
        let f = fixture();
        let now = f.env.ledger().timestamp();
        // Expired deadline.
        assert!(f
            .treasury
            .try_agent_buy_v2(
                &f.agent,
                &f.market_id,
                &Outcome::Yes,
                &(10_000_000_i128),
                &0,
                &0u32,
                &(now - 1),
            )
            .is_err());
        // Average fill for 20 USDC is ~5505 bps; limit 5000 must reject.
        assert!(f
            .treasury
            .try_agent_buy_v2(
                &f.agent,
                &f.market_id,
                &Outcome::Yes,
                &(20 * 10_000_000_i128),
                &0,
                &5000u32,
                &(now + 60),
            )
            .is_err());
        assert_eq!(f.treasury.daily_usage().amount, 0);

        // Generous bounds: succeeds and consumes the caps like agent_buy.
        let shares = f.treasury.agent_buy_v2(
            &f.agent,
            &f.market_id,
            &Outcome::Yes,
            &(20 * 10_000_000_i128),
            &0,
            &6000u32,
            &(now + 60),
        );
        assert!(shares > 0);
        assert_eq!(f.treasury.daily_usage().amount, 20 * 10_000_000_i128);

        // The sell side forwards its bounds too.
        let quote = f
            .market_core
            .quote_sell(&f.market_id, &Outcome::Yes, &(5 * 10_000_000_i128));
        let sold = f.treasury.agent_sell_v2(
            &f.agent,
            &f.market_id,
            &Outcome::Yes,
            &(5 * 10_000_000_i128),
            &quote,
            &0u32,
            &(now + 60),
        );
        assert!(sold > 0);
        assert!(f
            .treasury
            .try_agent_sell_v2(
                &f.agent,
                &f.market_id,
                &Outcome::Yes,
                &(5 * 10_000_000_i128),
                &quote,
                &0u32,
                &(now - 1),
            )
            .is_err());
    }

    #[test]
    fn agent_buy_v2_deadline_revert_leaves_caps_unchanged() {
        let f = fixture();
        let past = f.env.ledger().timestamp() - 1;
        assert!(f
            .treasury
            .try_agent_buy_v2(
                &f.agent,
                &f.market_id,
                &Outcome::Yes,
                &(10 * 10_000_000_i128),
                &0,
                &0u32,
                &past,
            )
            .is_err());
        assert_eq!(f.treasury.daily_usage().amount, 0);
        let exposure = f.env.as_contract(&f.treasury_id, || {
            f.env
                .storage()
                .persistent()
                .get::<DataKey, MarketExposure>(&DataKey::Market(f.market_id))
        });
        assert_eq!(exposure, None);
    }

    /// The v2 twin of the pitfall test above: the `buy_v2` path must also
    /// pre-authorize the nested token transfer (`mock_auths` for only the
    /// agent, so a regression in `authorize_token_pull` fails here).
    #[test]
    fn pitfall_agent_buy_v2_forwards_nested_transfer_auth() {
        let f = fixture();
        let agent = f.treasury.get_config().agent;
        let market_id = f.market_id;
        let outcome = Outcome::Yes;
        let amount = 20 * 10_000_000_i128;
        let min_out = 0_i128;
        let limit = 0u32;
        let deadline = f.env.ledger().timestamp() + 60;

        f.env.set_auths(&[]);
        let shares = f
            .treasury
            .mock_auths(&[MockAuth {
                address: &agent,
                invoke: &MockAuthInvoke {
                    contract: &f.treasury_id,
                    fn_name: "agent_buy_v2",
                    args: (
                        agent.clone(),
                        market_id,
                        outcome.clone(),
                        amount,
                        min_out,
                        limit,
                        deadline,
                    )
                        .into_val(&f.env),
                    sub_invokes: &[],
                },
            }])
            .agent_buy_v2(
                &agent, &market_id, &outcome, &amount, &min_out, &limit, &deadline,
            );
        assert!(shares > 0);
    }

    #[test]
    #[cfg(any())]
    fn migrate_market_moves_position_and_lp_to_successor() {
        let f = fixture_with_caps(
            150 * 10_000_000_i128,
            300 * 10_000_000_i128,
            300 * 10_000_000_i128,
        );
        let market_id = f.treasury.agent_create_market(
            &f.agent,
            &BytesN::from_array(&f.env, &[17u8; 32]),
            &BytesN::from_array(&f.env, &[117u8; 32]),
            &String::from_str(&f.env, "ipfs://migration"),
            &Category::Macro,
            &MARKET_CLOSE,
            &(100 * 10_000_000_i128),
            &5000u32,
        );
        f.treasury.agent_buy(
            &f.agent,
            &market_id,
            &Outcome::Yes,
            &(20 * 10_000_000_i128),
            &0,
        );
        let held = f.market_core.get_position(&market_id, &f.treasury_id).yes;
        assert!(held > 0);
        assert_eq!(f.market_core.get_market(&market_id).creator, f.treasury_id);

        let successor = Address::generate(&f.env);
        f.treasury.set_successor(&successor);
        f.treasury.migrate_market(&market_id);

        assert_eq!(
            f.market_core.get_position(&market_id, &f.treasury_id).yes,
            0
        );
        assert_eq!(f.market_core.get_position(&market_id, &successor).yes, held);
        assert_eq!(f.market_core.get_market(&market_id).creator, successor);
        let exposure = f.env.as_contract(&f.treasury_id, || {
            f.env
                .storage()
                .persistent()
                .get::<DataKey, MarketExposure>(&DataKey::Market(market_id))
                .unwrap()
        });
        assert!(!exposure.open);
        // Migration does not free the cumulative cap (like close_trade).
        assert_eq!(exposure.amount, 120 * 10_000_000_i128);
    }

    #[test]
    #[cfg(any())]
    fn migrate_requires_successor() {
        let f = fixture();
        assert_eq!(
            f.treasury.try_migrate_market(&f.market_id),
            Err(Ok(Error::NoSuccessor))
        );
    }

    #[test]
    fn agent_cannot_migrate() {
        let f = fixture();
        let agent = f.treasury.get_config().agent;
        f.env.set_auths(&[]);
        assert!(f
            .treasury
            .mock_auths(&[MockAuth {
                address: &agent,
                invoke: &MockAuthInvoke {
                    contract: &f.treasury_id,
                    fn_name: "migrate_markets",
                    args: (vec![&f.env, f.market_id],).into_val(&f.env),
                    sub_invokes: &[],
                },
            }])
            .try_migrate_markets(&vec![&f.env, f.market_id])
            .is_err());
    }

    /// The treasury's calls to market-core's `transfer_position` /
    /// `transfer_lp` are *direct* calls, so market-core's `require_auth`
    /// on the treasury is satisfied implicitly by the invoker rule — no
    /// `authorize_as_current_contract` entry is needed (unlike the nested
    /// token transfer in `agent_buy`). Mocking only the admin's auth must be
    /// enough for the whole migration.
    #[test]
    #[cfg(any())]
    fn pitfall_migrate_market_needs_only_admin_auth() {
        let f = fixture_with_caps(
            150 * 10_000_000_i128,
            300 * 10_000_000_i128,
            300 * 10_000_000_i128,
        );
        let market_id = f.treasury.agent_create_market(
            &f.agent,
            &BytesN::from_array(&f.env, &[18u8; 32]),
            &BytesN::from_array(&f.env, &[118u8; 32]),
            &String::from_str(&f.env, "ipfs://migration-auth"),
            &Category::Macro,
            &MARKET_CLOSE,
            &(100 * 10_000_000_i128),
            &5000u32,
        );
        f.treasury.agent_buy(
            &f.agent,
            &market_id,
            &Outcome::Yes,
            &(20 * 10_000_000_i128),
            &0,
        );
        let successor = Address::generate(&f.env);
        f.treasury.set_successor(&successor);
        let held = f.market_core.get_position(&market_id, &f.treasury_id).yes;

        f.env.set_auths(&[]);
        f.treasury
            .mock_auths(&[MockAuth {
                address: &f.admin,
                invoke: &MockAuthInvoke {
                    contract: &f.treasury_id,
                    fn_name: "migrate_market",
                    args: (market_id,).into_val(&f.env),
                    sub_invokes: &[],
                },
            }])
            .migrate_market(&market_id);

        assert_eq!(f.market_core.get_position(&market_id, &successor).yes, held);
        assert_eq!(f.market_core.get_market(&market_id).creator, successor);
    }

    #[test]
    #[cfg(any())]
    fn migrate_then_successor_redeems_after_resolution() {
        let f = fixture();
        f.treasury.agent_buy(
            &f.agent,
            &f.market_id,
            &Outcome::Yes,
            &(20 * 10_000_000_i128),
            &0,
        );
        let successor = Address::generate(&f.env);
        f.treasury.set_successor(&successor);

        f.env.ledger().set_timestamp(MARKET_CLOSE + 1);
        f.market_core.resolve(&f.market_id, &Outcome::Yes);
        f.treasury.migrate_market(&f.market_id);

        // The successor (not the treasury) now redeems the migrated shares.
        let payout = f.market_core.redeem(&successor, &f.market_id);
        assert!(payout > 0);
        assert_eq!(
            soroban_sdk::token::TokenClient::new(&f.env, &f.token).balance(&successor),
            payout
        );
        assert_eq!(
            f.market_core.get_position(&f.market_id, &f.treasury_id).yes,
            0
        );
    }

    // ----- sliding daily window -------------------------------------------

    const USDC: i128 = 10_000_000;

    /// A second externally-created market in the fixture's market-core.
    fn extra_market(f: &Fixture, tag: u8) -> u64 {
        f.market_core.create_market(
            &f.market_core.get_market(&f.market_id).creator,
            &BytesN::from_array(&f.env, &[tag; 32]),
            &BytesN::from_array(&f.env, &[tag.wrapping_add(100); 32]),
            &String::from_str(&f.env, "ipfs://treasury-extra"),
            &Category::Crypto,
            &MARKET_CLOSE,
            &(100 * USDC),
            &5000u32,
        )
    }

    fn stored_window(f: &Fixture) -> Option<UsageWindow> {
        f.env.as_contract(&f.treasury_id, || {
            f.env.storage().instance().get(&DataKey::UsageWindow)
        })
    }

    #[test]
    fn burst_across_old_window_boundary_is_rejected() {
        let f = fixture_with_caps(20 * USDC, 60 * USDC, 60 * USDC);
        // The old fixed window began at 1_000 and reset at 1_000 + 86_400.
        f.env.ledger().set_timestamp(1_000 + 86_399);
        for _ in 0..3 {
            f.treasury
                .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(20 * USDC), &0);
        }
        f.env.ledger().set_timestamp(1_000 + 86_401);
        let other = extra_market(&f, 21);
        assert_eq!(
            f.treasury
                .try_agent_buy(&f.agent, &other, &Outcome::Yes, &USDC, &0),
            Err(Ok(Error::DailyCapExceeded))
        );
    }

    #[test]
    fn usage_expires_after_25_hours() {
        let f = fixture();
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(20 * USDC), &0);
        // Hour 0 is still in hour 24's window...
        f.env.ledger().set_timestamp(24 * BUCKET_SECONDS + 3_599);
        assert_eq!(f.treasury.daily_headroom(), 40 * USDC);
        // ...and gone from hour 25's.
        f.env.ledger().set_timestamp(25 * BUCKET_SECONDS);
        assert_eq!(f.treasury.daily_headroom(), 60 * USDC);
    }

    /// Regression for I4 ("no `max_daily` in any 24h"), the shape of the
    /// shortest counterexample the exhaustive explorer
    /// (`contracts/integration-tests`, `treasury_caps_exhaustive`) reports when
    /// the window is mutated to 24 buckets instead of 25: spend near the end of
    /// an hour, then again 86_399s later. 24h earlier than the second trade is
    /// still inside the window because the first trade's hour is only
    /// partially covered. The original fixed daily window (reset to `now` at
    /// the first call after 24h) allowed up to 2x `max_daily` here; the
    /// sliding window allows exactly `max_daily`.
    #[test]
    fn explorer_i4_sequence_stays_within_max_daily() {
        let u = 100 * USDC;
        let f = fixture_with_caps(2 * u, 3 * u, 4 * u);
        // A second market, so the daily cap binds before the per-market cap.
        let creator = Address::generate(&f.env);
        StellarAssetClient::new(&f.env, &f.token).mint(&creator, &(1_000 * USDC));
        let second = f.market_core.create_market(
            &creator,
            &BytesN::from_array(&f.env, &[12u8; 32]),
            &BytesN::from_array(&f.env, &[112u8; 32]),
            &String::from_str(&f.env, "ipfs://second-market"),
            &Category::Crypto,
            &MARKET_CLOSE,
            &(100 * USDC),
            &5000u32,
        );
        let first = 24 * BUCKET_SECONDS + 3_599;
        f.env.ledger().set_timestamp(first);
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &u, &0);
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(2 * u), &0);

        // 86_399s later the first hour is still counted: 3u + 2u > 4u.
        f.env.ledger().set_timestamp(first + 86_399);
        assert_eq!(
            f.treasury
                .try_agent_buy(&f.agent, &second, &Outcome::Yes, &(2 * u), &0),
            Err(Ok(Error::DailyCapExceeded))
        );
        // The failed call spent nothing; a buy that fits the remaining 1u does.
        assert_eq!(f.treasury.daily_headroom(), u);
        f.treasury
            .agent_buy(&f.agent, &second, &Outcome::Yes, &u, &0);

        // Once the first trade's hour has left the 25-bucket window (hour 49
        // covers hours 25..=49) its 3u are free again.
        f.env.ledger().set_timestamp(49 * BUCKET_SECONDS);
        assert_eq!(f.treasury.daily_headroom(), 3 * u);
    }

    #[test]
    fn same_hour_trades_accumulate() {
        let f = fixture();
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(20 * USDC), &0);
        f.env.ledger().set_timestamp(3_599);
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::No, &(15 * USDC), &0);
        let window = f.treasury.daily_usage_detail();
        assert_eq!(window.head_hour, 0);
        assert_eq!(window.amounts.get(window.head_idx), Some(35 * USDC));
        assert_eq!(window.amounts.iter().sum::<i128>(), 35 * USDC);
    }

    #[test]
    fn long_idle_gap_clears_all_buckets() {
        let f = fixture();
        for hour in [0u64, 5, 20] {
            f.env.ledger().set_timestamp(hour * BUCKET_SECONDS + 1_000);
            f.treasury
                .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(10 * USDC), &0);
        }
        f.env
            .ledger()
            .set_timestamp(20 * BUCKET_SECONDS + 10 * DAY_SECONDS);
        let window = f.treasury.daily_usage_detail();
        assert_eq!(window.amounts.len(), BUCKETS);
        assert!(window.amounts.iter().all(|a| a == 0));
        assert_eq!(f.treasury.daily_usage().amount, 0);
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(20 * USDC), &0);
        assert_eq!(f.treasury.daily_usage().amount, 20 * USDC);
    }

    #[test]
    fn daily_usage_view_is_pure_and_stable() {
        let f = fixture();
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(20 * USDC), &0);
        let stored = stored_window(&f);
        f.env.ledger().set_timestamp(5 * BUCKET_SECONDS);
        let first = f.treasury.daily_usage();
        let second = f.treasury.daily_usage();
        assert_eq!(first, second);
        assert_eq!(
            first,
            DailyUsage {
                day_start: 0,
                amount: 20 * USDC
            }
        );
        // Reading advanced a copy only.
        assert_eq!(stored_window(&f), stored);
        assert_eq!(stored.unwrap().head_hour, 0);
    }

    #[test]
    fn legacy_daily_entry_is_migrated_conservatively() {
        let f = fixture();
        let install_legacy = |day_start: u64, amount: i128| {
            f.env.as_contract(&f.treasury_id, || {
                let storage = f.env.storage().instance();
                storage.remove(&DataKey::UsageWindow);
                storage.set(&DataKey::Daily, &DailyUsage { day_start, amount });
            })
        };

        // Legacy day still running: its usage counts in full.
        install_legacy(1_000, 50 * USDC);
        f.env.ledger().set_timestamp(1_000 + 23 * BUCKET_SECONDS);
        assert_eq!(f.treasury.daily_usage().amount, 50 * USDC);
        let other = extra_market(&f, 22);
        assert_eq!(
            f.treasury
                .try_agent_buy(&f.agent, &other, &Outcome::Yes, &(20 * USDC), &0),
            Err(Ok(Error::DailyCapExceeded))
        );
        f.treasury
            .agent_buy(&f.agent, &other, &Outcome::Yes, &(10 * USDC), &0);
        f.env.as_contract(&f.treasury_id, || {
            assert!(!f.env.storage().instance().has(&DataKey::Daily));
        });
        let window = stored_window(&f).unwrap();
        assert_eq!(window.amounts.iter().sum::<i128>(), 60 * USDC);

        // Legacy day already over: the window starts empty.
        install_legacy(1_000, 50 * USDC);
        f.env.ledger().set_timestamp(1_000 + DAY_SECONDS);
        assert_eq!(f.treasury.daily_usage().amount, 0);
    }

    #[test]
    fn daily_headroom_matches_cap_minus_window_sum() {
        let f = fixture();
        assert_eq!(f.treasury.daily_headroom(), 60 * USDC);
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(20 * USDC), &0);
        f.env.ledger().set_timestamp(2 * BUCKET_SECONDS);
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::No, &(5 * USDC), &0);
        assert_eq!(
            f.treasury.daily_headroom(),
            60 * USDC - f.treasury.daily_usage().amount
        );
        assert_eq!(f.treasury.daily_headroom(), 35 * USDC);
    }

    /// Randomized schedule (an LCG, as in market-core's math property tests)
    /// of 2_000 attempted trades over 30 days against the window logic
    /// itself. After every accepted trade the true usage over the trailing
    /// `(t - 86_400, t]` interval, brute-forced from a log, stays within cap.
    #[test]
    fn sliding_window_property_random_schedule() {
        let env = Env::default();
        env.cost_estimate().budget().reset_unlimited();
        let max_daily: i128 = 1_000;
        let mut window = Treasury::empty_window(&env, 0);
        let mut log: std::vec::Vec<(u64, i128)> = std::vec::Vec::new();
        let mut seed: u64 = 0x2545_F491_4F6C_DD1D;
        let mut next = move || {
            seed = seed
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            seed >> 33
        };
        let mut now: u64 = 0;
        let mut accepted = 0;
        for _ in 0..2_000 {
            // Mostly short gaps (bursts), sometimes multi-hour ones.
            now += if next() % 4 == 0 {
                next() % (6 * BUCKET_SECONDS)
            } else {
                next() % 900
            };
            if now > 30 * DAY_SECONDS {
                break;
            }
            let amount = 1 + (next() % 300) as i128;
            if Treasury::consume_window(&mut window, now, amount, max_daily).is_ok() {
                accepted += 1;
                log.push((now, amount));
                let trailing: i128 = log
                    .iter()
                    .filter(|(t, _)| *t + DAY_SECONDS > now)
                    .map(|(_, a)| a)
                    .sum();
                assert!(trailing <= max_daily, "t={now}: {trailing} > {max_daily}");
            }
        }
        assert!(accepted > 100, "schedule too sparse: {accepted}");
    }

    // ----- net exposure -----------------------------------------------------

    fn net_fixture(max_net_exposure: i128) -> Fixture {
        fixture_with_net_cap(150 * USDC, 300 * USDC, 300 * USDC, max_net_exposure)
    }

    fn agent_market(f: &Fixture, tag: u8) -> u64 {
        f.treasury.agent_create_market(
            &f.agent,
            &BytesN::from_array(&f.env, &[tag; 32]),
            &BytesN::from_array(&f.env, &[tag.wrapping_add(100); 32]),
            &String::from_str(&f.env, "ipfs://net"),
            &Category::Macro,
            &MARKET_CLOSE,
            &(100 * USDC),
            &5000u32,
        )
    }

    #[test]
    fn net_cap_blocks_buy_when_total_deployed_exceeds_limit() {
        let f = fixture_with_net_cap(20 * USDC, 50 * USDC, 60 * USDC, 30 * USDC);
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(20 * USDC), &0);
        let other = extra_market(&f, 23);
        // Within every lifetime/daily cap, but 20 + 11 > 30 deployed.
        assert_eq!(
            f.treasury
                .try_agent_buy(&f.agent, &other, &Outcome::Yes, &(11 * USDC), &0),
            Err(Ok(Error::NetExposureExceeded))
        );
        f.treasury
            .agent_buy(&f.agent, &other, &Outcome::Yes, &(10 * USDC), &0);
        assert_eq!(f.treasury.net_exposure(), 30 * USDC);
        assert_eq!(f.treasury.get_net_cap(), 30 * USDC);
    }

    #[test]
    fn net_cap_applies_to_market_creation() {
        let f = fixture_with_net_cap(100 * USDC, 300 * USDC, 300 * USDC, 150 * USDC);
        agent_market(&f, 24);
        assert_eq!(f.treasury.net_exposure(), 100 * USDC);
        assert_eq!(
            f.treasury.try_agent_create_market(
                &f.agent,
                &BytesN::from_array(&f.env, &[25; 32]),
                &BytesN::from_array(&f.env, &[125; 32]),
                &String::from_str(&f.env, "ipfs://net-2"),
                &Category::Macro,
                &MARKET_CLOSE,
                &(100 * USDC),
                &5000u32,
            ),
            Err(Ok(Error::NetExposureExceeded))
        );
    }

    #[test]
    fn sell_frees_net_headroom_but_not_lifetime_cap() {
        let f = fixture_with_net_cap(20 * USDC, 50 * USDC, 60 * USDC, 30 * USDC);
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(20 * USDC), &0);
        let quote = f
            .market_core
            .quote_sell(&f.market_id, &Outcome::Yes, &(5 * USDC));
        f.treasury
            .agent_sell(&f.agent, &f.market_id, &Outcome::Yes, &(5 * USDC), &quote);
        assert_eq!(f.treasury.net_exposure(), 15 * USDC);
        assert_eq!(
            f.treasury.net_position(&f.market_id),
            NetPosition {
                collateral_in: 20 * USDC,
                collateral_out: 5 * USDC
            }
        );

        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(15 * USDC), &0);
        assert_eq!(f.treasury.net_exposure(), 30 * USDC);
        let exposure = f.env.as_contract(&f.treasury_id, || {
            Treasury::market_exposure(&f.env, &f.market_core.address, f.market_id)
        });
        // The lifetime cap counts the sold capital too.
        assert_eq!(exposure.amount, 35 * USDC);
        assert_eq!(
            f.treasury
                .try_agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &USDC, &0),
            Err(Ok(Error::NetExposureExceeded))
        );
        // close_trade changes neither cap.
        f.treasury.close_trade(&f.agent, &f.market_id);
        assert_eq!(f.treasury.net_exposure(), 30 * USDC);
    }

    #[test]
    fn redeem_and_claim_reduce_net_exposure() {
        let f = net_fixture(300 * USDC);
        let market_id = agent_market(&f, 26);
        f.treasury
            .agent_buy(&f.agent, &market_id, &Outcome::Yes, &(20 * USDC), &0);
        assert_eq!(f.treasury.net_exposure(), 120 * USDC);

        f.env.ledger().set_timestamp(MARKET_CLOSE);
        f.market_core.resolve(&market_id, &Outcome::Yes);
        let redeemed = f.treasury.redeem(&f.agent, &market_id);
        let claimed = f.treasury.claim_pool_remainder(&f.agent, &market_id);
        assert!(redeemed > 0 && claimed > 0);
        assert_eq!(
            f.treasury.net_position(&market_id),
            NetPosition {
                collateral_in: 120 * USDC,
                collateral_out: redeemed + claimed
            }
        );
        assert_eq!(
            f.treasury.net_exposure(),
            (120 * USDC - redeemed - claimed).max(0)
        );
    }

    #[test]
    fn profit_in_one_market_does_not_offset_another() {
        let f = net_fixture(300 * USDC);
        let other = extra_market(&f, 27);
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(20 * USDC), &0);
        f.treasury
            .agent_buy(&f.agent, &other, &Outcome::Yes, &(20 * USDC), &0);

        f.env.ledger().set_timestamp(MARKET_CLOSE);
        f.market_core.resolve(&f.market_id, &Outcome::Yes);
        let payout = f.treasury.redeem(&f.agent, &f.market_id);
        assert!(payout > 20 * USDC, "winning shares pay out at a profit");
        assert_eq!(f.treasury.net_position(&f.market_id).collateral_out, payout);
        // The profitable market floors at 0; the other keeps its 20.
        assert_eq!(f.treasury.net_exposure(), 20 * USDC);
    }

    #[test]
    fn valuation_floor_counts_complete_sets_and_lp_min_reserve() {
        let f = net_fixture(300 * USDC);
        let market_id = agent_market(&f, 28);
        f.treasury
            .agent_buy(&f.agent, &market_id, &Outcome::Yes, &(20 * USDC), &0);
        f.treasury
            .agent_buy(&f.agent, &market_id, &Outcome::No, &(10 * USDC), &0);

        let position = f.market_core.get_position(&market_id, &f.treasury_id);
        let market = f.market_core.get_market(&market_id);
        let floor = position.yes.min(position.no) + market.reserve_yes.min(market.reserve_no);
        let valuation = f.treasury.market_valuation(&market_id);
        assert_eq!(valuation.cost_basis, 130 * USDC);
        assert_eq!(valuation.floor_value, floor);
        assert_eq!(valuation.at_risk, (130 * USDC - floor).max(0));
        assert!(valuation.spot_value >= valuation.floor_value);
    }

    #[test]
    fn spot_manipulation_does_not_change_enforced_headroom() {
        let f = fixture_with_net_cap(20 * USDC, 50 * USDC, 60 * USDC, 30 * USDC);
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(20 * USDC), &0);
        let before = f.treasury.market_valuation(&f.market_id);

        // A third party pumps YES hard.
        let whale = Address::generate(&f.env);
        StellarAssetClient::new(&f.env, &f.token).mint(&whale, &(500 * USDC));
        f.market_core
            .buy(&whale, &f.market_id, &Outcome::Yes, &(400 * USDC), &0);
        let after = f.treasury.market_valuation(&f.market_id);
        assert!(after.spot_value > before.spot_value);
        assert_eq!(after.cost_basis, before.cost_basis);
        assert_eq!(f.treasury.net_exposure(), 20 * USDC);

        // Exactly the same 10 of headroom as before the pump.
        let other = extra_market(&f, 29);
        assert_eq!(
            f.treasury
                .try_agent_buy(&f.agent, &other, &Outcome::Yes, &(11 * USDC), &0),
            Err(Ok(Error::NetExposureExceeded))
        );
        f.treasury
            .agent_buy(&f.agent, &other, &Outcome::Yes, &(10 * USDC), &0);
    }

    #[test]
    fn valuation_after_resolution_uses_settlement_semantics() {
        let f = net_fixture(300 * USDC);
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(20 * USDC), &0);
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::No, &(10 * USDC), &0);
        let position = f.market_core.get_position(&f.market_id, &f.treasury_id);
        let voided = extra_market(&f, 30);
        f.treasury
            .agent_buy(&f.agent, &voided, &Outcome::Yes, &(20 * USDC), &0);
        let voided_position = f.market_core.get_position(&voided, &f.treasury_id);

        f.env.ledger().set_timestamp(MARKET_CLOSE);
        f.market_core.resolve(&f.market_id, &Outcome::No);
        f.market_core.void_market(&voided);

        let resolved = f.treasury.market_valuation(&f.market_id);
        assert_eq!(resolved.floor_value, position.no);
        assert_eq!(resolved.spot_value, position.no);
        let void = f.treasury.market_valuation(&voided);
        assert_eq!(
            void.floor_value,
            (voided_position.yes + voided_position.no) / 2
        );
        assert_eq!(void.spot_value, void.floor_value);
    }

    /// Stand-in market-core exposing only what a price-checked buy needs:
    /// `get_price` (a flat 50%), `quote_buy` and `buy`, which pulls the
    /// collateral like the real one and returns one share per stroop. If
    /// `agent_buy` made any other market-core call (a valuation read such as
    /// `get_market`/`get_position` on the hot path), it would fail against
    /// this contract.
    #[contract]
    struct BuyOnlyMarketCore;

    #[contractimpl]
    impl BuyOnlyMarketCore {
        pub fn set_token(env: Env, token: Address) {
            env.storage().instance().set(&0u32, &token);
        }

        pub fn calls(env: Env) -> u32 {
            env.storage().instance().get(&1u32).unwrap_or(0)
        }

        pub fn get_price(_env: Env, _market_id: u64, _outcome: Outcome) -> u32 {
            5_000
        }

        pub fn quote_buy(
            _env: Env,
            _market_id: u64,
            _outcome: Outcome,
            collateral_in: i128,
        ) -> i128 {
            collateral_in
        }

        pub fn buy(
            env: Env,
            trader: Address,
            _market_id: u64,
            _outcome: Outcome,
            collateral_in: i128,
            _min_shares_out: i128,
        ) -> i128 {
            trader.require_auth();
            let token: Address = env.storage().instance().get(&0u32).unwrap();
            soroban_sdk::token::TokenClient::new(&env, &token).transfer(
                &trader,
                env.current_contract_address(),
                &collateral_in,
            );
            let calls = Self::calls(env.clone());
            env.storage().instance().set(&1u32, &(calls + 1));
            collateral_in
        }
    }

    #[test]
    fn agent_buy_hot_path_makes_no_extra_cross_contract_reads() {
        let f = fixture();
        let proxy_id = f.env.register(BuyOnlyMarketCore, ());
        let proxy = BuyOnlyMarketCoreClient::new(&f.env, &proxy_id);
        proxy.set_token(&f.token);
        let config = f.treasury.get_config();
        let default_policy = CreationPolicy {
            max_seed: config.max_market,
            max_markets_per_window: 100,
            creation_window_secs: 86_400,
            min_close_horizon: 60,
            max_close_horizon: 365 * DAY_SECONDS,
            allowed_categories: 0x3F,
        };
        let max_drawdown = config.max_daily * 10;
        let window_days = 7u32;
        let treasury_id = f.env.register(
            Treasury,
            TreasuryArgs::__constructor(
                &f.admin,
                &config.agent,
                &f.token,
                &proxy_id,
                &config.max_trade,
                &config.max_market,
                &config.max_daily,
                &config.max_daily,
                &DELAY,
                &max_drawdown,
                &window_days,
                &default_policy,
            ),
        );
        StellarAssetClient::new(&f.env, &f.token).mint(&treasury_id, &(100 * USDC));
        let treasury = TreasuryClient::new(&f.env, &treasury_id);

        // Only the agent's call is mocked: the stub's token pull must be
        // covered by the treasury's own pre-authorization, as in production.
        f.env.set_auths(&[]);
        let (agent, amount) = (config.agent.clone(), 20 * USDC);
        f.env.cost_estimate().budget().reset_unlimited();
        let shares = treasury
            .mock_auths(&[MockAuth {
                address: &agent,
                invoke: &MockAuthInvoke {
                    contract: &treasury_id,
                    fn_name: "agent_buy",
                    args: (agent.clone(), f.market_id, Outcome::Yes, amount, 0_i128)
                        .into_val(&f.env),
                    sub_invokes: &[],
                },
            }])
            .agent_buy(&agent, &f.market_id, &Outcome::Yes, &amount, &0);
        let used = f.env.cost_estimate().resources();
        std::println!(
            "agent_buy with net accounting + price checks: {} instructions, {} reads, {} writes",
            used.instructions,
            used.disk_read_entries,
            used.write_entries
        );
        assert!(shares > 0);
        assert_eq!(proxy.calls(), 1);
        assert_eq!(treasury.net_exposure(), 20 * USDC);
    }

    #[test]
    #[should_panic(expected = "Error(Contract, #3)")]
    fn constructor_rejects_net_cap_below_max_trade() {
        fixture_with_net_cap(20 * USDC, 50 * USDC, 60 * USDC, 20 * USDC - 1);
    }

    #[test]
    #[cfg(any())]
    fn migrate_market_clears_net_exposure() {
        let f = net_fixture(300 * USDC);
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(20 * USDC), &0);
        f.treasury.set_successor(&Address::generate(&f.env));
        f.treasury.migrate_market(&f.market_id);
        assert_eq!(f.treasury.net_exposure(), 0);
    }

    // ----- shared helpers ---------------------------------------------------

    fn has_event<E: soroban_sdk::Event>(f: &Fixture, event: &E) -> bool {
        use soroban_sdk::testutils::Events as _;
        let expected = soroban_sdk::Event::to_xdr(event, &f.env, &f.treasury_id);
        f.env
            .events()
            .all()
            .filter_by_contract(&f.treasury_id)
            .events()
            .contains(&expected)
    }

    fn policy(roles: u32, max_trade: i128, max_daily: i128) -> AgentPolicy {
        AgentPolicy {
            roles,
            max_trade,
            max_daily,
            active: true,
        }
    }

    /// Registers `agent` through the real flow: `set_agent`, then (unless it
    /// applied at once) wait out the delay and `execute_agent`. The clock is
    /// put back afterwards so window-sensitive tests are unaffected.
    fn register_agent(f: &Fixture, agent: &Address, p: AgentPolicy) {
        f.treasury.set_agent(agent, &p);
        if f.treasury.get_agent(agent) != Some(p) {
            let now = f.env.ledger().timestamp();
            f.env.ledger().set_timestamp(now + DELAY);
            f.treasury.execute_agent(agent);
            f.env.ledger().set_timestamp(now);
        }
        assert_eq!(f.treasury.get_agent(agent), Some(p));
    }

    fn mint(f: &Fixture, to: &Address, amount: i128) {
        StellarAssetClient::new(&f.env, &f.token).mint(to, &amount);
    }

    fn balance(f: &Fixture, of: &Address) -> i128 {
        soroban_sdk::token::TokenClient::new(&f.env, &f.token).balance(of)
    }

    fn create_args(f: &Fixture, tag: u8) -> (BytesN<32>, BytesN<32>, String) {
        (
            BytesN::from_array(&f.env, &[tag; 32]),
            BytesN::from_array(&f.env, &[tag.wrapping_add(100); 32]),
            String::from_str(&f.env, "ipfs://created"),
        )
    }

    // ----- agent registry (multi-agent roles and sub-budgets) ---------------

    #[test]
    fn trader_role_cannot_create_market() {
        let f = fixture_with_caps(150 * USDC, 300 * USDC, 300 * USDC);
        let trader = Address::generate(&f.env);
        register_agent(
            &f,
            &trader,
            policy(ROLE_TRADE | ROLE_SETTLE, 150 * USDC, 300 * USDC),
        );
        let (q, r, uri) = create_args(&f, 40);
        assert_eq!(
            f.treasury.try_agent_create_market(
                &trader,
                &q,
                &r,
                &uri,
                &Category::Macro,
                &MARKET_CLOSE,
                &(100 * USDC),
                &5000u32,
            ),
            Err(Ok(Error::Unauthorized))
        );
    }

    #[test]
    fn maker_role_cannot_buy() {
        let f = fixture();
        let maker = Address::generate(&f.env);
        register_agent(
            &f,
            &maker,
            policy(ROLE_CREATE | ROLE_SETTLE, 20 * USDC, 60 * USDC),
        );
        assert_eq!(
            f.treasury
                .try_agent_buy(&maker, &f.market_id, &Outcome::Yes, &USDC, &0),
            Err(Ok(Error::Unauthorized))
        );
        assert_eq!(
            f.treasury
                .try_agent_sell(&maker, &f.market_id, &Outcome::Yes, &USDC, &USDC),
            Err(Ok(Error::Unauthorized))
        );
    }

    #[test]
    fn settle_role_required_for_settlement_entrypoints() {
        let f = fixture();
        let trader = Address::generate(&f.env);
        register_agent(&f, &trader, policy(ROLE_TRADE, 20 * USDC, 60 * USDC));
        f.treasury
            .agent_buy(&trader, &f.market_id, &Outcome::Yes, &(10 * USDC), &0);
        assert_eq!(
            f.treasury.try_close_trade(&trader, &f.market_id),
            Err(Ok(Error::Unauthorized))
        );
        f.env.ledger().set_timestamp(MARKET_CLOSE);
        f.market_core.resolve(&f.market_id, &Outcome::Yes);
        assert_eq!(
            f.treasury.try_redeem(&trader, &f.market_id),
            Err(Ok(Error::Unauthorized))
        );
        assert_eq!(
            f.treasury.try_claim_pool_remainder(&trader, &f.market_id),
            Err(Ok(Error::Unauthorized))
        );
        assert_eq!(
            f.treasury.try_agent_claim_lp_fees(&trader, &f.market_id),
            Err(Ok(Error::Unauthorized))
        );
        assert!(f.treasury.redeem(&f.agent, &f.market_id) > 0);
    }

    #[test]
    fn inactive_agent_rejected() {
        let f = fixture();
        let trader = Address::generate(&f.env);
        let stranger = Address::generate(&f.env);
        register_agent(&f, &trader, policy(ROLE_TRADE, 20 * USDC, 60 * USDC));
        f.treasury.remove_agent(&trader);
        assert!(!f.treasury.get_agent(&trader).unwrap().active);
        assert_eq!(
            f.treasury
                .try_agent_buy(&trader, &f.market_id, &Outcome::Yes, &USDC, &0),
            Err(Ok(Error::Unauthorized))
        );
        assert_eq!(
            f.treasury
                .try_agent_buy(&stranger, &f.market_id, &Outcome::Yes, &USDC, &0),
            Err(Ok(Error::Unauthorized))
        );
        // Reactivation is a loosening: it waits out the delay.
        f.treasury
            .set_agent(&trader, &policy(ROLE_TRADE, 20 * USDC, 60 * USDC));
        assert!(!f.treasury.get_agent(&trader).unwrap().active);
        assert!(f.treasury.pending_agent(&trader).is_some());
    }

    #[test]
    fn per_agent_daily_cap_enforced_independently() {
        let f = fixture();
        let a = Address::generate(&f.env);
        let b = Address::generate(&f.env);
        register_agent(&f, &a, policy(ROLE_TRADE, 20 * USDC, 20 * USDC));
        register_agent(&f, &b, policy(ROLE_TRADE, 20 * USDC, 20 * USDC));
        f.treasury
            .agent_buy(&a, &f.market_id, &Outcome::Yes, &(20 * USDC), &0);
        assert_eq!(
            f.treasury
                .try_agent_buy(&a, &f.market_id, &Outcome::Yes, &USDC, &0),
            Err(Ok(Error::AgentDailyCapExceeded))
        );
        // `a` exhausting its budget leaves `b`'s untouched.
        f.treasury
            .agent_buy(&b, &f.market_id, &Outcome::No, &(20 * USDC), &0);
        assert_eq!(f.treasury.agent_daily_usage(&a).amount, 20 * USDC);
        assert_eq!(f.treasury.agent_daily_usage(&b).amount, 20 * USDC);
        assert_eq!(f.treasury.daily_usage().amount, 40 * USDC);
        // Per-agent windows slide like the global one.
        f.env.ledger().set_timestamp(25 * BUCKET_SECONDS);
        f.treasury
            .agent_buy(&a, &f.market_id, &Outcome::Yes, &USDC, &0);
    }

    #[test]
    fn global_daily_cap_still_binds_across_agents() {
        let f = fixture();
        let a = Address::generate(&f.env);
        let b = Address::generate(&f.env);
        register_agent(&f, &a, policy(ROLE_TRADE, 20 * USDC, 60 * USDC));
        register_agent(&f, &b, policy(ROLE_TRADE, 20 * USDC, 60 * USDC));
        let m2 = extra_market(&f, 41);
        f.treasury
            .agent_buy(&a, &f.market_id, &Outcome::Yes, &(20 * USDC), &0);
        f.treasury
            .agent_buy(&a, &m2, &Outcome::Yes, &(20 * USDC), &0);
        f.treasury
            .agent_buy(&b, &m2, &Outcome::No, &(20 * USDC), &0);
        assert_eq!(
            f.treasury
                .try_agent_buy(&b, &f.market_id, &Outcome::Yes, &USDC, &0),
            Err(Ok(Error::DailyCapExceeded))
        );
    }

    #[test]
    fn agent_trade_cap_below_global_enforced() {
        let f = fixture();
        let a = Address::generate(&f.env);
        register_agent(&f, &a, policy(ROLE_TRADE, 5 * USDC, 60 * USDC));
        assert_eq!(
            f.treasury
                .try_agent_buy(&a, &f.market_id, &Outcome::Yes, &(6 * USDC), &0),
            Err(Ok(Error::TradeCapExceeded))
        );
        f.treasury
            .agent_buy(&a, &f.market_id, &Outcome::Yes, &(5 * USDC), &0);
    }

    #[test]
    fn set_agent_rejects_policy_above_global_caps() {
        let f = fixture();
        let a = Address::generate(&f.env);
        for bad in [
            policy(ROLE_TRADE, 21 * USDC, 60 * USDC),
            policy(ROLE_TRADE, 20 * USDC, 61 * USDC),
            policy(ROLE_TRADE, 20 * USDC, 10 * USDC),
            policy(0, 20 * USDC, 60 * USDC),
            policy(1 << 3, 20 * USDC, 60 * USDC),
            policy(ROLE_TRADE, 0, 60 * USDC),
            AgentPolicy {
                active: false,
                ..policy(ROLE_TRADE, 20 * USDC, 60 * USDC)
            },
        ] {
            assert_eq!(
                f.treasury.try_set_agent(&a, &bad),
                Err(Ok(Error::InvalidConfig))
            );
        }
    }

    #[test]
    fn new_agent_waits_for_delay_but_narrowing_applies_at_once() {
        let f = fixture();
        let a = Address::generate(&f.env);
        let p = policy(ROLE_TRADE | ROLE_SETTLE, 20 * USDC, 60 * USDC);
        f.treasury.set_agent(&a, &p);
        assert!(has_event(
            &f,
            &AgentPolicyProposed {
                agent: a.clone(),
                roles: p.roles,
                max_trade: p.max_trade,
                max_daily: p.max_daily,
                executable_at: 1_000 + DELAY,
            }
        ));
        assert_eq!(f.treasury.get_agent(&a), None);
        assert_eq!(
            f.treasury.try_execute_agent(&a),
            Err(Ok(Error::TimelockActive))
        );
        assert_eq!(
            f.treasury.try_set_agent(&a, &p),
            Err(Ok(Error::ProposalPending))
        );
        f.env.ledger().set_timestamp(1_000 + DELAY);
        f.treasury.execute_agent(&a);
        assert_eq!(f.treasury.get_agent(&a), Some(p));
        assert_eq!(f.treasury.pending_agent(&a), None);

        // Narrowing (fewer roles, lower caps) is immediate.
        let narrower = policy(ROLE_TRADE, 10 * USDC, 30 * USDC);
        f.treasury.set_agent(&a, &narrower);
        assert!(has_event(
            &f,
            &AgentPolicySet {
                agent: a.clone(),
                roles: ROLE_TRADE,
                max_trade: 10 * USDC,
                max_daily: 30 * USDC,
            }
        ));
        assert_eq!(f.treasury.get_agent(&a), Some(narrower));
        // Widening back is not; a no-op is refused.
        f.treasury.set_agent(&a, &p);
        assert_eq!(f.treasury.get_agent(&a), Some(narrower));
        f.treasury.cancel_agent(&a);
        assert_eq!(f.treasury.pending_agent(&a), None);
        assert_eq!(
            f.treasury.try_set_agent(&a, &narrower),
            Err(Ok(Error::InvalidConfig))
        );
    }

    #[test]
    fn agent_enumeration_is_bounded_and_counts_each_agent_once() {
        let f = fixture();
        assert_eq!(f.treasury.agent_count(), 1);
        assert_eq!(f.treasury.agent_at(&0), Some(f.agent.clone()));
        let a = Address::generate(&f.env);
        register_agent(&f, &a, policy(ROLE_TRADE, 20 * USDC, 60 * USDC));
        f.treasury.remove_agent(&a);
        register_agent(&f, &a, policy(ROLE_TRADE, 20 * USDC, 60 * USDC));
        assert_eq!(f.treasury.agent_count(), 2);
        for _ in 2..MAX_AGENTS {
            register_agent(
                &f,
                &Address::generate(&f.env),
                policy(ROLE_TRADE, USDC, USDC),
            );
        }
        assert_eq!(f.treasury.agent_count(), MAX_AGENTS);
        assert_eq!(
            f.treasury
                .try_set_agent(&Address::generate(&f.env), &policy(ROLE_TRADE, USDC, USDC)),
            Err(Ok(Error::InvalidConfig))
        );
    }

    #[test]
    fn reclaim_agent_slot_frees_capacity_and_validates_state() {
        let f = fixture();
        let a = Address::generate(&f.env);
        let p = policy(ROLE_TRADE, 20 * USDC, 60 * USDC);
        register_agent(&f, &a, p.clone());
        assert_eq!(f.treasury.try_reclaim_agent_slot(&a), Err(Ok(Error::AgentStillActive)));
        for _ in 2..MAX_AGENTS {
            register_agent(&f, &Address::generate(&f.env), policy(ROLE_TRADE, USDC, USDC));
        }
        let tail = f.treasury.agent_at(&(MAX_AGENTS - 1)).unwrap();
        f.treasury.remove_agent(&a);
        f.treasury.set_agent(&a, &policy(ROLE_TRADE, 30 * USDC, 60 * USDC));
        assert_eq!(f.treasury.try_reclaim_agent_slot(&a), Err(Ok(Error::ProposalPending)));
        f.treasury.cancel_agent(&a);
        let mut t = f.env.ledger().timestamp() + (BUCKETS as u64 + 1) * BUCKET_SECONDS;
        f.env.ledger().set_timestamp(t);
        f.treasury.reclaim_agent_slot(&a);
        assert!(has_event(&f, &AgentSlotReclaimed { agent: a.clone(), slot: 1, moved: Some(tail.clone()) }));
        assert_eq!(f.treasury.agent_count(), MAX_AGENTS - 1);
        assert_eq!(f.treasury.agent_at(&1), Some(tail));
        assert_eq!(f.treasury.get_agent(&a).map(|x| x.active), Some(false));
        let extra = Address::generate(&f.env);
        register_agent(&f, &extra, policy(ROLE_TRADE, USDC, USDC));
        assert_eq!(f.treasury.agent_count(), MAX_AGENTS);
        // Legacy layout without AgentSlot: tightening must not re-enumerate.
        f.env.as_contract(&f.treasury.address, || {
            f.env.storage().persistent().remove(&DataKey::AgentSlot(extra.clone()));
        });
        f.treasury.set_agent(&extra, &policy(ROLE_TRADE, USDC / 2, USDC));
        assert_eq!(f.treasury.agent_count(), MAX_AGENTS);
        t += 1;
        f.env.ledger().set_timestamp(t);
    }

    #[test]
    fn reclaim_agent_slot_checks_windows_tail_and_reregistration() {
        let f = fixture();
        let a = Address::generate(&f.env);
        let b = Address::generate(&f.env);
        let p = policy(ROLE_SETTLE | ROLE_TRADE, 20 * USDC, 60 * USDC);
        register_agent(&f, &a, p.clone());
        register_agent(&f, &b, p.clone());
        // Live AgentWindow usage blocks reclaim until 25h window expires.
        let now_hour = f.env.ledger().timestamp() / BUCKET_SECONDS;
        f.env.as_contract(&f.treasury.address, || {
            let mut w = Treasury::empty_window(&f.env, now_hour);
            w.amounts.set(0, 100);
            Treasury::put_persistent(&f.env, &DataKey::AgentWindow(a.clone()), &w);
        });
        f.treasury.remove_agent(&a);
        assert_eq!(f.treasury.try_reclaim_agent_slot(&a), Err(Ok(Error::AgentUsageLive)));
        // Live DataBudgetWindow usage also blocks reclaim.
        let t = f.env.ledger().timestamp() + (BUCKETS as u64 + 1) * BUCKET_SECONDS;
        f.env.ledger().set_timestamp(t);
        f.env.as_contract(&f.treasury.address, || {
            let mut dw = Treasury::empty_window(&f.env, t / BUCKET_SECONDS);
            dw.amounts.set(0, 50);
            Treasury::put_persistent(&f.env, &DataKey::DataBudgetWindow(a.clone()), &dw);
        });
        assert_eq!(f.treasury.try_reclaim_agent_slot(&a), Err(Ok(Error::AgentUsageLive)));
        // Advance past DataBudgetWindow; reclaim last slot (moved: None) for b first.
        let t2 = t + (BUCKETS as u64 + 1) * BUCKET_SECONDS;
        f.env.ledger().set_timestamp(t2);
        f.treasury.remove_agent(&b);
        f.treasury.reclaim_agent_slot(&b);
        assert!(has_event(&f, &AgentSlotReclaimed { agent: b.clone(), slot: 2, moved: None }));
        // Reclaim slot 0 (f.agent) while `a` is inactive and `b` is reclaimed; add settler `c` first.
        let c = Address::generate(&f.env);
        register_agent(&f, &c, policy(ROLE_SETTLE, USDC, USDC));
        f.treasury.remove_agent(&f.agent);
        f.treasury.reclaim_agent_slot(&f.agent);
        assert!(has_event(&f, &AgentSlotReclaimed { agent: f.agent.clone(), slot: 0, moved: Some(c.clone()) }));
        assert_eq!(f.treasury.get_config().agent, c);
        // Re-registering reclaimed agent `b` goes through NeedsDelay and increments agent_count.
        let count_before = f.treasury.agent_count();
        f.treasury.set_agent(&b, &p);
        assert!(f.treasury.pending_agent(&b).is_some());
        f.env.ledger().set_timestamp(t2 + DELAY);
        f.treasury.execute_agent(&b);
        assert_eq!(f.treasury.agent_count(), count_before + 1);
    }

    #[test]
    fn last_settle_capable_agent_cannot_be_removed() {
        let f = fixture();
        assert_eq!(
            f.treasury.try_remove_agent(&f.agent),
            Err(Ok(Error::InvalidConfig))
        );
        assert_eq!(
            f.treasury.try_set_agent(
                &f.agent,
                &policy(ROLE_TRADE | ROLE_CREATE, 20 * USDC, 60 * USDC)
            ),
            Err(Ok(Error::InvalidConfig))
        );
        let keeper = Address::generate(&f.env);
        register_agent(&f, &keeper, policy(ROLE_SETTLE, USDC, USDC));
        f.treasury.remove_agent(&f.agent);
        assert!(has_event(
            &f,
            &AgentRemoved {
                agent: f.agent.clone()
            }
        ));
    }

    #[test]
    fn legacy_config_migrates_to_single_full_role_agent() {
        let f = fixture();
        let core = f.market_core.address.clone();
        f.env.as_contract(&f.treasury_id, || {
            let instance = f.env.storage().instance();
            for key in [
                DataKey::Global,
                DataKey::AgentCount,
                DataKey::OriginalCore,
                DataKey::TotalShares,
            ] {
                instance.remove(&key);
            }
            let persistent = f.env.storage().persistent();
            persistent.remove(&DataKey::Agent(f.agent.clone()));
            persistent.remove(&DataKey::AgentAt(0));
            persistent.remove(&DataKey::Shares(f.admin.clone()));
            instance.set(
                &DataKey::Config,
                &RiskConfig {
                    agent: f.agent.clone(),
                    collateral: f.token.clone(),
                    market_core: core.clone(),
                    max_trade: 20 * USDC,
                    max_market: 50 * USDC,
                    max_daily: 60 * USDC,
                },
            );
            instance.set(&DataKey::NetCap, &(30 * USDC));
        });

        let global = f.treasury.get_global();
        assert_eq!(global.max_net_exposure, 30 * USDC);
        assert_eq!(global.market_core, core);
        assert_eq!(
            f.treasury.get_agent(&f.agent),
            Some(policy(ROLE_ALL, 20 * USDC, 60 * USDC))
        );
        assert_eq!(f.treasury.agent_count(), 1);
        assert_eq!(f.treasury.get_config().agent, f.agent);
        // The pre-vault balance became the admin's shares.
        assert!(f.treasury.shares_of(&f.admin) > 0);
        f.env.as_contract(&f.treasury_id, || {
            let instance = f.env.storage().instance();
            assert!(!instance.has(&DataKey::Config));
            assert!(!instance.has(&DataKey::NetCap));
        });
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(20 * USDC), &0);
    }

    #[test]
    fn trade_authorized_event_attributes_acting_agent() {
        let f = fixture();
        let b = Address::generate(&f.env);
        register_agent(&f, &b, policy(ROLE_TRADE, 20 * USDC, 60 * USDC));
        f.treasury
            .agent_buy(&b, &f.market_id, &Outcome::Yes, &(5 * USDC), &0);
        assert!(has_event(
            &f,
            &TradeAuthorized {
                market_id: f.market_id,
                agent: b.clone(),
                amount: 5 * USDC,
                market_total: 5 * USDC,
                daily_total: 5 * USDC,
            }
        ));
    }

    #[test]
    fn wrong_caller_cannot_set_or_remove_agent() {
        let f = fixture();
        let not_admin = Address::generate(&f.env);
        let target = Address::generate(&f.env);
        let p = policy(ROLE_TRADE, USDC, USDC);
        f.env.set_auths(&[]);
        let mock =
            |fn_name: &'static str, args: soroban_sdk::Vec<soroban_sdk::Val>| (fn_name, args);
        let calls = [
            mock("set_agent", (target.clone(), p).into_val(&f.env)),
            mock("remove_agent", (f.agent.clone(),).into_val(&f.env)),
            mock("cancel_agent", (target.clone(),).into_val(&f.env)),
        ];
        for (fn_name, args) in calls.iter() {
            let auth = [MockAuth {
                address: &not_admin,
                invoke: &MockAuthInvoke {
                    contract: &f.treasury_id,
                    fn_name,
                    args: args.clone(),
                    sub_invokes: &[],
                },
            }];
            let client = f.treasury.mock_auths(&auth);
            let failed = match *fn_name {
                "set_agent" => client.try_set_agent(&target, &p).is_err(),
                "remove_agent" => client.try_remove_agent(&f.agent).is_err(),
                _ => client.try_cancel_agent(&target).is_err(),
            };
            assert!(failed, "{fn_name} accepted a non-admin signature");
        }
    }

    #[test]
    fn wrong_agent_signature_rejected_for_agent_buy() {
        let f = fixture();
        let b = Address::generate(&f.env);
        register_agent(&f, &b, policy(ROLE_TRADE, 20 * USDC, 60 * USDC));
        let amount = 5 * USDC;
        f.env.set_auths(&[]);
        // `f.agent` signs a call that names `b` as the acting agent.
        assert!(f
            .treasury
            .mock_auths(&[MockAuth {
                address: &f.agent,
                invoke: &MockAuthInvoke {
                    contract: &f.treasury_id,
                    fn_name: "agent_buy",
                    args: (b.clone(), f.market_id, Outcome::Yes, amount, 0_i128).into_val(&f.env),
                    sub_invokes: &[],
                },
            }])
            .try_agent_buy(&b, &f.market_id, &Outcome::Yes, &amount, &0)
            .is_err());
    }

    // ----- timelocked configuration -----------------------------------------

    fn global_with(f: &Fixture, edit: impl FnOnce(&mut GlobalConfig)) -> GlobalConfig {
        let mut g = f.treasury.get_global();
        edit(&mut g);
        g
    }

    #[test]
    #[should_panic(expected = "Error(Contract, #3)")]
    fn constructor_invalid_caps_panics_with_contract_error_3() {
        fixture_with_caps(20 * USDC, 10 * USDC, 60 * USDC);
    }

    #[test]
    #[should_panic(expected = "Error(Contract, #3)")]
    fn constructor_rejects_config_delay_below_minimum() {
        let default_policy = CreationPolicy {
            max_seed: USDC,
            max_markets_per_window: 100,
            creation_window_secs: 86_400,
            min_close_horizon: 60,
            max_close_horizon: 365 * DAY_SECONDS,
            allowed_categories: 0x3F,
        };
        let max_drawdown = USDC * 10;
        let window_days = 7u32;
        let f = fixture();
        f.env.register(
            Treasury,
            TreasuryArgs::__constructor(
                &f.admin,
                &f.agent,
                &f.token,
                &f.market_core.address,
                &USDC,
                &USDC,
                &USDC,
                &USDC,
                &(MIN_CONFIG_DELAY - 1),
                &max_drawdown,
                &window_days,
                &default_policy,
            ),
        );
    }

    #[test]
    fn tighten_only_applies_immediately_and_emits_event() {
        let f = fixture();
        let old = f.treasury.get_global();
        let new = global_with(&f, |g| {
            g.max_trade = 10 * USDC;
            g.max_daily = 50 * USDC;
        });
        f.treasury.propose_config(&new);
        assert!(has_event(
            &f,
            &ConfigExecuted {
                old,
                new: new.clone(),
                immediate: true,
            }
        ));
        assert_eq!(f.treasury.get_global(), new);
        assert_eq!(f.treasury.pending_config(), None);
        // The global cap now binds even though the agent's own is higher.
        assert_eq!(
            f.treasury
                .try_agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(11 * USDC), &0),
            Err(Ok(Error::TradeCapExceeded))
        );
        assert_eq!(
            f.treasury.try_propose_config(&new),
            Err(Ok(Error::InvalidConfig))
        );
    }

    #[test]
    fn raise_cap_requires_delay() {
        let f = fixture();
        let old = f.treasury.get_global();
        let new = global_with(&f, |g| g.max_daily = 100 * USDC);
        f.treasury.propose_config(&new);
        assert!(has_event(
            &f,
            &ConfigProposed {
                old: old.clone(),
                new: new.clone(),
                executable_at: 1_000 + DELAY,
            }
        ));
        assert_eq!(f.treasury.get_global(), old);
        // Mixed proposals (one cap down, one up) are loosening as a whole.
        f.treasury.cancel_config();
        let mixed = global_with(&f, |g| {
            g.max_trade = 10 * USDC;
            g.max_daily = 100 * USDC;
        });
        f.treasury.propose_config(&mixed);
        assert_eq!(f.treasury.get_global(), old);
        assert_eq!(f.treasury.pending_config().unwrap().config, mixed);
    }

    #[test]
    fn agent_change_requires_delay_and_new_agent_works_after_execute() {
        let f = fixture();
        let fresh = Address::generate(&f.env);
        f.treasury
            .set_agent(&fresh, &policy(ROLE_TRADE, 20 * USDC, 60 * USDC));
        assert_eq!(
            f.treasury
                .try_agent_buy(&fresh, &f.market_id, &Outcome::Yes, &USDC, &0),
            Err(Ok(Error::Unauthorized))
        );
        f.env.ledger().set_timestamp(1_000 + DELAY);
        f.treasury.execute_agent(&fresh);
        f.treasury
            .agent_buy(&fresh, &f.market_id, &Outcome::Yes, &USDC, &0);
    }

    #[test]
    fn execute_before_delay_fails_timelock_active() {
        let f = fixture();
        f.treasury
            .propose_config(&global_with(&f, |g| g.max_daily = 100 * USDC));
        f.env.ledger().set_timestamp(1_000 + DELAY - 1);
        assert_eq!(
            f.treasury.try_execute_config(),
            Err(Ok(Error::TimelockActive))
        );
    }

    #[test]
    fn execute_is_permissionless_after_delay() {
        let f = fixture();
        let old = f.treasury.get_global();
        let new = global_with(&f, |g| g.max_daily = 100 * USDC);
        f.treasury.propose_config(&new);
        f.env.ledger().set_timestamp(1_000 + DELAY);
        f.env.set_auths(&[]);
        f.treasury.execute_config();
        assert!(has_event(
            &f,
            &ConfigExecuted {
                old,
                new: new.clone(),
                immediate: false,
            }
        ));
        assert_eq!(f.treasury.get_global(), new);
    }

    #[test]
    fn cancel_removes_pending_and_blocks_execute() {
        let f = fixture();
        let new = global_with(&f, |g| g.max_daily = 100 * USDC);
        f.treasury.propose_config(&new);
        f.treasury.cancel_config();
        assert!(has_event(&f, &ConfigCancelled { config: new }));
        f.env.ledger().set_timestamp(1_000 + DELAY);
        assert_eq!(
            f.treasury.try_execute_config(),
            Err(Ok(Error::NoPendingConfig))
        );
        assert_eq!(
            f.treasury.try_cancel_config(),
            Err(Ok(Error::NoPendingConfig))
        );
    }

    #[test]
    fn second_loosening_proposal_rejected_while_pending() {
        let f = fixture();
        f.treasury
            .propose_config(&global_with(&f, |g| g.max_daily = 100 * USDC));
        assert_eq!(
            f.treasury
                .try_propose_config(&global_with(&f, |g| g.max_daily = 200 * USDC)),
            Err(Ok(Error::ProposalPending))
        );
        // A tightening still goes through and leaves the pending one queued.
        let tight = global_with(&f, |g| g.max_trade = 10 * USDC);
        f.treasury.propose_config(&tight);
        assert_eq!(f.treasury.get_global(), tight);
        assert!(f.treasury.pending_config().is_some());
    }

    #[test]
    fn market_core_switch_namespaces_exposure_and_allows_legacy_redeem() {
        let f = fixture();
        let old_core = f.market_core.address.clone();
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(20 * USDC), &0);

        let creator = f.market_core.get_market(&f.market_id).creator;
        let new_core_id = register_market_core(
            &f.env,
            (
                f.admin.clone(),
                f.token.clone(),
                f.treasury_id.clone(),
                Address::generate(&f.env),
                100u32,
                10_000u32,
            ),
        );
        let new_core = MarketCoreClient::new(&f.env, &new_core_id);
        f.treasury
            .propose_config(&global_with(&f, |g| g.market_core = new_core_id.clone()));
        f.env.ledger().set_timestamp(1_000 + DELAY);
        f.treasury.execute_config();
        assert_eq!(f.treasury.get_global().market_core, new_core_id);

        // Market id 0 again, in the new core: its exposure is separate.
        let new_market = new_core.create_market(
            &creator,
            &BytesN::from_array(&f.env, &[42; 32]),
            &BytesN::from_array(&f.env, &[142; 32]),
            &String::from_str(&f.env, "ipfs://new-core"),
            &Category::Crypto,
            &MARKET_CLOSE,
            &(100 * USDC),
            &5000u32,
        );
        assert_eq!(new_market, f.market_id);
        f.treasury
            .agent_buy(&f.agent, &new_market, &Outcome::Yes, &(20 * USDC), &0);
        assert_eq!(
            f.treasury.net_position(&new_market),
            NetPosition {
                collateral_in: 20 * USDC,
                collateral_out: 0
            }
        );
        f.env.as_contract(&f.treasury_id, || {
            assert_eq!(
                Treasury::market_exposure(&f.env, &old_core, f.market_id).amount,
                20 * USDC
            );
            assert_eq!(
                Treasury::market_exposure(&f.env, &new_core_id, new_market).amount,
                20 * USDC
            );
        });
        assert_eq!(f.treasury.open_market_count(), 2);
        assert_eq!(f.treasury.net_exposure(), 40 * USDC);

        // The position left behind in the old core is recoverable.
        assert_eq!(
            f.treasury
                .try_legacy_redeem(&f.agent, &new_core_id, &new_market),
            Err(Ok(Error::LegacyCoreUnknown))
        );
        f.env.ledger().set_timestamp(MARKET_CLOSE);
        f.market_core.resolve(&f.market_id, &Outcome::Yes);
        let before = balance(&f, &f.treasury_id);
        let payout = f.treasury.legacy_redeem(&f.agent, &old_core, &f.market_id);
        assert!(payout > 0);
        assert_eq!(balance(&f, &f.treasury_id), before + payout);
        assert_eq!(f.treasury.open_market_count(), 1);
        assert_eq!(
            f.treasury.open_market_at(&0),
            Some(OpenMarket {
                core: new_core_id,
                market_id: new_market
            })
        );
        // The old core's net exposure was settled, the new one's is intact.
        assert_eq!(f.treasury.net_exposure(), 20 * USDC);
    }

    #[test]
    fn collateral_change_rejected_with_nonzero_old_balance() {
        let f = fixture();
        let other = f.env.register_stellar_asset_contract_v2(f.admin.clone());
        assert_eq!(
            f.treasury
                .try_propose_config(&global_with(&f, |g| g.collateral = other.address())),
            Err(Ok(Error::InvalidConfig))
        );

        // An empty treasury may switch.
        let empty = fixture_full(20 * USDC, 50 * USDC, 60 * USDC, 60 * USDC, false);
        let other = empty
            .env
            .register_stellar_asset_contract_v2(empty.admin.clone());
        let mut g = empty.treasury.get_global();
        g.collateral = other.address();
        empty.treasury.propose_config(&g);
        empty.env.ledger().set_timestamp(1_000 + DELAY);
        empty.treasury.execute_config();
        assert_eq!(empty.treasury.get_global().collateral, other.address());
    }

    #[test]
    fn config_delay_cannot_be_shortened() {
        let f = fixture();
        assert_eq!(f.treasury.config_delay(), DELAY);
        assert_eq!(
            f.treasury.try_set_config_delay(&(DELAY - 1)),
            Err(Ok(Error::InvalidConfig))
        );
        f.treasury.set_config_delay(&(2 * DELAY));
        assert!(has_event(
            &f,
            &ConfigDelaySet {
                old: DELAY,
                new: 2 * DELAY
            }
        ));
        f.treasury
            .propose_config(&global_with(&f, |g| g.max_daily = 100 * USDC));
        assert_eq!(
            f.treasury.pending_config().unwrap().executable_at,
            1_000 + 2 * DELAY
        );
    }

    #[test]
    fn wrong_caller_cannot_propose_cancel_or_set_delay() {
        let f = fixture();
        let not_admin = Address::generate(&f.env);
        let new = global_with(&f, |g| g.max_trade = 10 * USDC);
        let prices = DEFAULT_PRICE_POLICY;
        f.env.set_auths(&[]);
        let auth =
            |fn_name: &'static str, args: soroban_sdk::Vec<soroban_sdk::Val>| (fn_name, args);
        let calls = [
            auth("propose_config", (new.clone(),).into_val(&f.env)),
            auth("cancel_config", soroban_sdk::Vec::new(&f.env)),
            auth("set_config_delay", (2 * DELAY,).into_val(&f.env)),
            auth("set_price_policy", (prices,).into_val(&f.env)),
            auth("cancel_price_policy", soroban_sdk::Vec::new(&f.env)),
        ];
        for (fn_name, args) in calls.iter() {
            let mock = [MockAuth {
                address: &not_admin,
                invoke: &MockAuthInvoke {
                    contract: &f.treasury_id,
                    fn_name,
                    args: args.clone(),
                    sub_invokes: &[],
                },
            }];
            let client = f.treasury.mock_auths(&mock);
            let failed = match *fn_name {
                "propose_config" => client.try_propose_config(&new).is_err(),
                "cancel_config" => client.try_cancel_config().is_err(),
                "set_config_delay" => client.try_set_config_delay(&(2 * DELAY)).is_err(),
                "set_price_policy" => client.try_set_price_policy(&prices).is_err(),
                _ => client.try_cancel_price_policy().is_err(),
            };
            assert!(failed, "{fn_name} accepted a non-admin signature");
        }
    }

    // ----- vault ------------------------------------------------------------

    fn vault_fixture() -> Fixture {
        fixture_full(100 * USDC, 200 * USDC, 300 * USDC, 300 * USDC, false)
    }

    fn depositor(f: &Fixture, amount: i128) -> Address {
        let who = Address::generate(&f.env);
        mint(f, &who, amount);
        who
    }

    #[test]
    fn first_deposit_mints_shares_with_virtual_offset() {
        let f = vault_fixture();
        assert_eq!(f.treasury.total_shares(), 0);
        assert_eq!(f.treasury.nav(), 0);
        let alice = depositor(&f, 100 * USDC);
        assert_eq!(
            f.treasury.try_deposit(&alice, &(MIN_DEPOSIT - 1)),
            Err(Ok(Error::DepositTooSmall))
        );
        let shares = f.treasury.deposit(&alice, &(100 * USDC));
        assert!(has_event(
            &f,
            &Deposited {
                owner: alice.clone(),
                amount: 100 * USDC,
                shares,
                nav: 0,
            }
        ));
        assert_eq!(shares, 100 * USDC * VIRTUAL_SHARES - VIRTUAL_SHARES);
        assert_eq!(f.treasury.shares_of(&alice), shares);
        assert_eq!(f.treasury.total_shares(), 100 * USDC * VIRTUAL_SHARES);
        assert_eq!(f.treasury.nav(), 100 * USDC);

        // A pre-funded treasury mints its balance to the admin instead.
        let g = fixture();
        assert_eq!(
            g.treasury.shares_of(&g.admin),
            1_000 * USDC * VIRTUAL_SHARES - VIRTUAL_SHARES
        );
    }

    #[test]
    fn donation_attack_does_not_steal_from_second_depositor() {
        let f = vault_fixture();
        let attacker = depositor(&f, 1_010 * USDC);
        let victim = depositor(&f, 100 * USDC);
        f.treasury.deposit(&attacker, &MIN_DEPOSIT);
        // Donate straight to the treasury to inflate the share price.
        soroban_sdk::token::TokenClient::new(&f.env, &f.token).transfer(
            &attacker,
            &f.treasury_id,
            &(1_000 * USDC),
        );
        let shares = f.treasury.deposit(&victim, &(100 * USDC));
        assert!(shares > 0);
        clear_holding(&f, &victim);
        f.treasury.request_withdraw(&victim, &shares);
        let back = balance(&f, &victim);
        // At most rounding dust is lost, nowhere near the donation's leverage.
        assert!(back >= 100 * USDC - 2, "victim got {back}");

        let attacker_shares = f.treasury.shares_of(&attacker);
        clear_holding(&f, &attacker);
        f.treasury.request_withdraw(&attacker, &attacker_shares);
        assert!(balance(&f, &attacker) <= 1_010 * USDC);
    }

    #[test]
    fn deposit_withdraw_round_trip_never_profits() {
        let mut seed: u64 = 0x9E37_79B9_7F4A_7C15;
        let mut next = move || {
            seed = seed
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            seed >> 11
        };
        for _ in 0..1_000 {
            let nav = (next() % 1_000_000_000_000_000) as i128;
            // 1..2_000 shares per stroop of NAV (1_000 after a first mint).
            let supply = if nav == 0 {
                0
            } else {
                nav * (1 + (next() % 2_000) as i128)
            };
            let amount = MIN_DEPOSIT + (next() % 10_000_000_000_000) as i128;
            let shares = shares_for_deposit(amount, nav, supply).unwrap();
            let back = assets_for_shares(shares, nav + amount, supply + shares).unwrap();
            assert!(
                back <= amount,
                "nav={nav} supply={supply} amount={amount}: {back} > {amount}"
            );
        }

        // And end to end through the contract.
        let f = vault_fixture();
        let alice = depositor(&f, 500 * USDC);
        f.treasury.deposit(&alice, &(123 * USDC));
        let bob = depositor(&f, 500 * USDC);
        for amount in [MIN_DEPOSIT, 77 * USDC + 3, 250 * USDC + 1] {
            let before = balance(&f, &bob);
            let shares = f.treasury.deposit(&bob, &amount);
            clear_holding(&f, &bob);
            f.treasury.request_withdraw(&bob, &shares);
            assert!(balance(&f, &bob) <= before);
        }
    }

    #[test]
    fn nav_counts_complete_sets_and_lp_floor_not_directional_exposure() {
        let f = fixture_with_caps(150 * USDC, 300 * USDC, 300 * USDC);
        let market_id = agent_market(&f, 43);
        f.treasury
            .agent_buy(&f.agent, &market_id, &Outcome::Yes, &(20 * USDC), &0);
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(20 * USDC), &0);
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::No, &(5 * USDC), &0);

        let own = f.market_core.get_market(&market_id);
        let own_pos = f.market_core.get_position(&market_id, &f.treasury_id);
        let ext_pos = f.market_core.get_position(&f.market_id, &f.treasury_id);
        let expected = balance(&f, &f.treasury_id)
            + own_pos.yes.min(own_pos.no)
            + own.reserve_yes.min(own.reserve_no)
            + ext_pos.yes.min(ext_pos.no);
        assert_eq!(f.treasury.nav(), expected);
        assert_eq!(f.treasury.open_market_count(), 2);
        // Directional YES beyond complete sets is worth nothing to NAV.
        assert!(ext_pos.yes > ext_pos.no);
    }

    #[test]
    fn spot_price_pump_does_not_change_nav() {
        let f = fixture();
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(20 * USDC), &0);
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::No, &(10 * USDC), &0);
        let nav = f.treasury.nav();
        let before = f.treasury.market_valuation(&f.market_id);

        let whale = depositor(&f, 500 * USDC);
        f.market_core
            .buy(&whale, &f.market_id, &Outcome::Yes, &(400 * USDC), &0);
        assert!(f.treasury.market_valuation(&f.market_id).spot_value > before.spot_value);
        assert_eq!(f.treasury.nav(), nav);
        f.market_core
            .buy(&whale, &f.market_id, &Outcome::No, &(90 * USDC), &0);
        assert_eq!(f.treasury.nav(), nav);
    }

    #[test]
    fn nav_unchanged_by_redeem_after_resolution() {
        let f = fixture();
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(20 * USDC), &0);
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::No, &(10 * USDC), &0);
        f.env.ledger().set_timestamp(MARKET_CLOSE);
        f.market_core.resolve(&f.market_id, &Outcome::Yes);
        let nav = f.treasury.nav();
        assert_eq!(f.treasury.open_market_count(), 1);
        f.treasury.redeem(&f.agent, &f.market_id);
        assert_eq!(f.treasury.nav(), nav);
        // Nothing is left in the market, so it leaves the index.
        assert_eq!(f.treasury.open_market_count(), 0);
    }

    /// Two depositors, then most of the capital deployed into one market.
    fn deployed_vault() -> (Fixture, Address, Address) {
        let f = vault_fixture();
        let alice = depositor(&f, 100 * USDC);
        let bob = depositor(&f, 100 * USDC);
        f.treasury.deposit(&alice, &(100 * USDC));
        f.treasury.deposit(&bob, &(100 * USDC));
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(100 * USDC), &0);
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::No, &(90 * USDC), &0);
        assert_eq!(balance(&f, &f.treasury_id), 10 * USDC);
        (f, alice, bob)
    }

    #[test]
    fn withdraw_pays_idle_then_queues_remainder() {
        let (f, alice, _) = deployed_vault();
        let shares = f.treasury.shares_of(&alice);
        let nav = f.treasury.nav();
        let assets = assets_for_shares(shares, nav, f.treasury.total_shares()).unwrap();
        assert!(assets > 10 * USDC);

        clear_holding(&f, &alice);
        let (paid, ticket_id) = f.treasury.request_withdraw(&alice, &shares);
        assert!(has_event(
            &f,
            &WithdrawRequested {
                owner: alice.clone(),
                shares,
                assets,
                paid_now: paid,
                ticket_id,
            }
        ));
        assert_eq!(paid, 10 * USDC);
        assert_eq!(ticket_id, 1);
        assert_eq!(f.treasury.shares_of(&alice), 0);
        assert_eq!(f.treasury.queue_reserved(), assets - paid);
        assert_eq!(
            f.treasury.withdraw_ticket(&1),
            Some(WithdrawTicket {
                owner: alice,
                remaining: assets - paid,
                created_at: 1_000,
            })
        );
        assert_eq!(
            f.treasury
                .try_request_withdraw(&Address::generate(&f.env), &1),
            Err(Ok(Error::InsufficientShares))
        );
    }

    #[test]
    fn agent_buy_cannot_spend_queue_reserved_capital() {
        let (f, alice, _) = deployed_vault();
        let shares = f.treasury.shares_of(&alice);
        clear_holding(&f, &alice);
        f.treasury.request_withdraw(&alice, &shares);
        let reserved = f.treasury.queue_reserved();
        // New money arrives without a drain (a plain token transfer, e.g. a
        // donation): 10 USDC more than what the queue is owed. A deposit
        // would pay the queue at once (#277) and leave nothing reserved.
        let carol = depositor(&f, reserved + 10 * USDC);
        donate(&f, &carol, reserved + 10 * USDC);
        assert_queue_consistent(&f);
        let other = extra_market(&f, 44);
        assert_eq!(
            f.treasury
                .try_agent_buy(&f.agent, &other, &Outcome::Yes, &(10 * USDC + 1), &0),
            Err(Ok(Error::CapitalReserved))
        );
        f.treasury
            .agent_buy(&f.agent, &other, &Outcome::Yes, &(10 * USDC), &0);
        assert!(balance(&f, &f.treasury_id) >= reserved);
    }

    // ----- withdrawal queue: drain, window, cancel, transfer, views (#277) ---

    /// Σ ticket.remaining over the live queue == QueueReserved.
    fn assert_queue_consistent(f: &Fixture) {
        let (head, tail) = f.treasury.queue_bounds();
        let mut sum = 0;
        for id in head..tail {
            if let Some(t) = f.treasury.withdraw_ticket(&id) {
                assert!(t.remaining > 0, "ticket {id} kept at zero");
                sum += t.remaining;
            }
        }
        // Nothing live may sit before the head.
        for id in head.saturating_sub(QUEUE_WINDOW)..head {
            assert_eq!(
                f.treasury.withdraw_ticket(&id),
                None,
                "ticket {id} behind head"
            );
        }
        assert_eq!(
            sum,
            f.treasury.queue_reserved(),
            "Σ remaining != QueueReserved"
        );
    }

    /// Sends collateral to the treasury without calling it, so no drain runs.
    fn donate(f: &Fixture, from: &Address, amount: i128) {
        soroban_sdk::token::TokenClient::new(&f.env, &f.token).transfer(
            from,
            &f.treasury_id,
            &amount,
        );
    }

    /// Simulates a loss of idle collateral (e.g. a yield-venue loss).
    fn lose(f: &Fixture, amount: i128) {
        let sink = Address::generate(&f.env);
        f.env.as_contract(&f.treasury_id, || {
            soroban_sdk::token::TokenClient::new(&f.env, &f.token).transfer(
                &f.treasury_id,
                &sink,
                &amount,
            );
        });
    }

    fn sponsor(f: &Fixture, amount: i128) -> Address {
        depositor(f, amount)
    }

    /// `n` depositors of 20 USDC each, capital deployed into complete sets
    /// so that only 10 USDC stays idle, then every depositor requests a full
    /// withdrawal. Returns the fixture and the ticket owners in id order
    /// (ticket `i + 1` belongs to `owners[i]`; the first is partly paid).
    fn queued_vault(n: u32) -> (Fixture, std::vec::Vec<Address>) {
        let f = fixture_full(
            1_000 * USDC,
            2_000 * USDC,
            3_000 * USDC,
            3_000 * USDC,
            false,
        );
        let mut owners = std::vec::Vec::new();
        for _ in 0..n {
            let who = depositor(&f, 20 * USDC);
            f.treasury.deposit(&who, &(20 * USDC));
            owners.push(who);
        }
        let total = 20 * USDC * n as i128;
        let yes = (total - 10 * USDC) / 2 + 5 * USDC;
        let no = total - 10 * USDC - yes;
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &yes, &0);
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::No, &no, &0);
        assert_eq!(balance(&f, &f.treasury_id), 10 * USDC);
        for who in owners.iter() {
            clear_holding(&f, who);
            f.treasury.request_withdraw(who, &f.treasury.shares_of(who));
        }
        assert_eq!(f.treasury.queue_bounds(), (1, n as u64 + 1));
        assert_eq!(balance(&f, &f.treasury_id), 0);
        assert_queue_consistent(&f);
        (f, owners)
    }

    fn remaining(f: &Fixture, id: u64) -> i128 {
        f.treasury
            .withdraw_ticket(&id)
            .map(|t| t.remaining)
            .unwrap_or(0)
    }

    #[test]
    fn settle_market_drains_queue_in_same_tx() {
        let (f, alice, bob) = deployed_vault();
        clear_holding(&f, &alice);
        let (_, t1) = f
            .treasury
            .request_withdraw(&alice, &f.treasury.shares_of(&alice));
        clear_holding(&f, &bob);
        let (paid_bob, t2) = f
            .treasury
            .request_withdraw(&bob, &f.treasury.shares_of(&bob));
        assert_eq!((t1, t2, paid_bob), (1, 2, 0));
        let owed = f.treasury.queue_reserved();
        let (r1, r2) = (remaining(&f, t1), remaining(&f, t2));
        let (a0, b0) = (balance(&f, &alice), balance(&f, &bob));

        f.env.ledger().set_timestamp(MARKET_CLOSE);
        f.market_core.resolve(&f.market_id, &Outcome::Yes);
        let caller = Address::generate(&f.env);
        let report = f.treasury.settle_market(&caller, &f.market_id);
        // Events of the settle_market invocation itself (read before any
        // other call replaces them): it paid the queue, no claim needed.
        assert!(has_event(
            &f,
            &WithdrawPaid {
                ticket_id: t1,
                amount: r1,
            }
        ));
        assert!(has_event(
            &f,
            &WithdrawPaid {
                ticket_id: t2,
                amount: r2,
            }
        ));
        assert!(report.redeemed > 0);
        assert_eq!(balance(&f, &alice) - a0, r1);
        assert_eq!(balance(&f, &bob) - b0, r2);
        assert_eq!(f.treasury.queue_reserved(), 0);
        assert_eq!(owed, r1 + r2);
        assert_eq!(f.treasury.queue_bounds(), (3, 3));
        assert_queue_consistent(&f);
    }

    #[test]
    fn pro_rata_window_dust_to_oldest() {
        let (f, alice, bob) = deployed_vault();
        clear_holding(&f, &alice);
        f.treasury
            .request_withdraw(&alice, &f.treasury.shares_of(&alice));
        clear_holding(&f, &bob);
        f.treasury
            .request_withdraw(&bob, &f.treasury.shares_of(&bob));
        let (a, b) = (remaining(&f, 1), remaining(&f, 2));
        let window_owed = a + b;
        // An odd partial payment that does not divide evenly.
        let available = window_owed / 3 + 7;
        let giver = sponsor(&f, available);
        donate(&f, &giver, available);
        let (a0, b0) = (balance(&f, &alice), balance(&f, &bob));

        assert_eq!(f.treasury.claim_withdraw(&1), available);

        let floor_a = available * a / window_owed;
        let floor_b = available * b / window_owed;
        let dust = available - floor_a - floor_b;
        assert!(dust > 0, "test needs rounding dust");
        // Bob gets exactly his floor; all dust goes to the oldest (Alice).
        assert_eq!(balance(&f, &bob) - b0, floor_b);
        assert_eq!(balance(&f, &alice) - a0, floor_a + dust);
        assert_eq!(remaining(&f, 1), a - floor_a - dust);
        assert_eq!(remaining(&f, 2), b - floor_b);
        // Floors never add up to more than what was available.
        assert_eq!(balance(&f, &f.treasury_id), 0);
        assert_eq!(f.treasury.queue_bounds(), (1, 3));
        assert_queue_consistent(&f);
    }

    #[test]
    fn no_ticket_outside_window_paid_first() {
        let n = QUEUE_WINDOW as u32 + 2;
        let (f, _) = queued_vault(n);
        let window_owed: i128 = (1..=QUEUE_WINDOW).map(|id| remaining(&f, id)).sum();
        let outside: std::vec::Vec<i128> = (QUEUE_WINDOW + 1..=n as u64)
            .map(|id| remaining(&f, id))
            .collect();

        // Less than the window owes: only the window is paid, pro rata.
        let giver = sponsor(&f, 10_000 * USDC);
        donate(&f, &giver, window_owed - 1);
        let last = n as u64;
        f.treasury.claim_withdraw(&last);
        for (i, id) in (QUEUE_WINDOW + 1..=n as u64).enumerate() {
            assert_eq!(
                remaining(&f, id),
                outside[i],
                "ticket {id} paid before the window"
            );
        }
        assert!((1..=QUEUE_WINDOW).any(|id| remaining(&f, id) > 0));
        assert_queue_consistent(&f);

        // Enough for everything: the window is paid off first and the head
        // moves past it; the call's step budget then stops the drain.
        let head = f.treasury.queue_bounds().0;
        let beyond: std::vec::Vec<i128> = (head + QUEUE_WINDOW..=n as u64)
            .map(|id| remaining(&f, id))
            .collect();
        donate(&f, &giver, 1_000 * USDC);
        f.treasury.claim_withdraw(&last);
        assert_eq!(f.treasury.queue_bounds().0, head + QUEUE_WINDOW);
        for (i, id) in (head + QUEUE_WINDOW..=n as u64).enumerate() {
            assert_eq!(remaining(&f, id), beyond[i]);
        }
        // The next drain reaches the rest.
        f.treasury.claim_withdraw(&last);
        assert_eq!(f.treasury.queue_reserved(), 0);
        assert_eq!(f.treasury.queue_bounds(), (n as u64 + 1, n as u64 + 1));
        assert_queue_consistent(&f);
    }

    #[test]
    fn drain_bounded_with_many_holes() {
        let n = 2 * QUEUE_WINDOW as u32 + 2;
        let (f, owners) = queued_vault(n);
        f.env
            .ledger()
            .set_timestamp(f.env.ledger().timestamp() + MIN_CANCEL_DELAY);
        // Cancel everything except the head and the last ticket: a long run
        // of holes between two live tickets.
        for id in 2..n as u64 {
            f.treasury.cancel_withdraw(&owners[id as usize - 1], &id);
        }
        assert_queue_consistent(&f);
        let last = n as u64;
        let last_owed = remaining(&f, last);
        let giver = sponsor(&f, 1_000 * USDC);
        donate(&f, &giver, 1_000 * USDC);

        // Each call reads at most MAX_QUEUE_STEPS ids, holes included, so
        // the last ticket is not reached by the first call...
        f.env.cost_estimate().budget().reset_unlimited();
        f.treasury.claim_withdraw(&1);
        assert_eq!(remaining(&f, 1), 0);
        assert_eq!(remaining(&f, last), last_owed);
        assert_eq!(f.treasury.queue_bounds().0, 1 + MAX_QUEUE_STEPS as u64);
        // ...but the head keeps moving through the holes, call after call.
        let mut calls = 1;
        while remaining(&f, last) > 0 {
            let head = f.treasury.queue_bounds().0;
            f.treasury.claim_withdraw(&last);
            assert!(
                remaining(&f, last) == 0 || f.treasury.queue_bounds().0 > head,
                "every call makes progress"
            );
            calls += 1;
            assert!(calls <= n, "head stalled on holes");
        }
        assert_eq!(f.treasury.queue_reserved(), 0);
        assert_queue_consistent(&f);
    }

    #[test]
    fn drain_never_underflows_when_idle_below_reserved() {
        let (f, _) = queued_vault(3);
        let reserved = f.treasury.queue_reserved();
        // idle < reserved (as after an admin withdraw or a venue loss).
        let giver = sponsor(&f, reserved);
        donate(&f, &giver, reserved / 2);
        f.treasury.claim_withdraw(&1);
        assert_eq!(f.treasury.queue_reserved(), reserved - reserved / 2);
        assert_eq!(balance(&f, &f.treasury_id), 0);
        assert_eq!(
            f.treasury.try_claim_withdraw(&1),
            Err(Ok(Error::NothingToPay))
        );
        assert_queue_consistent(&f);
    }

    #[test]
    fn deposit_drains_queue_and_is_priced_before_the_drain() {
        let (f, alice, _) = deployed_vault();
        clear_holding(&f, &alice);
        f.treasury
            .request_withdraw(&alice, &f.treasury.shares_of(&alice));
        let owed = f.treasury.queue_reserved();
        let nav = f.treasury.nav();
        let supply = f.treasury.total_shares();
        let carol = depositor(&f, 50 * USDC);
        let shares = f.treasury.deposit(&carol, &(50 * USDC));
        assert_eq!(shares, shares_for_deposit(50 * USDC, nav, supply).unwrap());
        assert_eq!(f.treasury.queue_reserved(), owed - (50 * USDC).min(owed));
        assert_queue_consistent(&f);
    }

    #[test]
    fn cancel_after_loss_capped_at_burned_shares() {
        let f = vault_fixture();
        let alice = depositor(&f, 20 * USDC);
        let bob = depositor(&f, 80 * USDC);
        let carol = depositor(&f, 100 * USDC);
        f.treasury.deposit(&alice, &(20 * USDC));
        f.treasury.deposit(&bob, &(80 * USDC));
        f.treasury.deposit(&carol, &(100 * USDC));
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(100 * USDC), &0);
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::No, &(90 * USDC), &0);
        // Bob queues first and takes the idle 10 USDC.
        clear_holding(&f, &bob);
        f.treasury
            .request_withdraw(&bob, &f.treasury.shares_of(&bob));
        let rb = f.treasury.queue_reserved();
        // Collateral comes back but less than Bob is owed, so Alice's
        // request is fully queued.
        let giver = sponsor(&f, rb);
        donate(&f, &giver, rb - 1);
        let burned = f.treasury.shares_of(&alice);
        clear_holding(&f, &alice);
        let (paid, t) = f.treasury.request_withdraw(&alice, &burned);
        assert_eq!(paid, 0);
        let ra = remaining(&f, t);
        // A loss after the request, larger than Alice's claim: NAV per share
        // falls far enough that NAV pricing alone would hand her more shares
        // than she burned.
        assert!(2 * ra < rb - 1, "enough idle to lose");
        lose(&f, 2 * ra);
        f.env
            .ledger()
            .set_timestamp(f.env.ledger().timestamp() + MIN_CANCEL_DELAY);

        let nav_released = f.treasury.nav() + ra;
        let at_nav = shares_for_deposit(ra, nav_released, f.treasury.total_shares()).unwrap();
        assert!(
            at_nav > burned,
            "the loss must make NAV pricing favour Alice"
        );
        let minted = f.treasury.cancel_withdraw(&alice, &t);
        assert!(has_event(
            &f,
            &WithdrawCancelled {
                ticket_id: t,
                owner: alice.clone(),
                assets: ra,
                shares: minted,
            }
        ));
        assert_eq!(
            minted, burned,
            "capped at the shares burned for these assets"
        );
        assert_eq!(f.treasury.shares_of(&alice), burned);
        assert_eq!(f.treasury.withdraw_ticket(&t), None);
        assert_queue_consistent(&f);
    }

    #[test]
    fn cancel_after_gain_mints_at_current_nav() {
        let (f, alice, bob) = deployed_vault();
        clear_holding(&f, &bob);
        f.treasury
            .request_withdraw(&bob, &f.treasury.shares_of(&bob));
        let burned = f.treasury.shares_of(&alice);
        clear_holding(&f, &alice);
        let (_, t) = f.treasury.request_withdraw(&alice, &burned);
        // A gain after the request (fees, a donation...) raises NAV, but
        // not enough idle arrives to pay the queue.
        let giver = sponsor(&f, 1_000 * USDC);
        donate(&f, &giver, 5 * USDC);
        f.env
            .ledger()
            .set_timestamp(f.env.ledger().timestamp() + MIN_CANCEL_DELAY);
        let minted = f.treasury.cancel_withdraw(&alice, &t);
        assert!(minted < burned, "a gain must not be captured by cancelling");
        assert_queue_consistent(&f);
    }

    #[test]
    fn cancel_reads_nav_after_releasing_reservation() {
        let (f, alice, bob) = deployed_vault();
        clear_holding(&f, &bob);
        f.treasury
            .request_withdraw(&bob, &f.treasury.shares_of(&bob));
        clear_holding(&f, &alice);
        let (_, t) = f
            .treasury
            .request_withdraw(&alice, &f.treasury.shares_of(&alice));
        let ra = remaining(&f, t);
        let giver = sponsor(&f, 1_000 * USDC);
        donate(&f, &giver, 5 * USDC);
        f.env
            .ledger()
            .set_timestamp(f.env.ledger().timestamp() + MIN_CANCEL_DELAY);
        let nav_before = f.treasury.nav();
        let supply = f.treasury.total_shares();
        let minted = f.treasury.cancel_withdraw(&alice, &t);
        // NAV subtracts QueueReserved: read after the release it is
        // `nav_before + ra`. Reading it before would subtract `ra` twice and
        // mint more shares.
        let right = shares_for_deposit(ra, nav_before + ra, supply).unwrap();
        let wrong = shares_for_deposit(ra, nav_before, supply).unwrap();
        assert!(wrong > right);
        assert_eq!(minted, right);
    }

    #[test]
    fn cancel_before_delay_rejected() {
        let (f, alice, bob) = deployed_vault();
        clear_holding(&f, &alice);
        let (_, t) = f
            .treasury
            .request_withdraw(&alice, &f.treasury.shares_of(&alice));
        let created = f.treasury.withdraw_ticket(&t).unwrap().created_at;
        f.env.ledger().set_timestamp(created + MIN_CANCEL_DELAY - 1);
        assert_eq!(
            f.treasury.try_cancel_withdraw(&alice, &t),
            Err(Ok(Error::CancelTooEarly))
        );
        f.env.ledger().set_timestamp(created + MIN_CANCEL_DELAY);
        assert_eq!(
            f.treasury.try_cancel_withdraw(&bob, &t),
            Err(Ok(Error::Unauthorized))
        );
        assert_eq!(
            f.treasury.try_cancel_withdraw(&alice, &99),
            Err(Ok(Error::TicketNotFound))
        );
        // #501: cancelling is `Op::RequestWithdraw`, open while paused and
        // closed only in an emergency.
        f.treasury.set_paused(&true);
        f.treasury.declare_emergency(&Symbol::new(&f.env, "core"));
        assert_eq!(
            f.treasury.try_cancel_withdraw(&alice, &t),
            Err(Ok(Error::EmergencyMode))
        );
        f.treasury.end_emergency();
        assert!(f.treasury.cancel_withdraw(&alice, &t) > 0);
        assert_queue_consistent(&f);
    }

    #[test]
    fn legacy_ticket_not_cancellable() {
        let (f, alice, _) = deployed_vault();
        clear_holding(&f, &alice);
        let (_, t) = f
            .treasury
            .request_withdraw(&alice, &f.treasury.shares_of(&alice));
        // A ticket written before #277 has no TicketMeta.
        f.env.as_contract(&f.treasury_id, || {
            f.env.storage().persistent().remove(&DataKey::TicketMeta(t));
        });
        f.env
            .ledger()
            .set_timestamp(f.env.ledger().timestamp() + MIN_CANCEL_DELAY);
        assert_eq!(
            f.treasury.try_cancel_withdraw(&alice, &t),
            Err(Ok(Error::TicketNotCancellable))
        );
        // It still decodes, transfers and drains.
        let carol = Address::generate(&f.env);
        f.treasury.transfer_ticket(&alice, &carol, &t);
        let owed = remaining(&f, t);
        let giver = sponsor(&f, owed);
        donate(&f, &giver, owed);
        assert_eq!(f.treasury.claim_withdraw(&t), owed);
        assert_eq!(balance(&f, &carol), owed);
        assert_queue_consistent(&f);
    }

    #[test]
    fn transfer_then_cancel_by_new_owner() {
        let (f, alice, _) = deployed_vault();
        let burned = f.treasury.shares_of(&alice);
        clear_holding(&f, &alice);
        let (_, t) = f.treasury.request_withdraw(&alice, &burned);
        let carol = Address::generate(&f.env);
        let mallory = Address::generate(&f.env);
        assert_eq!(
            f.treasury.try_transfer_ticket(&mallory, &carol, &t),
            Err(Ok(Error::Unauthorized))
        );
        f.treasury.transfer_ticket(&alice, &carol, &t);
        assert!(has_event(
            &f,
            &TicketTransferred {
                ticket_id: t,
                from: alice.clone(),
                to: carol.clone(),
            }
        ));
        assert_eq!(f.treasury.withdraw_ticket(&t).unwrap().owner, carol);
        f.env
            .ledger()
            .set_timestamp(f.env.ledger().timestamp() + MIN_CANCEL_DELAY);
        assert_eq!(
            f.treasury.try_cancel_withdraw(&alice, &t),
            Err(Ok(Error::Unauthorized))
        );
        let minted = f.treasury.cancel_withdraw(&carol, &t);
        assert!(minted > 0 && minted <= burned);
        assert_eq!(f.treasury.shares_of(&carol), minted);
        assert_queue_consistent(&f);
    }

    #[test]
    fn cancel_and_transfer_require_owner_auth() {
        let (f, alice, _) = deployed_vault();
        clear_holding(&f, &alice);
        let (_, t) = f
            .treasury
            .request_withdraw(&alice, &f.treasury.shares_of(&alice));
        f.env
            .ledger()
            .set_timestamp(f.env.ledger().timestamp() + MIN_CANCEL_DELAY);
        f.env.set_auths(&[]);
        assert!(f.treasury.try_cancel_withdraw(&alice, &t).is_err());
        assert!(f
            .treasury
            .try_transfer_ticket(&alice, &Address::generate(&f.env), &t)
            .is_err());
    }

    #[test]
    fn estimated_unlock_orders_by_close_time() {
        let f = vault_fixture();
        let alice = depositor(&f, 20 * USDC);
        let bob = depositor(&f, 180 * USDC);
        f.treasury.deposit(&alice, &(20 * USDC));
        f.treasury.deposit(&bob, &(180 * USDC));
        // Index order: the late market first (big), the early one second
        // (small). Sorting by close time must put the early one first.
        let late = extra_market(&f, 70);
        f.treasury
            .agent_buy(&f.agent, &late, &Outcome::Yes, &(85 * USDC), &0);
        f.treasury
            .agent_buy(&f.agent, &late, &Outcome::No, &(85 * USDC), &0);
        let creator = f.market_core.get_market(&f.market_id).creator;
        let early_close = MARKET_CLOSE - 10 * DAY_SECONDS;
        let early = f.market_core.create_market(
            &creator,
            &BytesN::from_array(&f.env, &[71; 32]),
            &BytesN::from_array(&f.env, &[171; 32]),
            &String::from_str(&f.env, "ipfs://early"),
            &Category::Crypto,
            &early_close,
            &(100 * USDC),
            &5000u32,
        );
        f.treasury
            .agent_buy(&f.agent, &early, &Outcome::Yes, &(15 * USDC), &0);
        f.treasury
            .agent_buy(&f.agent, &early, &Outcome::No, &(15 * USDC), &0);
        assert_eq!(balance(&f, &f.treasury_id), 0);
        assert_eq!(f.treasury.open_market_at(&0).unwrap().market_id, late);

        clear_holding(&f, &alice);
        let (_, ta) = f
            .treasury
            .request_withdraw(&alice, &f.treasury.shares_of(&alice));
        let early_floor = f.treasury.market_valuation(&early).floor_value;
        assert!(
            remaining(&f, ta) <= early_floor,
            "alice fits the early market"
        );
        assert_eq!(f.treasury.estimated_unlock(&ta), Some(early_close));

        clear_holding(&f, &bob);
        let (_, tb) = f
            .treasury
            .request_withdraw(&bob, &f.treasury.shares_of(&bob));
        let pos = f.treasury.queue_position(&tb).unwrap();
        assert_eq!(
            pos,
            QueuePosition {
                index: 1,
                owed_ahead: remaining(&f, ta),
                in_window: true,
                truncated: false,
            }
        );
        // Bob needs both markets: the later close time.
        assert_eq!(f.treasury.estimated_unlock(&tb), Some(MARKET_CLOSE));
        assert_eq!(f.treasury.estimated_unlock(&99), None);
        // Covered by idle already: unlocks now.
        let giver = sponsor(&f, 1_000 * USDC);
        donate(&f, &giver, remaining(&f, ta));
        assert_eq!(
            f.treasury.estimated_unlock(&ta),
            Some(f.env.ledger().timestamp())
        );
    }

    #[test]
    fn queue_views_are_bounded() {
        let (f, owners) = queued_vault(4);
        let page = f.treasury.queue_page(&0, &100);
        assert_eq!(page.len(), 4);
        assert_eq!(page.get(0).unwrap().ticket_id, 1);
        assert_eq!(page.get(3).unwrap().ticket.owner, owners[3]);
        assert_eq!(f.treasury.queue_page(&3, &1).len(), 1);
        assert_eq!(f.treasury.queue_page(&10, &5).len(), 0);
        let p = f.treasury.queue_position(&1).unwrap();
        assert_eq!((p.index, p.owed_ahead, p.in_window), (0, 0, true));
        assert_eq!(f.treasury.queue_position(&99), None);
    }

    #[test]
    fn claim_withdraw_still_permissionless() {
        let (f, alice, _) = deployed_vault();
        clear_holding(&f, &alice);
        let (_, t) = f
            .treasury
            .request_withdraw(&alice, &f.treasury.shares_of(&alice));
        assert_eq!(
            f.treasury.try_claim_withdraw(&t),
            Err(Ok(Error::NothingToPay))
        );
        assert_eq!(
            f.treasury.try_claim_withdraw(&9),
            Err(Ok(Error::TicketNotFound))
        );
        let owed = remaining(&f, t);
        let giver = sponsor(&f, owed);
        donate(&f, &giver, owed);
        let before = balance(&f, &alice);
        // No auth at all: anyone can trigger the payout, which always goes to
        // the ticket's owner.
        f.env.set_auths(&[]);
        assert_eq!(f.treasury.claim_withdraw(&t), owed);
        assert!(has_event(
            &f,
            &WithdrawPaid {
                ticket_id: t,
                amount: owed
            }
        ));
        assert_eq!(balance(&f, &alice), before + owed);
        assert_eq!(f.treasury.withdraw_ticket(&t), None);
        assert_eq!(f.treasury.queue_reserved(), 0);
        assert_eq!(f.treasury.queue_bounds(), (2, 2));
    }

    /// Random request / cancel / proceeds / deposit sequences, in the style
    /// of `deposit_withdraw_round_trip_never_profits`: Σ remaining ==
    /// QueueReserved after every step, and cancelling never returns more
    /// shares than the request burned for the same assets.
    #[test]
    fn queue_random_ops_keep_reserved_and_never_profit() {
        let mut seed: u64 = 0x5DEE_CE66_D1CE_4E5B;
        let mut next = move || {
            seed = seed
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            seed >> 11
        };
        let (f, owners) = queued_vault(4);
        let giver = sponsor(&f, 100_000 * USDC);
        // (ticket id, owner index, shares burned, assets at request)
        let mut live: std::vec::Vec<(u64, usize, i128, i128)> = std::vec::Vec::new();
        for _ in 0..40 {
            match next() % 4 {
                0 => {
                    // Re-deposit and re-request part of it.
                    let i = (next() % owners.len() as u64) as usize;
                    let who = &owners[i];
                    let amount = MIN_DEPOSIT + (next() % (5 * USDC as u64)) as i128;
                    mint(&f, who, amount);
                    f.treasury.deposit(who, &amount);
                    let shares = f.treasury.shares_of(who);
                    let part = 1 + (next() as i128 % shares);
                    let nav = f.treasury.nav();
                    let assets = assets_for_shares(part, nav, f.treasury.total_shares()).unwrap();
                    clear_holding(&f, who);
                    let (_, id) = f.treasury.request_withdraw(who, &part);
                    if id != 0 {
                        live.push((id, i, part, assets));
                    }
                }
                1 => {
                    f.env
                        .ledger()
                        .set_timestamp(f.env.ledger().timestamp() + MIN_CANCEL_DELAY);
                    live.retain(|(id, ..)| f.treasury.withdraw_ticket(id).is_some());
                    if let Some(&(id, i, burned, assets)) =
                        live.get((next() % 8) as usize % live.len().max(1))
                    {
                        let owner = f.treasury.withdraw_ticket(&id).unwrap().owner;
                        let left = remaining(&f, id);
                        let before = f.treasury.shares_of(&owner);
                        if let Ok(Ok(minted)) = f.treasury.try_cancel_withdraw(&owner, &id) {
                            assert!(minted <= burned * left / assets, "cancel profited");
                            assert_eq!(f.treasury.shares_of(&owner), before + minted);
                            let _ = i;
                        }
                    }
                }
                2 => {
                    // Proceeds arrive and someone triggers the drain.
                    let amount = (next() % (30 * USDC as u64)) as i128 + 1;
                    donate(&f, &giver, amount);
                    let head = f.treasury.queue_bounds().0;
                    let _ = f.treasury.try_claim_withdraw(&head);
                }
                _ => {
                    let who = depositor(&f, 50 * USDC);
                    f.treasury
                        .deposit(&who, &(MIN_DEPOSIT + (next() % (40 * USDC as u64)) as i128));
                }
            }
            assert_queue_consistent(&f);
        }
    }

    #[test]
    fn emergency_withdraw_only_while_paused_and_pro_rata_of_idle() {
        let (f, alice, _) = deployed_vault();
        let shares = f.treasury.shares_of(&alice);
        assert_eq!(
            f.treasury.try_emergency_withdraw(&alice, &shares),
            Err(Ok(Error::NotPaused))
        );
        f.treasury.set_paused(&true);
        // #501: a pause alone does not open the exit; an emergency does.
        assert_eq!(
            f.treasury.try_emergency_withdraw(&alice, &shares),
            Err(Ok(Error::Paused))
        );
        f.treasury.declare_emergency(&Symbol::new(&f.env, "core"));
        let supply = f.treasury.total_shares();
        let expected = shares * (10 * USDC) / (supply + VIRTUAL_SHARES);
        assert_eq!(f.treasury.emergency_withdraw(&alice, &shares), expected);
        assert_eq!(balance(&f, &alice), expected);
        assert_eq!(f.treasury.shares_of(&alice), 0);
        assert_eq!(
            f.treasury.try_deposit(&alice, &MIN_DEPOSIT),
            Err(Ok(Error::EmergencyMode))
        );
    }

    /// `count` extra externally-created markets, each with 1 USDC of treasury
    /// exposure.
    fn fill_open_markets(f: &Fixture, count: u32) -> u64 {
        let creator = f.market_core.get_market(&f.market_id).creator;
        mint(f, &creator, count as i128 * 100 * USDC);
        let mut last = f.market_id;
        for i in 0..count {
            last = extra_market(f, 50 + i as u8);
            f.treasury
                .agent_buy(&f.agent, &last, &Outcome::Yes, &(USDC / 10), &0);
        }
        last
    }

    #[test]
    fn open_market_cap_enforced() {
        let f = fixture();
        fill_open_markets(&f, MAX_OPEN_MARKETS);
        assert_eq!(f.treasury.open_market_count(), MAX_OPEN_MARKETS);
        assert_eq!(
            f.treasury
                .try_agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &USDC, &0),
            Err(Ok(Error::TooManyOpenMarkets))
        );
        // Adding to a market already in the index is fine.
        let indexed = f.treasury.open_market_at(&5).unwrap().market_id;
        f.treasury
            .agent_buy(&f.agent, &indexed, &Outcome::Yes, &USDC, &0);
    }

    /// The test host enforces the network's per-transaction limits on every
    /// invocation (instructions, memory, entries), so a `deposit` and a
    /// `request_withdraw` that each walk a full index must simply succeed.
    #[test]
    fn nav_budget_within_limits_at_max_open_markets() {
        let f = fixture();
        fill_open_markets(&f, MAX_OPEN_MARKETS);
        let alice = depositor(&f, 100 * USDC);
        for step in ["deposit", "request_withdraw"] {
            f.env.cost_estimate().budget().reset_unlimited();
            if step == "deposit" {
                f.treasury.deposit(&alice, &(100 * USDC));
            } else {
                clear_holding(&f, &alice);
                f.treasury
                    .request_withdraw(&alice, &f.treasury.shares_of(&alice));
            }
            let used = f.env.cost_estimate().resources();
            std::println!(
                "{step} over {MAX_OPEN_MARKETS} open markets: {} instructions, {} memory bytes, {} reads",
                used.instructions,
                used.mem_bytes,
                used.disk_read_entries
            );
        }
        assert!(f.treasury.nav() > 0);
    }

    #[test]
    fn index_swap_and_pop_keeps_entries_consistent() {
        let f = fixture();
        fill_open_markets(&f, 3);
        let first = f.treasury.open_market_at(&0).unwrap();
        f.env.ledger().set_timestamp(MARKET_CLOSE);
        f.market_core.resolve(&first.market_id, &Outcome::No);
        f.treasury.redeem(&f.agent, &first.market_id);
        assert_eq!(f.treasury.open_market_count(), 2);
        let mut ids: std::vec::Vec<u64> = (0..2)
            .map(|i| f.treasury.open_market_at(&i).unwrap().market_id)
            .collect();
        ids.sort();
        assert!(!ids.contains(&first.market_id));
        assert_eq!(f.treasury.open_market_at(&2), None);
    }

    // ----- price bands ------------------------------------------------------

    fn priced_fixture() -> Fixture {
        let f = fixture();
        install_price_policy(&f.env, &f.treasury_id, DEFAULT_PRICE_POLICY);
        f
    }

    /// Moves `market_id`'s YES price with an outside trader.
    fn push_price(f: &Fixture, market_id: u64, outcome: Outcome, amount: i128) {
        let whale = depositor(f, amount);
        f.market_core.buy(&whale, &market_id, &outcome, &amount, &0);
    }

    #[test]
    fn buy_rejected_when_price_above_band() {
        let f = priced_fixture();
        push_price(&f, f.market_id, Outcome::Yes, 900 * USDC);
        assert!(f.market_core.get_price(&f.market_id, &Outcome::Yes) > 9_500);
        assert_eq!(
            f.treasury
                .try_agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(USDC / 10), &0),
            Err(Ok(Error::PriceOutOfBand))
        );
    }

    #[test]
    fn sell_rejected_when_price_below_band() {
        let f = priced_fixture();
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &USDC, &0);
        push_price(&f, f.market_id, Outcome::No, 900 * USDC);
        assert!(f.market_core.get_price(&f.market_id, &Outcome::Yes) < 500);
        assert_eq!(
            f.treasury
                .try_agent_sell(&f.agent, &f.market_id, &Outcome::Yes, &(USDC / 100), &USDC),
            Err(Ok(Error::PriceOutOfBand))
        );
    }

    #[test]
    fn buy_rejected_when_impact_exceeds_limit() {
        let f = priced_fixture();
        // 20 USDC moves a 100 USDC pool ~893 bps (> 500).
        assert_eq!(
            f.treasury
                .try_agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(20 * USDC), &0),
            Err(Ok(Error::PriceImpactExceeded))
        );
        assert_eq!(f.treasury.daily_usage().amount, 0);
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(5 * USDC), &0);
    }

    #[test]
    fn sell_impact_and_max_shares_in_capped_by_slippage() {
        let f = priced_fixture();
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(5 * USDC), &0);
        let quote = f
            .market_core
            .quote_sell(&f.market_id, &Outcome::Yes, &(2 * USDC));
        // A generous max_shares_in is clamped to quote + 2%, which the
        // same-transaction trade always meets.
        let shares_in = f.treasury.agent_sell(
            &f.agent,
            &f.market_id,
            &Outcome::Yes,
            &(2 * USDC),
            &(10 * quote),
        );
        assert_eq!(shares_in, quote);
    }

    #[test]
    fn zero_min_shares_out_is_replaced_by_slippage_floor() {
        let f = priced_fixture();
        let quote = f
            .market_core
            .quote_buy(&f.market_id, &Outcome::Yes, &(5 * USDC));
        let shares = f
            .treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(5 * USDC), &0);
        assert!(shares >= quote * 9_800 / 10_000);
        assert!(shares > 0);
        // An agent bound above the fill is still honoured, under the
        // treasury's own error code (not market-core's 12).
        let quote = f
            .market_core
            .quote_buy(&f.market_id, &Outcome::Yes, &(5 * USDC));
        assert_eq!(
            f.treasury.try_agent_buy(
                &f.agent,
                &f.market_id,
                &Outcome::Yes,
                &(5 * USDC),
                &(quote + 1)
            ),
            Err(Ok(Error::SlippageExceeded))
        );
    }

    #[test]
    fn market_core_slippage_error_remapped_to_treasury_code() {
        let f = fixture();
        let quote = f.market_core.quote_sell(&f.market_id, &Outcome::Yes, &USDC);
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(5 * USDC), &0);
        assert_eq!(
            f.treasury
                .try_agent_sell(&f.agent, &f.market_id, &Outcome::Yes, &USDC, &(quote / 2)),
            Err(Ok(Error::SlippageExceeded))
        );
        // Other market-core errors are re-raised with market-core's own code
        // (which may coincide numerically with a treasury code).
        let past = f.env.ledger().timestamp() - 1;
        let err = f
            .treasury
            .try_agent_buy_v2(
                &f.agent,
                &f.market_id,
                &Outcome::Yes,
                &USDC,
                &0,
                &0u32,
                &past,
            )
            .unwrap_err();
        assert_ne!(err, Ok(Error::SlippageExceeded));
        // …and the deadline itself surfaces as the typed variant (#490).
        assert_eq!(err, Ok(Error::MarketCoreDeadlineExpired));
    }

    /// `map_market_core_code` and `map_market_core_error` are one table:
    /// every market-core variant decodes to the same treasury code through
    /// both entry points, and a non-contract host error never decodes at all.
    #[test]
    fn market_core_code_mapping_matches_typed_mapping() {
        let all = [
            market_core::Error::NotInitialized,
            market_core::Error::Paused,
            market_core::Error::InvalidFee,
            market_core::Error::InvalidAmount,
            market_core::Error::InvalidProbability,
            market_core::Error::InvalidCloseTime,
            market_core::Error::MarketNotFound,
            market_core::Error::MarketNotOpen,
            market_core::Error::MarketClosed,
            market_core::Error::NotClosedYet,
            market_core::Error::NotFinal,
            market_core::Error::SlippageExceeded,
            market_core::Error::InsufficientShares,
            market_core::Error::InsufficientLiquidity,
            market_core::Error::MarketTooLarge,
            market_core::Error::NothingToRedeem,
            market_core::Error::AlreadyClaimed,
            market_core::Error::Overflow,
            market_core::Error::DeadlineExpired,
            market_core::Error::LimitPriceExceeded,
            market_core::Error::PriceImpactTooHigh,
            market_core::Error::PriceBandExceeded,
            market_core::Error::NoPendingWiring,
            market_core::Error::InvalidWiring,
            market_core::Error::NoPendingAdmin,
            market_core::Error::PendingAdminExpired,
            market_core::Error::ObservationTooOld,
            market_core::Error::RedemptionWindowOpen,
            market_core::Error::RedemptionClosed,
            market_core::Error::NotSupported,
            market_core::Error::BatchTooLarge,
            market_core::Error::CollateralShortfall,
            market_core::Error::InvalidCollateralParams,
            market_core::Error::ResolverMismatch,
            market_core::Error::NoPendingMarketResolver,
            market_core::Error::MarketResolverNotReady,
            market_core::Error::MarketResolverExpired,
            market_core::Error::OldResolverConsentRequired,
            market_core::Error::CollateralNotAllowed,
            market_core::Error::MarketClosedOut,
        ];
        assert_eq!(all.len(), 40);
        for m in all {
            assert_eq!(
                map_market_core_code(soroban_sdk::Error::from_contract_error(m as u32)),
                map_market_core_error(m),
                "{m:?}"
            );
        }
        // Host errors (auth, budget, storage…) are not contract errors and
        // must never be decoded into a market-core variant.
        assert_eq!(
            map_market_core_code(soroban_sdk::Error::from_type_and_code(
                soroban_sdk::xdr::ScErrorType::Context,
                soroban_sdk::xdr::ScErrorCode::InvalidInput
            )),
            Error::MarketCoreCallFailed
        );
    }

    #[test]
    fn sandwich_front_run_causes_agent_trade_to_fail() {
        let f = priced_fixture();
        let attacker = depositor(&f, 1_000 * USDC);
        let before_balance = balance(&f, &f.treasury_id);
        // Big front-run: pushes YES out of band.
        f.market_core
            .buy(&attacker, &f.market_id, &Outcome::Yes, &(800 * USDC), &0);
        assert_eq!(
            f.treasury
                .try_agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(5 * USDC), &0),
            Err(Ok(Error::PriceOutOfBand))
        );
        // Moderate front-run that stays in band: the agent's own bound,
        // quoted before the front-run (as agents/bin/trader.ts does), fails
        // under the treasury's code.
        let g = priced_fixture();
        let quote = g
            .market_core
            .quote_buy(&g.market_id, &Outcome::Yes, &(5 * USDC));
        let attacker = depositor(&g, 1_000 * USDC);
        g.market_core
            .buy(&attacker, &g.market_id, &Outcome::Yes, &(50 * USDC), &0);
        assert!(g.market_core.get_price(&g.market_id, &Outcome::Yes) <= 9_500);
        assert_eq!(
            g.treasury.try_agent_buy(
                &g.agent,
                &g.market_id,
                &Outcome::Yes,
                &(5 * USDC),
                &(quote * 9_950 / 10_000)
            ),
            Err(Ok(Error::SlippageExceeded))
        );
        for t in [&f, &g] {
            assert_eq!(balance(t, &t.treasury_id), before_balance);
            assert_eq!(t.treasury.daily_usage().amount, 0);
            assert_eq!(t.treasury.net_exposure(), 0);
        }
    }

    #[test]
    fn sandwich_small_front_run_within_tolerance_succeeds_with_bounded_cost() {
        let f = priced_fixture();
        let amount = 3 * USDC;
        let clean = f
            .market_core
            .quote_buy(&f.market_id, &Outcome::Yes, &amount);
        let attacker = depositor(&f, 10 * USDC);
        f.market_core
            .buy(&attacker, &f.market_id, &Outcome::Yes, &(2 * USDC), &0);
        let p_before = f.market_core.get_price(&f.market_id, &Outcome::Yes);
        let shares = f
            .treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &amount, &0);
        let p_after = f.market_core.get_price(&f.market_id, &Outcome::Yes);
        assert!(p_after.abs_diff(p_before) <= DEFAULT_PRICE_POLICY.max_impact_bps);
        // The front-run cost the agent something, but a bounded amount: the
        // fill is worse than the clean quote by less than the impact limit.
        assert!(shares < clean);
        assert!(
            (clean - shares) * 10_000 / clean <= (DEFAULT_PRICE_POLICY.max_impact_bps as i128) * 2
        );
    }

    #[test]
    fn band_boundary_equal_is_accepted() {
        let f = fixture();
        let p = f.market_core.get_price(&f.market_id, &Outcome::No);
        install_price_policy(
            &f.env,
            &f.treasury_id,
            PricePolicy {
                max_buy_price_bps: p,
                ..PERMISSIVE
            },
        );
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::No, &USDC, &0);
        // One bps under the price is out of band.
        let p = f.market_core.get_price(&f.market_id, &Outcome::No);
        install_price_policy(
            &f.env,
            &f.treasury_id,
            PricePolicy {
                max_buy_price_bps: p - 1,
                ..PERMISSIVE
            },
        );
        assert_eq!(
            f.treasury
                .try_agent_buy(&f.agent, &f.market_id, &Outcome::No, &USDC, &0),
            Err(Ok(Error::PriceOutOfBand))
        );
    }

    #[test]
    fn create_market_rejects_initial_prob_outside_band() {
        let f = fixture_with_caps(150 * USDC, 300 * USDC, 300 * USDC);
        install_price_policy(&f.env, &f.treasury_id, DEFAULT_PRICE_POLICY);
        for bps in [499u32, 9_501] {
            let (q, r, uri) = create_args(&f, 60);
            assert_eq!(
                f.treasury.try_agent_create_market(
                    &f.agent,
                    &q,
                    &r,
                    &uri,
                    &Category::Macro,
                    &MARKET_CLOSE,
                    &(100 * USDC),
                    &bps,
                ),
                Err(Ok(Error::PriceOutOfBand))
            );
        }
        let (q, r, uri) = create_args(&f, 61);
        f.treasury.agent_create_market(
            &f.agent,
            &q,
            &r,
            &uri,
            &Category::Macro,
            &MARKET_CLOSE,
            &(100 * USDC),
            &500u32,
        );
    }

    #[test]
    fn set_price_policy_validation_and_timelock() {
        let f = priced_fixture();
        for bad in [
            PricePolicy {
                max_buy_price_bps: 10_001,
                ..DEFAULT_PRICE_POLICY
            },
            PricePolicy {
                min_sell_price_bps: 9_500,
                ..DEFAULT_PRICE_POLICY
            },
            PricePolicy {
                max_impact_bps: 0,
                ..DEFAULT_PRICE_POLICY
            },
            PricePolicy {
                max_slippage_bps: 10_000,
                ..DEFAULT_PRICE_POLICY
            },
            DEFAULT_PRICE_POLICY,
        ] {
            assert_eq!(
                f.treasury.try_set_price_policy(&bad),
                Err(Ok(Error::InvalidPricePolicy))
            );
        }
        // Tightening is immediate.
        let tight = PricePolicy {
            max_impact_bps: 300,
            min_sell_price_bps: 1_000,
            ..DEFAULT_PRICE_POLICY
        };
        f.treasury.set_price_policy(&tight);
        assert_eq!(f.treasury.get_price_policy(), tight);
        // Loosening waits.
        f.treasury.set_price_policy(&DEFAULT_PRICE_POLICY);
        assert_eq!(f.treasury.get_price_policy(), tight);
        assert_eq!(
            f.treasury.try_execute_price_policy(),
            Err(Ok(Error::TimelockActive))
        );
        f.env.ledger().set_timestamp(1_000 + DELAY);
        f.treasury.execute_price_policy();
        assert_eq!(f.treasury.get_price_policy(), DEFAULT_PRICE_POLICY);
        assert_eq!(f.treasury.pending_price_policy(), None);
    }

    #[test]
    fn price_checks_cost_estimate_recorded() {
        let measure = |policy: PricePolicy| {
            let f = fixture();
            install_price_policy(&f.env, &f.treasury_id, policy);
            f.env.cost_estimate().budget().reset_unlimited();
            f.treasury
                .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &USDC, &0);
            f.env.cost_estimate().resources().instructions
        };
        let with_checks = measure(DEFAULT_PRICE_POLICY);
        std::println!(
            "agent_buy (price-checked: get_price x2 + quote_buy): {with_checks} instructions"
        );
        assert!(with_checks < 100_000_000);
    }

    fn get_exposure(f: &Fixture, market_id: u64) -> MarketExposure {
        f.env.as_contract(&f.treasury_id, || {
            f.env
                .storage()
                .persistent()
                .get::<DataKey, MarketExposure>(&DataKey::Market(market_id))
                .unwrap()
        })
    }

    // =========================================================================
    // Issue #45: Permissionless settlement of treasury positions
    // =========================================================================

    #[test]
    fn settle_market_redeems_position_after_resolution() {
        let f = fixture();
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(20 * USDC), &0);
        f.env.ledger().set_timestamp(MARKET_CLOSE + 1);
        f.market_core.resolve(&f.market_id, &Outcome::Yes);

        let caller = Address::generate(&f.env);
        let report = f.treasury.settle_market(&caller, &f.market_id);
        assert!(report.redeemed > 0);
        assert_eq!(report.lp_claimed, 0);
        assert!(!report.already_settled);

        let real = f.treasury.realized(&f.market_id);
        assert_eq!(real.position_proceeds, report.redeemed);
        assert_eq!(real.lp_proceeds, 0);
        assert!(real.settled);
    }

    #[test]
    fn settle_market_claims_lp_for_treasury_created_market() {
        let f = fixture_with_caps(200 * USDC, 500 * USDC, 600 * USDC);
        let close = f.env.ledger().timestamp() + 1000;
        let market_id = f.treasury.agent_create_market(
            &f.agent,
            &BytesN::from_array(&f.env, &[21u8; 32]),
            &BytesN::from_array(&f.env, &[22u8; 32]),
            &String::from_str(&f.env, "ipfs://lp-created"),
            &Category::Crypto,
            &close,
            &(100 * USDC),
            &5000u32,
        );
        f.env.ledger().set_timestamp(close + 1);
        f.market_core.resolve(&market_id, &Outcome::Yes);

        let caller = Address::generate(&f.env);
        let report = f.treasury.settle_market(&caller, &market_id);
        assert_eq!(report.redeemed, 0);
        assert!(report.lp_claimed > 0);
        assert!(!report.already_settled);

        let real = f.treasury.realized(&market_id);
        assert_eq!(real.position_proceeds, 0);
        assert_eq!(real.lp_proceeds, report.lp_claimed);
        assert!(real.settled);
    }

    #[test]
    fn settle_market_handles_position_and_lp_together() {
        let f = fixture_with_caps(200 * USDC, 500 * USDC, 600 * USDC);
        let close = f.env.ledger().timestamp() + 1000;
        let market_id = f.treasury.agent_create_market(
            &f.agent,
            &BytesN::from_array(&f.env, &[23u8; 32]),
            &BytesN::from_array(&f.env, &[24u8; 32]),
            &String::from_str(&f.env, "ipfs://both"),
            &Category::Crypto,
            &close,
            &(100 * USDC),
            &5000u32,
        );
        f.treasury
            .agent_buy(&f.agent, &market_id, &Outcome::Yes, &(20 * USDC), &0);
        f.env.ledger().set_timestamp(close + 1);
        f.market_core.resolve(&market_id, &Outcome::Yes);

        let caller = Address::generate(&f.env);
        let report = f.treasury.settle_market(&caller, &market_id);
        assert!(report.redeemed > 0);
        assert!(report.lp_claimed > 0);
        assert!(!report.already_settled);

        let real = f.treasury.realized(&market_id);
        assert_eq!(real.position_proceeds, report.redeemed);
        assert_eq!(real.lp_proceeds, report.lp_claimed);
        assert!(real.settled);
    }

    #[test]
    fn settlement_paths_produce_identical_pnl_and_net_position() {
        #[derive(Clone, Copy)]
        enum SettlePath {
            RedeemThenClaimLp,
            ClaimLpThenRedeem,
            PermissionlessSettle,
            RedeemThenSettle,
        }

        let paths = [
            SettlePath::RedeemThenClaimLp,
            SettlePath::ClaimLpThenRedeem,
            SettlePath::PermissionlessSettle,
            SettlePath::RedeemThenSettle,
        ];

        let mut baseline: Option<(MarketPnl, NetPosition)> = None;
        for (idx, path) in paths.iter().enumerate() {
            let f = fixture_with_caps(200 * USDC, 500 * USDC, 600 * USDC);
            let close = f.env.ledger().timestamp() + 1000;
            let mut q = [0u8; 32];
            q[0] = 30 + idx as u8;
            let mut s = [0u8; 32];
            s[0] = 40 + idx as u8;
            let market_id = f.treasury.agent_create_market(
                &f.agent,
                &BytesN::from_array(&f.env, &q),
                &BytesN::from_array(&f.env, &s),
                &String::from_str(&f.env, "ipfs://equiv"),
                &Category::Crypto,
                &close,
                &(100 * USDC),
                &5000u32,
            );
            f.treasury
                .agent_buy(&f.agent, &market_id, &Outcome::Yes, &(20 * USDC), &0);
            f.env.ledger().set_timestamp(close + 1);
            f.market_core.resolve(&market_id, &Outcome::Yes);

            let caller = Address::generate(&f.env);
            match path {
                SettlePath::RedeemThenClaimLp => {
                    f.treasury.redeem(&f.agent, &market_id);
                    f.treasury.claim_pool_remainder(&f.agent, &market_id);
                }
                SettlePath::ClaimLpThenRedeem => {
                    f.treasury.claim_pool_remainder(&f.agent, &market_id);
                    f.treasury.redeem(&f.agent, &market_id);
                }
                SettlePath::PermissionlessSettle => {
                    f.treasury.settle_market(&caller, &market_id);
                }
                SettlePath::RedeemThenSettle => {
                    f.treasury.redeem(&f.agent, &market_id);
                    f.treasury.settle_market(&caller, &market_id);
                }
            }

            let pnl = f.treasury.market_pnl(&market_id);
            let net = f.treasury.net_position(&market_id);
            assert!(pnl.realized);
            match &baseline {
                None => baseline = Some((pnl, net)),
                Some((exp_pnl, exp_net)) => {
                    assert_eq!(pnl, *exp_pnl);
                    assert_eq!(net, *exp_net);
                }
            }
        }
    }

    #[test]
    fn settle_market_is_idempotent_and_never_errors_on_retry() {
        let f = fixture();
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(20 * USDC), &0);
        f.env.ledger().set_timestamp(MARKET_CLOSE + 1);
        f.market_core.resolve(&f.market_id, &Outcome::Yes);

        let caller = Address::generate(&f.env);
        let first = f.treasury.settle_market(&caller, &f.market_id);
        assert!(!first.already_settled);

        let second = f.treasury.settle_market(&caller, &f.market_id);
        assert_eq!(second.redeemed, 0);
        assert_eq!(second.lp_claimed, 0);
        assert!(second.already_settled);
    }

    #[test]
    fn settle_market_on_open_market_returns_market_not_final() {
        let f = fixture();
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(20 * USDC), &0);
        let caller = Address::generate(&f.env);
        let err = f.treasury.try_settle_market(&caller, &f.market_id);
        assert_eq!(err, Err(Ok(Error::MarketNotFinal)));
    }

    #[test]
    fn settle_market_after_agent_redeem_reports_only_lp() {
        let f = fixture_with_caps(200 * USDC, 500 * USDC, 600 * USDC);
        let close = f.env.ledger().timestamp() + 1000;
        let market_id = f.treasury.agent_create_market(
            &f.agent,
            &BytesN::from_array(&f.env, &[25u8; 32]),
            &BytesN::from_array(&f.env, &[26u8; 32]),
            &String::from_str(&f.env, "ipfs://agent-then-settle"),
            &Category::Crypto,
            &close,
            &(100 * USDC),
            &5000u32,
        );
        f.treasury
            .agent_buy(&f.agent, &market_id, &Outcome::Yes, &(20 * USDC), &0);
        f.env.ledger().set_timestamp(close + 1);
        f.market_core.resolve(&market_id, &Outcome::Yes);

        let redeemed = f.treasury.redeem(&f.agent, &market_id);
        assert!(redeemed > 0);

        let caller = Address::generate(&f.env);
        let report = f.treasury.settle_market(&caller, &market_id);
        assert_eq!(report.redeemed, 0);
        assert!(report.lp_claimed > 0);
        assert!(!report.already_settled);

        let real = f.treasury.realized(&market_id);
        assert_eq!(real.position_proceeds, redeemed);
        assert_eq!(real.lp_proceeds, report.lp_claimed);
        assert!(real.settled);
    }

    #[test]
    fn settle_market_works_while_treasury_paused() {
        let f = fixture();
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(20 * USDC), &0);
        f.env.ledger().set_timestamp(MARKET_CLOSE + 1);
        f.market_core.resolve(&f.market_id, &Outcome::Yes);

        f.treasury.set_paused(&true);
        let caller = Address::generate(&f.env);
        let report = f.treasury.settle_market(&caller, &f.market_id);
        assert!(report.redeemed > 0);
    }

    #[test]
    fn settle_market_callable_by_any_address() {
        let f = fixture();
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(20 * USDC), &0);
        f.env.ledger().set_timestamp(MARKET_CLOSE + 1);
        f.market_core.resolve(&f.market_id, &Outcome::Yes);

        let caller = Address::generate(&f.env);
        f.env.set_auths(&[]);
        let report = f
            .treasury
            .mock_auths(&[MockAuth {
                address: &caller,
                invoke: &MockAuthInvoke {
                    contract: &f.treasury_id,
                    sub_invokes: &[],
                    fn_name: "settle_market",
                    args: (&caller, f.market_id).into_val(&f.env),
                },
            }])
            .settle_market(&caller, &f.market_id);
        assert!(report.redeemed > 0);
    }

    #[test]
    fn voided_market_settles_with_half_value() {
        let f = fixture();
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(20 * USDC), &0);
        f.env.ledger().set_timestamp(MARKET_CLOSE + 1);
        f.market_core.void_market(&f.market_id);

        let caller = Address::generate(&f.env);
        let report = f.treasury.settle_market(&caller, &f.market_id);
        assert!(report.redeemed > 0);
        let real = f.treasury.realized(&f.market_id);
        assert_eq!(real.position_proceeds, report.redeemed);
        assert!(real.settled);
    }

    #[test]
    fn exposure_marked_closed_but_lifetime_amount_unchanged() {
        let f = fixture();
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(20 * USDC), &0);
        let before = get_exposure(&f, f.market_id);
        assert!(before.open);

        f.env.ledger().set_timestamp(MARKET_CLOSE + 1);
        f.market_core.resolve(&f.market_id, &Outcome::Yes);

        let caller = Address::generate(&f.env);
        f.treasury.settle_market(&caller, &f.market_id);

        let after = get_exposure(&f, f.market_id);
        assert!(!after.open);
        assert_eq!(after.amount, before.amount);
    }

    #[test]
    fn realized_view_matches_token_balance_delta() {
        let f = fixture();
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(20 * USDC), &0);
        f.env.ledger().set_timestamp(MARKET_CLOSE + 1);
        f.market_core.resolve(&f.market_id, &Outcome::Yes);

        let token = soroban_sdk::token::TokenClient::new(&f.env, &f.token);
        let bal_before = token.balance(&f.treasury_id);

        let caller = Address::generate(&f.env);
        let report = f.treasury.settle_market(&caller, &f.market_id);
        assert!(has_event(
            &f,
            &MarketSettled {
                market_id: f.market_id,
                redeemed: report.redeemed,
                lp_claimed: report.lp_claimed,
                settled_by: caller,
            }
        ));
        let bal_after = token.balance(&f.treasury_id);
        assert_eq!(bal_after - bal_before, report.redeemed + report.lp_claimed);
    }

    // =========================================================================
    // Issue #46: Realized PnL and Drawdown Auto-Pause
    // =========================================================================

    #[test]
    fn losing_market_realizes_negative_pnl_on_redeem() {
        let f = fixture();
        let cost = 20 * USDC;
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &cost, &0);
        f.env.ledger().set_timestamp(MARKET_CLOSE + 1);
        f.market_core.resolve(&f.market_id, &Outcome::No);

        let caller = Address::generate(&f.env);
        f.treasury.settle_market(&caller, &f.market_id);

        let pnl = f.treasury.market_pnl(&f.market_id);
        assert_eq!(pnl.cost, cost);
        assert_eq!(pnl.proceeds, 0);
        assert!(pnl.realized);
        assert_eq!(f.treasury.window_pnl(), -cost);
    }

    #[test]
    fn winning_market_realizes_positive_pnl() {
        let f = fixture();
        let cost = 20 * USDC;
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &cost, &0);
        f.env.ledger().set_timestamp(MARKET_CLOSE + 1);
        f.market_core.resolve(&f.market_id, &Outcome::Yes);

        let caller = Address::generate(&f.env);
        let report = f.treasury.settle_market(&caller, &f.market_id);
        assert!(report.redeemed > cost);

        let pnl = f.treasury.market_pnl(&f.market_id);
        assert_eq!(pnl.cost, cost);
        assert_eq!(pnl.proceeds, report.redeemed);
        assert!(pnl.realized);
        assert_eq!(f.treasury.window_pnl(), report.redeemed - cost);
    }

    #[test]
    fn partial_sells_do_not_realize_before_final() {
        let f = fixture();
        let cost = 20 * USDC;
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &cost, &0);
        f.treasury.agent_sell(
            &f.agent,
            &f.market_id,
            &Outcome::Yes,
            &(5 * USDC),
            &i128::MAX,
        );

        let pnl = f.treasury.market_pnl(&f.market_id);
        assert_eq!(pnl.cost, cost);
        assert!(pnl.proceeds > 0);
        assert!(!pnl.realized);
        assert_eq!(f.treasury.window_pnl(), 0);
    }

    #[test]
    fn void_market_pnl_includes_rounding_dust() {
        let f = fixture();
        let cost = 20 * USDC;
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &cost, &0);
        f.env.ledger().set_timestamp(MARKET_CLOSE + 1);
        f.market_core.void_market(&f.market_id);

        let caller = Address::generate(&f.env);
        let report = f.treasury.settle_market(&caller, &f.market_id);

        let pnl = f.treasury.market_pnl(&f.market_id);
        assert_eq!(pnl.cost, cost);
        assert_eq!(pnl.proceeds, report.redeemed);
        assert!(pnl.realized);
        assert_eq!(f.treasury.window_pnl(), report.redeemed - cost);
    }

    #[test]
    fn lp_remainder_counts_toward_proceeds_for_created_markets() {
        let f = fixture_with_caps(200 * USDC, 500 * USDC, 600 * USDC);
        let close = f.env.ledger().timestamp() + 1000;
        let seed = 100 * USDC;
        let market_id = f.treasury.agent_create_market(
            &f.agent,
            &BytesN::from_array(&f.env, &[31u8; 32]),
            &BytesN::from_array(&f.env, &[32u8; 32]),
            &String::from_str(&f.env, "ipfs://lp-pnl"),
            &Category::Crypto,
            &close,
            &seed,
            &5000u32,
        );
        f.env.ledger().set_timestamp(close + 1);
        f.market_core.resolve(&market_id, &Outcome::Yes);

        let caller = Address::generate(&f.env);
        let report = f.treasury.settle_market(&caller, &market_id);

        let pnl = f.treasury.market_pnl(&market_id);
        assert_eq!(pnl.cost, seed);
        assert_eq!(pnl.proceeds, report.lp_claimed);
        assert!(pnl.realized);
    }

    #[test]
    fn drawdown_breach_pauses_buys_but_allows_reduce_only_sells() {
        let f = fixture_with_caps(200 * USDC, 500 * USDC, 600 * USDC);
        // Lower max_drawdown to 15 USDC
        run_op(&f, AdminOp::SetDrawdownConfig(15 * USDC, 7u32));

        // Buy on market 1 (to lose) and market 2 (to sell)
        let cost = 20 * USDC;
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &cost, &0);

        let close = MARKET_CLOSE + 1000;
        let market2 = f.treasury.agent_create_market(
            &f.agent,
            &BytesN::from_array(&f.env, &[33u8; 32]),
            &BytesN::from_array(&f.env, &[34u8; 32]),
            &String::from_str(&f.env, "ipfs://market2"),
            &Category::Crypto,
            &close,
            &(100 * USDC),
            &5000u32,
        );
        f.treasury
            .agent_buy(&f.agent, &market2, &Outcome::Yes, &(10 * USDC), &0);

        // Resolve market 1 to No (100% loss of 20 USDC)
        f.env.ledger().set_timestamp(MARKET_CLOSE + 1);
        f.market_core.resolve(&f.market_id, &Outcome::No);

        let caller = Address::generate(&f.env);
        f.treasury.settle_market(&caller, &f.market_id);

        // Loss is 20 USDC > 15 USDC max_drawdown!
        let status = f.treasury.drawdown_status();
        assert!(status.tripped);
        assert_eq!(status.window_pnl, -cost);

        // agent_buy is blocked
        assert_eq!(
            f.treasury
                .try_agent_buy(&f.agent, &market2, &Outcome::Yes, &USDC, &0),
            Err(Ok(Error::DrawdownTripped))
        );
        // agent_create_market is blocked
        assert_eq!(
            f.treasury.try_agent_create_market(
                &f.agent,
                &BytesN::from_array(&f.env, &[35u8; 32]),
                &BytesN::from_array(&f.env, &[36u8; 32]),
                &String::from_str(&f.env, "ipfs://blocked"),
                &Category::Crypto,
                &(f.env.ledger().timestamp() + 500),
                &(100 * USDC),
                &5000u32,
            ),
            Err(Ok(Error::DrawdownTripped))
        );

        // Reduce-only sells are allowed!
        let sold =
            f.treasury
                .agent_sell(&f.agent, &market2, &Outcome::Yes, &(2 * USDC), &i128::MAX);
        assert!(sold > 0);
    }

    #[test]
    fn resume_agents_requires_recovery_after_drawdown() {
        let f = fixture();
        run_op(&f, AdminOp::SetDrawdownConfig(15 * USDC, 7u32));
        let cost = 20 * USDC;
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &cost, &0);
        f.env.ledger().set_timestamp(MARKET_CLOSE + 1);
        f.market_core.resolve(&f.market_id, &Outcome::No);

        let caller = Address::generate(&f.env);
        f.treasury.settle_market(&caller, &f.market_id);

        // #501: the halt is its own reason. Unpausing does not clear it and
        // acknowledging is a no-op; only recovery plus `resume_agents` does.
        assert_eq!(f.treasury.mode(), Mode::AgentsHalted);
        f.treasury.set_paused(&false);
        f.treasury.acknowledge_drawdown();
        assert_eq!(f.treasury.mode(), Mode::AgentsHalted);
        assert_eq!(
            f.treasury.try_resume_agents(),
            Err(Ok(Error::NotRecovered))
        );
        // The losing day rolls out of the window.
        f.env
            .ledger()
            .set_timestamp(f.env.ledger().timestamp() + 8 * DAY_SECONDS);
        f.treasury.resume_agents();
        assert_eq!(f.treasury.mode(), Mode::Normal);
        assert!(!f.treasury.drawdown_status().tripped);
    }

    #[test]
    fn window_slides_and_old_losses_expire() {
        let f = fixture();
        let cost = 20 * USDC;
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &cost, &0);
        f.env.ledger().set_timestamp(MARKET_CLOSE + 1);
        f.market_core.resolve(&f.market_id, &Outcome::No);

        let caller = Address::generate(&f.env);
        f.treasury.settle_market(&caller, &f.market_id);
        assert_eq!(f.treasury.window_pnl(), -cost);

        // Advance ledger time by 8 days (window is 7 days)
        f.env
            .ledger()
            .set_timestamp(f.env.ledger().timestamp() + 8 * DAY_SECONDS);
        assert_eq!(f.treasury.window_pnl(), 0);
    }

    #[test]
    fn fees_and_donations_do_not_affect_pnl() {
        let f = fixture();
        let pnl_before = f.treasury.window_pnl();

        // Donate direct tokens
        let donor = Address::generate(&f.env);
        let token = StellarAssetClient::new(&f.env, &f.token);
        token.mint(&donor, &(100 * USDC));
        token.transfer(&donor, &f.treasury_id, &(100 * USDC));

        assert_eq!(f.treasury.window_pnl(), pnl_before);
    }

    #[test]
    fn third_party_realize_cannot_change_loss_magnitude() {
        let f = fixture();
        let cost = 20 * USDC;
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &cost, &0);
        f.env.ledger().set_timestamp(MARKET_CLOSE + 1);
        f.market_core.resolve(&f.market_id, &Outcome::No);

        // Finality alone does not burn positions; realize must wait for settlement.
        f.treasury.realize(&f.market_id);
        assert!(!f.treasury.market_pnl(&f.market_id).realized);
        let caller = Address::generate(&f.env);
        f.treasury.settle_market(&caller, &f.market_id);
        let before = f.treasury.window_pnl();
        f.treasury.realize(&f.market_id);
        assert_eq!(f.treasury.window_pnl(), before);
        let pnl = f.treasury.market_pnl(&f.market_id);
        assert_eq!(pnl.cost, cost);
        assert_eq!(pnl.proceeds, 0);
        assert!(pnl.realized);
    }

    #[test]
    fn admin_op_propose_wrong_caller_rejected() {
        let f = fixture();
        f.env.set_auths(&[]);
        let bad = Address::generate(&f.env);
        let op = AdminOp::SetDrawdownConfig(50 * USDC, 7u32);
        assert!(f
            .treasury
            .mock_auths(&[MockAuth {
                address: &bad,
                invoke: &MockAuthInvoke {
                    contract: &f.treasury_id,
                    sub_invokes: &[],
                    fn_name: "propose_op",
                    args: (op.clone(),).into_val(&f.env),
                },
            }])
            .try_propose_op(&op)
            .is_err());
        assert_eq!(f.treasury.pending_op(&op.kind()), None);
    }

    #[test]
    fn set_drawdown_config_preserves_ring_when_window_unchanged() {
        let f = fixture();
        f.env.as_contract(&f.treasury_id, || {
            Treasury::add_daily_pnl(&f.env, -(25 * USDC)).unwrap();
        });
        let before = f.treasury.window_pnl();
        assert_eq!(before, -(25 * USDC));

        run_op(&f, AdminOp::SetDrawdownConfig(80 * USDC, 7u32));
        assert_eq!(f.treasury.window_pnl(), before);

        // #500: a resize carries the newest days instead of wiping them.
        run_op(&f, AdminOp::SetDrawdownConfig(80 * USDC, 8u32));
        assert_eq!(f.treasury.window_pnl(), before);
    }

    #[test]
    fn realize_is_idempotent() {
        let f = fixture();
        let cost = 20 * USDC;
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &cost, &0);
        f.env.ledger().set_timestamp(MARKET_CLOSE + 1);
        f.market_core.resolve(&f.market_id, &Outcome::No);

        f.treasury.realize(&f.market_id);
        let first = f.treasury.market_pnl(&f.market_id);
        f.treasury.realize(&f.market_id);
        let second = f.treasury.market_pnl(&f.market_id);
        assert_eq!(first, second);
    }

    // =========================================================================
    // Issue #47: Market Creation Risk Controls
    // =========================================================================

    #[test]
    fn create_rejects_seed_above_max_seed_even_when_below_max_trade() {
        let policy = CreationPolicy {
            max_seed: 50 * USDC,
            max_markets_per_window: 10,
            creation_window_secs: 86_400,
            min_close_horizon: 60,
            max_close_horizon: 365 * DAY_SECONDS,
            allowed_categories: 0x3F,
        };
        // max_trade = 100 USDC, max_seed = 50 USDC
        let f = fixture_with_policy(100 * USDC, 200 * USDC, 200 * USDC, policy);
        let close = f.env.ledger().timestamp() + 500;
        let err = f.treasury.try_agent_create_market(
            &f.agent,
            &BytesN::from_array(&f.env, &[41u8; 32]),
            &BytesN::from_array(&f.env, &[42u8; 32]),
            &String::from_str(&f.env, "ipfs://seed-cap"),
            &Category::Crypto,
            &close,
            &(60 * USDC), // above max_seed (50), but below max_trade (100)
            &5000u32,
        );
        assert_eq!(err, Err(Ok(Error::SeedCapExceeded)));
    }

    #[test]
    fn create_rejects_close_time_inside_min_horizon() {
        let f = fixture();
        let now = f.env.ledger().timestamp();
        let close = now + 30; // min_close_horizon is 60
        let err = f.treasury.try_agent_create_market(
            &f.agent,
            &BytesN::from_array(&f.env, &[43u8; 32]),
            &BytesN::from_array(&f.env, &[44u8; 32]),
            &String::from_str(&f.env, "ipfs://too-soon"),
            &Category::Crypto,
            &close,
            &(10 * USDC),
            &5000u32,
        );
        assert_eq!(err, Err(Ok(Error::CloseTimeTooSoon)));
    }

    #[test]
    fn create_rejects_close_time_beyond_max_horizon() {
        let f = fixture();
        let now = f.env.ledger().timestamp();
        let close = now + 400 * DAY_SECONDS; // max_close_horizon is 365 days
        let err = f.treasury.try_agent_create_market(
            &f.agent,
            &BytesN::from_array(&f.env, &[45u8; 32]),
            &BytesN::from_array(&f.env, &[46u8; 32]),
            &String::from_str(&f.env, "ipfs://too-far"),
            &Category::Crypto,
            &close,
            &(10 * USDC),
            &5000u32,
        );
        assert_eq!(err, Err(Ok(Error::CloseTimeTooFar)));
    }

    #[test]
    fn create_rejects_close_time_in_past_with_treasury_error() {
        let f = fixture();
        let now = f.env.ledger().timestamp();
        let close = now - 10;
        let err = f.treasury.try_agent_create_market(
            &f.agent,
            &BytesN::from_array(&f.env, &[47u8; 32]),
            &BytesN::from_array(&f.env, &[48u8; 32]),
            &String::from_str(&f.env, "ipfs://in-past"),
            &Category::Crypto,
            &close,
            &(10 * USDC),
            &5000u32,
        );
        assert_eq!(err, Err(Ok(Error::CloseTimeTooSoon)));
    }

    #[test]
    fn create_rejects_disallowed_category() {
        let policy = CreationPolicy {
            max_seed: 50 * USDC,
            max_markets_per_window: 10,
            creation_window_secs: 86_400,
            min_close_horizon: 60,
            max_close_horizon: 365 * DAY_SECONDS,
            allowed_categories: 1, // Only Crypto
        };
        let f = fixture_with_policy(100 * USDC, 200 * USDC, 200 * USDC, policy);
        let close = f.env.ledger().timestamp() + 500;
        let err = f.treasury.try_agent_create_market(
            &f.agent,
            &BytesN::from_array(&f.env, &[49u8; 32]),
            &BytesN::from_array(&f.env, &[50u8; 32]),
            &String::from_str(&f.env, "ipfs://disallowed-cat"),
            &Category::Macro,
            &close,
            &(10 * USDC),
            &5000u32,
        );
        assert_eq!(err, Err(Ok(Error::CategoryNotAllowed)));
    }

    #[test]
    fn creation_rate_limit_blocks_n_plus_one_and_recovers_after_window() {
        let policy = CreationPolicy {
            max_seed: 100 * USDC,
            max_markets_per_window: 2,
            creation_window_secs: 2400,
            min_close_horizon: 60,
            max_close_horizon: 365 * DAY_SECONDS,
            allowed_categories: 0x3F,
        };
        let f = fixture_with_policy(100 * USDC, 500 * USDC, 500 * USDC, policy);
        let close = f.env.ledger().timestamp() + 500;

        // 1st creation
        assert!(f
            .treasury
            .try_agent_create_market(
                &f.agent,
                &BytesN::from_array(&f.env, &[51u8; 32]),
                &BytesN::from_array(&f.env, &[52u8; 32]),
                &String::from_str(&f.env, "ipfs://m1"),
                &Category::Crypto,
                &close,
                &(100 * USDC),
                &5000u32,
            )
            .is_ok());

        // 2nd creation
        assert!(f
            .treasury
            .try_agent_create_market(
                &f.agent,
                &BytesN::from_array(&f.env, &[53u8; 32]),
                &BytesN::from_array(&f.env, &[54u8; 32]),
                &String::from_str(&f.env, "ipfs://m2"),
                &Category::Crypto,
                &close,
                &(100 * USDC),
                &5000u32,
            )
            .is_ok());

        // 3rd creation (rate exceeded)
        let err = f.treasury.try_agent_create_market(
            &f.agent,
            &BytesN::from_array(&f.env, &[55u8; 32]),
            &BytesN::from_array(&f.env, &[56u8; 32]),
            &String::from_str(&f.env, "ipfs://m3"),
            &Category::Crypto,
            &close,
            &(100 * USDC),
            &5000u32,
        );
        assert_eq!(err, Err(Ok(Error::CreationRateExceeded)));

        // Advance past window (2400s)
        f.env
            .ledger()
            .set_timestamp(f.env.ledger().timestamp() + 2500);
        let new_close = f.env.ledger().timestamp() + 500;

        // 4th creation succeeds
        assert!(f
            .treasury
            .try_agent_create_market(
                &f.agent,
                &BytesN::from_array(&f.env, &[57u8; 32]),
                &BytesN::from_array(&f.env, &[58u8; 32]),
                &String::from_str(&f.env, "ipfs://m4"),
                &Category::Crypto,
                &new_close,
                &(100 * USDC),
                &5000u32,
            )
            .is_ok());
    }

    #[test]
    fn creation_window_never_undercounts() {
        let policy = CreationPolicy {
            max_seed: 10 * USDC,
            max_markets_per_window: 25,
            creation_window_secs: 2401,
            min_close_horizon: 60,
            max_close_horizon: 365 * DAY_SECONDS,
            allowed_categories: 0x3F,
        };
        let f = fixture_with_policy(10 * USDC, 1_000 * USDC, 1_000 * USDC, policy);
        let bucket_width = 2401u64 / (CREATION_BUCKETS as u64);
        let base_ts = 100u64;

        for i in 0..25u8 {
            let ts = base_ts + (i as u64) * bucket_width;
            f.env.ledger().set_timestamp(ts);
            let close = ts + 500;
            let mut q = [0u8; 32];
            q[0] = i + 1;
            let mut s = [0u8; 32];
            s[0] = i + 101;
            assert!(f
                .treasury
                .try_agent_create_market(
                    &f.agent,
                    &BytesN::from_array(&f.env, &q),
                    &BytesN::from_array(&f.env, &s),
                    &String::from_str(&f.env, "ipfs://u"),
                    &Category::Crypto,
                    &close,
                    &(10 * USDC),
                    &5000u32,
                )
                .is_ok());
        }

        assert_eq!(f.treasury.creation_usage(), 25);
        let close = f.env.ledger().timestamp() + 500;
        let err = f.treasury.try_agent_create_market(
            &f.agent,
            &BytesN::from_array(&f.env, &[250u8; 32]),
            &BytesN::from_array(&f.env, &[251u8; 32]),
            &String::from_str(&f.env, "ipfs://u26"),
            &Category::Crypto,
            &close,
            &(10 * USDC),
            &5000u32,
        );
        assert_eq!(err, Err(Ok(Error::CreationRateExceeded)));
    }

    #[test]
    fn creation_buckets_stay_bounded_over_many_windows() {
        let policy = CreationPolicy {
            max_seed: 100 * USDC,
            max_markets_per_window: 10,
            creation_window_secs: 86_400,
            min_close_horizon: 60,
            max_close_horizon: 365 * DAY_SECONDS,
            allowed_categories: 0x3F,
        };
        let f = fixture_with_policy(100 * USDC, 500 * USDC, 500 * USDC, policy);

        for day in 0..30 {
            f.env.ledger().set_timestamp(1_000 + (day as u64) * 86_400);
            let close = f.env.ledger().timestamp() + 1000;
            let mut byte_arr = [0u8; 32];
            byte_arr[0] = (day + 1) as u8;
            let _ = f.treasury.try_agent_create_market(
                &f.agent,
                &BytesN::from_array(&f.env, &byte_arr),
                &BytesN::from_array(&f.env, &byte_arr),
                &String::from_str(&f.env, "ipfs://bound"),
                &Category::Crypto,
                &close,
                &(10 * USDC),
                &5000u32,
            );
        }

        let buckets_len = f.env.as_contract(&f.treasury_id, || {
            f.env
                .storage()
                .instance()
                .get::<DataKey, Vec<CreationBucket>>(&DataKey::CreationBuckets)
                .map(|b| b.len())
                .unwrap_or(0)
        });
        assert!(buckets_len <= 24);
    }

    #[test]
    fn seed_still_counts_toward_daily_and_market_caps() {
        let f = fixture_with_caps(200 * USDC, 500 * USDC, 600 * USDC);
        let seed = 100 * USDC;
        let close = f.env.ledger().timestamp() + 500;
        let market_id = f.treasury.agent_create_market(
            &f.agent,
            &BytesN::from_array(&f.env, &[61u8; 32]),
            &BytesN::from_array(&f.env, &[62u8; 32]),
            &String::from_str(&f.env, "ipfs://cap-counts"),
            &Category::Crypto,
            &close,
            &seed,
            &5000u32,
        );
        assert_eq!(f.treasury.daily_usage().amount, seed);
        assert_eq!(get_exposure(&f, market_id).amount, seed);
    }

    #[test]
    fn set_creation_policy_accepts_tightening_rejects_loosening() {
        let f = fixture();
        let cur = f.treasury.get_creation_policy();

        // Tighten: lower max_seed
        let mut tighter = cur.clone();
        tighter.max_seed = cur.max_seed / 2;
        f.treasury.set_creation_policy(&tighter);
        assert_eq!(f.treasury.get_creation_policy(), tighter);

        // Loosen: higher max_seed
        let mut looser = tighter.clone();
        looser.max_seed = tighter.max_seed + 10 * USDC;
        let err = f.treasury.try_set_creation_policy(&looser);
        assert_eq!(err, Err(Ok(Error::PolicyLoosening)));
    }

    #[test]
    fn wrong_caller_cannot_set_creation_policy() {
        let f = fixture();
        let policy = f.treasury.get_creation_policy();
        f.env.set_auths(&[]);
        let bad = Address::generate(&f.env);
        assert!(f
            .treasury
            .mock_auths(&[MockAuth {
                address: &bad,
                invoke: &MockAuthInvoke {
                    contract: &f.treasury_id,
                    sub_invokes: &[],
                    fn_name: "set_creation_policy",
                    args: (policy,).into_val(&f.env),
                },
            }])
            .try_set_creation_policy(&f.treasury.get_creation_policy())
            .is_err());
    }

    #[test]
    fn category_bits_are_distinct() {
        let c1 = Treasury::category_bit(&Category::Crypto);
        let c2 = Treasury::category_bit(&Category::Macro);
        let c3 = Treasury::category_bit(&Category::Geopolitics);
        let c4 = Treasury::category_bit(&Category::Sports);
        let c5 = Treasury::category_bit(&Category::Culture);
        let c6 = Treasury::category_bit(&Category::Other);

        assert_eq!(c1, 1 << 0);
        assert_eq!(c2, 1 << 1);
        assert_eq!(c3, 1 << 2);
        assert_eq!(c4, 1 << 3);
        assert_eq!(c5, 1 << 4);
        assert_eq!(c6, 1 << 5);
        assert_eq!(c1 | c2 | c3 | c4 | c5 | c6, 0x3F);
    }

    #[test]
    fn failed_market_core_create_does_not_consume_rate_budget() {
        let f = fixture();
        let close = f.env.ledger().timestamp() + 500;
        let usage_before = f.treasury.creation_usage();

        // Seed below market_core MIN_SEED (100 USDC) fails inside market_core
        let _ = f.treasury.try_agent_create_market(
            &f.agent,
            &BytesN::from_array(&f.env, &[71u8; 32]),
            &BytesN::from_array(&f.env, &[72u8; 32]),
            &String::from_str(&f.env, "ipfs://fail-core"),
            &Category::Crypto,
            &close,
            &(10 * USDC),
            &5000u32,
        );

        assert_eq!(f.treasury.creation_usage(), usage_before);
    }

    // =========================================================================
    // Issue #48: Deploy Idle Capital into Blend Lending
    // =========================================================================

    #[contract]
    pub struct MockBlendPool;

    #[contractimpl]
    impl MockBlendPool {
        pub fn submit(
            env: Env,
            _from: Address,
            spender: Address,
            to: Address,
            requests: Vec<BlendRequest>,
        ) -> BlendPositions {
            spender.require_auth();
            for req in requests.iter() {
                if req.request_type == 0 {
                    token::TokenClient::new(&env, &req.address).transfer(
                        &spender,
                        env.current_contract_address(),
                        &req.amount,
                    );
                    let mut pos = Self::get_positions(env.clone(), spender.clone());
                    pos.supply_shares += req.amount;
                    env.storage().instance().set(&DataKey::YieldVenue, &pos);
                } else if req.request_type == 1 {
                    let fail: bool = env.storage().instance().get(&100u32).unwrap_or(false);
                    if fail {
                        panic!("mock blend withdraw failed");
                    }
                    let under: bool = env.storage().instance().get(&101u32).unwrap_or(false);
                    // #366: utilization cap — the mock returns at most the
                    // free liquidity a test configured with `set_available`,
                    // so a recall can be short without trapping.
                    let cap: i128 = env.storage().instance().get(&102u32).unwrap_or(i128::MAX / 4);
                    let wanted = if under && req.amount > 1 {
                        req.amount - 1
                    } else {
                        req.amount
                    };
                    let transfer_amt = wanted.min(cap);
                    if transfer_amt <= 0 {
                        continue;
                    }
                    token::TokenClient::new(&env, &req.address).transfer(
                        &env.current_contract_address(),
                        &to,
                        &transfer_amt,
                    );
                    let mut pos = Self::get_positions(env.clone(), spender.clone());
                    pos.supply_shares = if pos.supply_shares >= transfer_amt {
                        pos.supply_shares - transfer_amt
                    } else {
                        0
                    };
                    env.storage().instance().set(&DataKey::YieldVenue, &pos);
                }
            }
            Self::get_positions(env, spender)
        }

        pub fn get_positions(env: Env, _address: Address) -> BlendPositions {
            env.storage()
                .instance()
                .get(&DataKey::YieldVenue)
                .unwrap_or(BlendPositions {
                    supply_shares: 0,
                    liabilities: 0,
                })
        }

        /// #366: free underlying the mock pool can return right now; defaults
        /// to "no utilization cap" until a test lowers it.
        pub fn available(env: Env, _asset: Address) -> i128 {
            env.storage().instance().get(&102u32).unwrap_or(i128::MAX / 4)
        }

        pub fn set_fail_withdraw(env: Env, fail: bool) {
            env.storage().instance().set(&100u32, &fail);
        }

        pub fn set_under_deliver(env: Env, under: bool) {
            env.storage().instance().set(&101u32, &under);
        }

        pub fn set_available(env: Env, amount: i128) {
            env.storage().instance().set(&102u32, &amount.max(0));
        }
    }

    #[test]
    fn allocate_moves_tokens_to_pool_and_updates_principal() {
        let f = fixture();
        let pool = f.env.register(MockBlendPool, ());
        run_op(&f, AdminOp::SetYieldVenue(pool.clone(), 200 * USDC));

        run_op(&f, AdminOp::AllocateToYield(100 * USDC));
        let breakdown = f.treasury.capital_breakdown();
        assert_eq!(breakdown.yield_principal, 100 * USDC);
        assert_eq!(breakdown.yield_value, 100 * USDC);

        let pool_bal = soroban_sdk::token::TokenClient::new(&f.env, &f.token).balance(&pool);
        assert_eq!(pool_bal, 100 * USDC);
    }

    #[test]
    fn allocate_rejects_above_max_allocation() {
        let f = fixture();
        let pool = f.env.register(MockBlendPool, ());
        run_op(&f, AdminOp::SetYieldVenue(pool.clone(), 50 * USDC));

        let err = try_run_op(&f, AdminOp::AllocateToYield(60 * USDC));
        assert_eq!(err, Err(Error::YieldCapExceeded));
    }

    #[test]
    fn allocate_rejects_leaving_less_than_daily_cap_liquid() {
        let f = fixture();
        let pool = f.env.register(MockBlendPool, ());
        // total treasury balance is 1000 USDC, max_daily is 60 USDC
        // max allocation set to 1000 USDC, but allocating 960 USDC leaves only 40 USDC < 60 USDC max_daily
        run_op(&f, AdminOp::SetYieldVenue(pool.clone(), 1000 * USDC));

        let err = try_run_op(&f, AdminOp::AllocateToYield(950 * USDC));
        assert_eq!(err, Err(Error::DailyCapExceeded));
    }

    #[test]
    fn agent_buy_withdraws_shortfall_from_yield_atomically() {
        let f = fixture();
        let pool = f.env.register(MockBlendPool, ());
        run_op(&f, AdminOp::SetYieldVenue(pool.clone(), 950 * USDC));
        // Allocate 940 USDC to yield, leaving only 60 USDC liquid
        run_op(&f, AdminOp::AllocateToYield(940 * USDC));

        // Buy with 20 USDC
        let shares = f
            .treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(20 * USDC), &0);
        assert!(shares > 0);
    }

    #[test]
    fn agent_buy_reverts_entirely_when_pool_withdraw_fails() {
        let f = fixture();
        let pool = f.env.register(MockBlendPool, ());
        run_op(&f, AdminOp::SetYieldVenue(pool.clone(), 950 * USDC));
        run_op(&f, AdminOp::AllocateToYield(940 * USDC));

        // Withdraw 50 USDC from treasury so liquid is only 10 USDC (less than 20 USDC needed)
        drain_idle(&f, 50 * USDC);

        // Set mock pool to fail withdrawals
        MockBlendPoolClient::new(&f.env, &pool).set_fail_withdraw(&true);

        // Buy needing 20 USDC fails because withdrawal fails
        let err = f
            .treasury
            .try_agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(20 * USDC), &0);
        assert_eq!(err, Err(Ok(Error::YieldWithdrawFailed)));
    }

    #[test]
    fn cap_failure_after_jit_withdraw_reverts_withdraw_too() {
        let f = fixture();
        let pool = f.env.register(MockBlendPool, ());
        run_op(&f, AdminOp::SetYieldVenue(pool.clone(), 950 * USDC));
        run_op(&f, AdminOp::AllocateToYield(940 * USDC));

        // Max trade is 20 USDC. Try buying 25 USDC (> max_trade)
        let err = f
            .treasury
            .try_agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(25 * USDC), &0);
        assert_eq!(err, Err(Ok(Error::TradeCapExceeded)));
    }

    #[test]
    fn under_delivering_pool_is_handled_by_buffer() {
        let f = fixture();
        let pool = f.env.register(MockBlendPool, ());
        run_op(&f, AdminOp::SetYieldVenue(pool.clone(), 950 * USDC));
        run_op(&f, AdminOp::AllocateToYield(940 * USDC));
        drain_idle(&f, 50 * USDC); // 10 USDC liquid

        // Pool under-delivers by 1 stroop
        MockBlendPoolClient::new(&f.env, &pool).set_under_deliver(&true);

        // Buy 15 USDC: shortfall is 5 USDC, buffer requests 6, gets 5, total is 15 USDC. Succeeds!
        assert!(f
            .treasury
            .try_agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(15 * USDC), &0)
            .is_ok());
    }

    #[test]
    fn available_capital_includes_supplied_value() {
        let f = fixture();
        let pool = f.env.register(MockBlendPool, ());
        run_op(&f, AdminOp::SetYieldVenue(pool.clone(), 200 * USDC));
        run_op(&f, AdminOp::AllocateToYield(100 * USDC));

        assert_eq!(f.treasury.available_capital(), 1000 * USDC);
        assert_eq!(f.treasury.liquid_capital(), 900 * USDC);
    }

    #[test]
    fn wrong_caller_cannot_allocate_or_recall() {
        let f = fixture();
        let pool = f.env.register(MockBlendPool, ());
        run_op(&f, AdminOp::SetYieldVenue(pool.clone(), 200 * USDC));

        f.env.set_auths(&[]);
        let bad = Address::generate(&f.env);
        let op = AdminOp::AllocateToYield(100 * USDC);
        assert!(f
            .treasury
            .mock_auths(&[MockAuth {
                address: &bad,
                invoke: &MockAuthInvoke {
                    contract: &f.treasury_id,
                    sub_invokes: &[],
                    fn_name: "propose_op",
                    args: (op.clone(),).into_val(&f.env),
                },
            }])
            .try_propose_op(&op)
            .is_err());
    }

    #[test]
    fn pitfall_jit_withdraw_requires_nested_transfer_preauth() {
        let f = fixture();
        let pool = f.env.register(MockBlendPool, ());
        run_op(&f, AdminOp::SetYieldVenue(pool.clone(), 200 * USDC));
        run_op(&f, AdminOp::AllocateToYield(100 * USDC));
        f.treasury.recall_from_yield(&(50 * USDC));
        assert_eq!(f.treasury.capital_breakdown().yield_principal, 50 * USDC);
    }

    #[test]
    fn set_yield_venue_rejected_while_principal_outstanding() {
        let f = fixture();
        let pool1 = f.env.register(MockBlendPool, ());
        let pool2 = f.env.register(MockBlendPool, ());
        run_op(&f, AdminOp::SetYieldVenue(pool1.clone(), 200 * USDC));
        run_op(&f, AdminOp::AllocateToYield(100 * USDC));

        let err = try_run_op(&f, AdminOp::SetYieldVenue(pool2.clone(), 200 * USDC));
        assert_eq!(err, Err(Error::VenueHasPrincipal));
    }

    // ----- operating modes (#501) ----------------------------------------------

    fn treasury_events(f: &Fixture) -> u32 {
        use soroban_sdk::testutils::Events as _;
        f.env
            .events()
            .all()
            .filter_by_contract(&f.treasury_id)
            .events()
            .len() as u32
    }

    /// Trips the breaker the way production does: a 20 USDC realized loss
    /// against a 15 USDC `max_drawdown`. Returns a second market the agent
    /// still holds YES shares in.
    fn tripped_fixture() -> (Fixture, u64) {
        let f = fixture_with_caps(200 * USDC, 500 * USDC, 600 * USDC);
        run_op(&f, AdminOp::SetDrawdownConfig(15 * USDC, 7u32));
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(20 * USDC), &0);
        let market2 = f.treasury.agent_create_market(
            &f.agent,
            &BytesN::from_array(&f.env, &[33u8; 32]),
            &BytesN::from_array(&f.env, &[34u8; 32]),
            &String::from_str(&f.env, "ipfs://market2"),
            &Category::Crypto,
            &(MARKET_CLOSE + 1000),
            &(100 * USDC),
            &5000u32,
        );
        f.treasury
            .agent_buy(&f.agent, &market2, &Outcome::Yes, &(10 * USDC), &0);
        f.env.ledger().set_timestamp(MARKET_CLOSE + 1);
        f.market_core.resolve(&f.market_id, &Outcome::No);
        let caller = Address::generate(&f.env);
        f.treasury.settle_market(&caller, &f.market_id);
        (f, market2)
    }

    fn sym(f: &Fixture, s: &str) -> Symbol {
        Symbol::new(&f.env, s)
    }

    #[test]
    fn mode_drawdown_trip_halts_agents_and_never_opens_emergency_exit() {
        let (f, _) = tripped_fixture();
        assert!(has_event(
            &f,
            &ModeChanged {
                from: Mode::Normal,
                to: Mode::AgentsHalted,
                reason: sym(&f, "drawdown"),
                at: MARKET_CLOSE + 1,
            }
        ));
        assert_eq!(f.treasury.mode(), Mode::AgentsHalted);
        let st = f.treasury.mode_state();
        assert_eq!(st.drawdown_halt, Some(MARKET_CLOSE + 1));
        assert_eq!(st.admin_pause_at, None);
        assert!(f.treasury.drawdown_status().tripped);
        let shares = f.treasury.shares_of(&f.admin);
        assert!(shares > 0);
        assert_eq!(
            f.treasury.try_emergency_withdraw(&f.admin, &shares),
            Err(Ok(Error::DrawdownTripped))
        );
        // The legacy `Paused` mirror stays false: old readers see no pause.
        let paused: bool = f.env.as_contract(&f.treasury_id, || {
            f.env.storage().instance().get(&DataKey::Paused).unwrap()
        });
        assert!(!paused);
    }

    #[test]
    fn mode_agents_halted_denies_openings_and_keeps_exits_open() {
        let (f, market2) = tripped_fixture();
        assert_eq!(
            f.treasury
                .try_agent_buy(&f.agent, &market2, &Outcome::Yes, &USDC, &0),
            Err(Ok(Error::DrawdownTripped))
        );
        assert_eq!(
            f.treasury.try_deposit(&f.admin, &MIN_DEPOSIT),
            Err(Ok(Error::DrawdownTripped))
        );
        // Reducing, exiting and settling keep working.
        let sold = f
            .treasury
            .agent_sell(&f.agent, &market2, &Outcome::Yes, &(2 * USDC), &i128::MAX);
        assert!(sold > 0);
        assert_ne!(
            f.treasury.try_close_trade(&f.agent, &market2),
            Err(Ok(Error::DrawdownTripped))
        );
        clear_holding(&f, &f.admin);
        let (_, ticket) = f.treasury.request_withdraw(&f.admin, &(USDC / 100));
        if ticket != 0 {
            assert_ne!(
                f.treasury.try_claim_withdraw(&ticket),
                Err(Ok(Error::DrawdownTripped))
            );
        }
        for op in [
            Op::RequestWithdraw,
            Op::ClaimWithdraw,
            Op::AgentReduce,
            Op::AgentSettle,
            Op::PermissionlessSettle,
            Op::YieldRecall,
        ] {
            assert!(f.treasury.allowed(&op), "{op:?}");
        }
        for op in [Op::Deposit, Op::AgentOpen, Op::YieldAllocate, Op::EmergencyWithdraw, Op::Migrate] {
            assert!(!f.treasury.allowed(&op), "{op:?}");
        }
    }

    #[test]
    fn mode_pause_blocks_agents_but_not_withdraw_requests() {
        let f = fixture();
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(10 * USDC), &0);
        f.treasury.pause(&sym(&f, "ops"));
        assert_eq!(f.treasury.mode(), Mode::Paused);
        assert_eq!(
            f.treasury.mode_state().admin_pause_reason,
            Some(sym(&f, "ops"))
        );
        assert_eq!(
            f.treasury
                .try_agent_sell(&f.agent, &f.market_id, &Outcome::Yes, &USDC, &i128::MAX),
            Err(Ok(Error::Paused))
        );
        let shares = f.treasury.shares_of(&f.admin);
        assert_eq!(
            f.treasury.try_emergency_withdraw(&f.admin, &shares),
            Err(Ok(Error::Paused))
        );
        clear_holding(&f, &f.admin);
        assert!(f.treasury.try_request_withdraw(&f.admin, &(USDC / 100)).is_ok());
    }

    #[test]
    fn mode_emergency_only_from_a_pause() {
        let f = fixture();
        assert_eq!(
            f.treasury.try_declare_emergency(&sym(&f, "core")),
            Err(Ok(Error::NotPaused))
        );
        let shares = f.treasury.shares_of(&f.admin);
        assert_eq!(
            f.treasury.try_emergency_withdraw(&f.admin, &shares),
            Err(Ok(Error::NotPaused))
        );
        f.treasury.pause(&sym(&f, "ops"));
        f.treasury.declare_emergency(&sym(&f, "core"));
        assert_eq!(f.treasury.mode(), Mode::Emergency);
        clear_holding(&f, &f.admin);
        assert_eq!(
            f.treasury.try_request_withdraw(&f.admin, &(USDC / 100)),
            Err(Ok(Error::EmergencyMode))
        );
        let before = balance(&f, &f.admin);
        let paid = f.treasury.emergency_withdraw(&f.admin, &(shares / 2));
        assert!(paid > 0);
        assert_eq!(balance(&f, &f.admin), before + paid);
    }

    #[test]
    fn mode_unpause_waits_for_end_of_emergency() {
        let f = fixture();
        f.treasury.pause(&sym(&f, "ops"));
        f.treasury.declare_emergency(&sym(&f, "core"));
        assert_eq!(f.treasury.try_unpause(), Err(Ok(Error::EmergencyMode)));
        assert_eq!(f.treasury.try_set_paused(&false), Err(Ok(Error::EmergencyMode)));
        f.treasury.end_emergency();
        assert_eq!(f.treasury.mode(), Mode::Paused);
        f.treasury.unpause();
        assert_eq!(f.treasury.mode(), Mode::Normal);
    }

    #[test]
    fn mode_reasons_are_independent() {
        let (f, _) = tripped_fixture();
        // A pause on top of a halt, then an unpause: still halted.
        f.treasury.set_paused(&true);
        assert_eq!(f.treasury.mode(), Mode::Paused);
        f.treasury.set_paused(&false);
        assert_eq!(f.treasury.mode(), Mode::AgentsHalted);
        // An emergency ended under a halt: back to the pause, then halted.
        f.treasury.pause(&sym(&f, "ops"));
        f.treasury.declare_emergency(&sym(&f, "core"));
        f.treasury.end_emergency();
        f.treasury.unpause();
        assert_eq!(f.treasury.mode(), Mode::AgentsHalted);
        // Resuming agents while paused leaves the pause.
        assert_eq!(f.treasury.try_resume_agents(), Err(Ok(Error::NotRecovered)));
        f.env
            .ledger()
            .set_timestamp(f.env.ledger().timestamp() + 8 * DAY_SECONDS);
        f.treasury.pause(&sym(&f, "ops"));
        f.treasury.resume_agents();
        assert_eq!(f.treasury.mode(), Mode::Paused);
        assert_eq!(f.treasury.mode_state().drawdown_halt, None);
        f.treasury.unpause();
        assert_eq!(f.treasury.mode(), Mode::Normal);
    }

    #[test]
    fn mode_resume_after_profitable_realization() {
        let (f, _) = tripped_fixture();
        // Book a gain that brings the window back within max_drawdown.
        f.env.as_contract(&f.treasury_id, || {
            Treasury::add_daily_pnl(&f.env, 10 * USDC).unwrap();
        });
        f.treasury.resume_agents();
        assert_eq!(f.treasury.mode(), Mode::Normal);
        assert!(!f.treasury.drawdown_status().tripped);
    }

    fn set_legacy_flags(f: &Fixture, paused: bool, admin: bool, tripped: bool) {
        f.env.as_contract(&f.treasury_id, || {
            let s = f.env.storage().instance();
            s.remove(&DataKey::ModeState);
            s.set(&DataKey::Paused, &paused);
            s.set(&DataKey::AdminPaused, &admin);
            s.set(&DataKey::DrawdownTripped, &tripped);
        });
    }

    #[test]
    fn mode_legacy_flags_migrate_on_read() {
        let f = fixture();
        // A breaker trip on a pre-#501 instance is AgentsHalted, not Paused.
        set_legacy_flags(&f, true, false, true);
        assert_eq!(f.treasury.mode(), Mode::AgentsHalted);
        let shares = f.treasury.shares_of(&f.admin);
        assert_eq!(
            f.treasury.try_emergency_withdraw(&f.admin, &shares),
            Err(Ok(Error::DrawdownTripped))
        );
        // The first write persists the derived halt next to the new pause.
        f.treasury.pause(&sym(&f, "x"));
        let st = f.treasury.mode_state();
        assert!(st.drawdown_halt.is_some());
        assert!(st.admin_pause_at.is_some());
        f.treasury.unpause();
        assert_eq!(f.treasury.mode(), Mode::AgentsHalted);

        set_legacy_flags(&f, true, true, false);
        assert_eq!(f.treasury.mode(), Mode::Paused);
        assert_eq!(
            f.treasury.mode_state().admin_pause_reason,
            Some(sym(&f, "legacy"))
        );
        set_legacy_flags(&f, true, true, true);
        assert_eq!(f.treasury.mode(), Mode::Paused);
        assert!(f.treasury.mode_state().drawdown_halt.is_some());
        set_legacy_flags(&f, false, false, false);
        assert_eq!(f.treasury.mode(), Mode::Normal);
    }

    #[test]
    fn mode_changed_only_on_effective_change() {
        let f = fixture();
        f.treasury.pause(&sym(&f, "ops"));
        assert!(has_event(
            &f,
            &ModeChanged {
                from: Mode::Normal,
                to: Mode::Paused,
                reason: sym(&f, "ops"),
                at: f.env.ledger().timestamp(),
            }
        ));
        f.treasury.pause(&sym(&f, "again"));
        assert_eq!(treasury_events(&f), 0);
        f.treasury.end_emergency();
        assert_eq!(treasury_events(&f), 0);
        f.treasury.unpause();
        assert_eq!(treasury_events(&f), 1);
        f.treasury.unpause();
        assert_eq!(treasury_events(&f), 0);
    }

    #[test]
    fn mode_admin_entrypoints_require_admin() {
        let f = fixture();
        let bad = Address::generate(&f.env);
        let reason = sym(&f, "x");
        for (name, args) in [
            ("pause", (reason.clone(),).into_val(&f.env)),
            ("declare_emergency", (reason.clone(),).into_val(&f.env)),
            ("resume_agents", soroban_sdk::Vec::<soroban_sdk::Val>::new(&f.env)),
            ("unpause", soroban_sdk::Vec::<soroban_sdk::Val>::new(&f.env)),
            ("end_emergency", soroban_sdk::Vec::<soroban_sdk::Val>::new(&f.env)),
        ] {
            f.env.set_auths(&[]);
            f.env.mock_auths(&[MockAuth {
                address: &bad,
                invoke: &MockAuthInvoke {
                    contract: &f.treasury_id,
                    fn_name: name,
                    args: args.clone(),
                    sub_invokes: &[],
                },
            }]);
            let r = f.env.try_invoke_contract::<soroban_sdk::Val, soroban_sdk::Error>(
                &f.treasury_id,
                &Symbol::new(&f.env, name),
                args,
            );
            assert!(r.is_err(), "{name} accepted a non-admin");
        }
        assert_eq!(f.treasury.mode(), Mode::Normal);
    }

    // ----- delayed admin ops (#500) ------------------------------------------

    fn propose(f: &Fixture, op: &AdminOp) -> (u64, PendingAdminOp) {
        let nonce = f.treasury.propose_op(op);
        (nonce, f.treasury.pending_op(&op.kind()).unwrap())
    }

    fn pnl_days(f: &Fixture) -> PnlDays {
        f.env.as_contract(&f.treasury_id, || {
            f.env.storage().instance().get(&DataKey::PnlDays).unwrap()
        })
    }

    fn data_cap(f: &Fixture) -> Option<i128> {
        f.env.as_contract(&f.treasury_id, || {
            f.env.storage().persistent().get(&DataKey::DataGlobalCap)
        })
    }

    #[test]
    fn admin_op_executes_only_after_delay() {
        let f = fixture();
        let pool = f.env.register(MockBlendPool, ());
        let op = AdminOp::SetYieldVenue(pool.clone(), 200 * USDC);
        let executable_at = f.env.ledger().timestamp() + f.treasury.config_delay();
        let nonce = f.treasury.propose_op(&op);
        assert!(has_event(
            &f,
            &AdminOpProposed {
                kind: 0,
                nonce: 1,
                op: op.clone(),
                executable_at,
            }
        ));
        let p = f.treasury.pending_op(&0).unwrap();
        assert_eq!(nonce, 1);
        assert_eq!(p.op, op);
        assert_eq!(p.executable_at, p.proposed_at + f.treasury.config_delay());
        assert_eq!(p.expires_at, p.executable_at + OP_EXPIRY_SECS);
        assert_eq!(f.treasury.try_execute_op(&0), Err(Ok(Error::OpNotReady)));
        f.env.ledger().set_timestamp(p.executable_at - 1);
        assert_eq!(f.treasury.try_execute_op(&0), Err(Ok(Error::OpNotReady)));
        assert!(f.treasury.capital_breakdown().yield_principal == 0);
    }

    #[test]
    fn admin_op_execute_is_permissionless() {
        let f = fixture();
        let pool = f.env.register(MockBlendPool, ());
        let op = AdminOp::SetYieldVenue(pool.clone(), 200 * USDC);
        let (_, p) = propose(&f, &op);
        f.env.ledger().set_timestamp(p.executable_at);
        f.env.set_auths(&[]);
        f.treasury.execute_op(&0);
        assert!(f.env.auths().is_empty());
        assert!(has_event(&f, &AdminOpExecuted { kind: 0, op }));
        assert_eq!(f.treasury.pending_op(&0), None);
        // The venue is live: an allocation through the queue reaches it.
        f.env.mock_all_auths();
        run_op(&f, AdminOp::AllocateToYield(100 * USDC));
        assert_eq!(f.treasury.capital_breakdown().yield_principal, 100 * USDC);
    }

    #[test]
    fn admin_op_expired_is_cleared_not_applied() {
        let f = fixture();
        let pool = f.env.register(MockBlendPool, ());
        let op = AdminOp::SetYieldVenue(pool.clone(), 200 * USDC);
        let (_, p) = propose(&f, &op);
        f.env.ledger().set_timestamp(p.expires_at + 1);
        f.treasury.execute_op(&0);
        assert!(has_event(&f, &AdminOpExpired { kind: 0, op }));
        assert_eq!(f.treasury.pending_op(&0), None);
        // Not applied: an allocation has no venue to go to.
        assert_eq!(
            f.treasury.try_propose_op(&AdminOp::AllocateToYield(USDC)),
            Err(Ok(Error::YieldDisabled))
        );
        // Executable on the last second of the window.
        let (_, p) = propose(&f, &AdminOp::SetYieldVenue(pool.clone(), 200 * USDC));
        f.env.ledger().set_timestamp(p.expires_at);
        f.treasury.execute_op(&0);
        assert!(f.treasury.try_propose_op(&AdminOp::AllocateToYield(USDC)).is_ok());
    }

    #[test]
    fn admin_op_set_venue_rechecks_principal_at_execution() {
        let f = fixture();
        let a = f.env.register(MockBlendPool, ());
        let b = f.env.register(MockBlendPool, ());
        run_op(&f, AdminOp::SetYieldVenue(a.clone(), 200 * USDC));
        // Proposed while nothing is allocated…
        let (_, p) = propose(&f, &AdminOp::SetYieldVenue(b.clone(), 200 * USDC));
        // …but principal reaches venue A before it matures.
        run_op(&f, AdminOp::AllocateToYield(100 * USDC));
        f.env.ledger().set_timestamp(p.executable_at.max(f.env.ledger().timestamp()));
        assert_eq!(
            f.treasury.try_execute_op(&0),
            Err(Ok(Error::VenueHasPrincipal))
        );
        // The failed execution reverted: the op is still pending.
        assert!(f.treasury.pending_op(&0).is_some());
    }

    #[test]
    fn admin_op_allocation_is_bound_to_the_proposed_venue() {
        let f = fixture();
        let a = f.env.register(MockBlendPool, ());
        let b = f.env.register(MockBlendPool, ());
        run_op(&f, AdminOp::SetYieldVenue(a.clone(), 200 * USDC));
        let (_, p) = propose(&f, &AdminOp::AllocateToYield(100 * USDC));
        // The venue is swapped to B before the allocation matures.
        run_op(&f, AdminOp::SetYieldVenue(b.clone(), 200 * USDC));
        f.env.ledger().set_timestamp(p.executable_at.max(f.env.ledger().timestamp()));
        assert_eq!(f.treasury.try_execute_op(&1), Err(Ok(Error::VenueChanged)));
        assert_eq!(f.treasury.capital_breakdown().yield_principal, 0);
        // Proposing without any venue is refused up front.
        f.treasury.cancel_op(&1);
        assert_eq!(f.treasury.pending_op(&1), None);
    }

    #[test]
    fn admin_op_allocation_never_moves_queue_reserved_collateral() {
        let f = fixture();
        let pool = f.env.register(MockBlendPool, ());
        run_op(&f, AdminOp::SetYieldVenue(pool.clone(), 2_000 * USDC));
        run_op(&f, AdminOp::AllocateToYield(940 * USDC));
        let reserved = queue_ticket_worth(&f, 200 * USDC);
        assert!(reserved > 0);
        let idle = token::TokenClient::new(&f.env, &f.token).balance(&f.treasury_id);
        let principal = f.treasury.capital_breakdown().yield_principal;
        // Leave one unit less than the reservation idle.
        let amount = (idle - reserved + 1).max(1);
        assert_eq!(
            try_run_op(&f, AdminOp::AllocateToYield(amount)),
            Err(Error::CapitalReserved)
        );
        assert_eq!(f.treasury.capital_breakdown().yield_principal, principal);
    }

    #[test]
    fn admin_op_reset_pnl_window_refused_while_tripped() {
        let f = fixture();
        f.env.as_contract(&f.treasury_id, || {
            Treasury::add_daily_pnl(&f.env, -(25 * USDC)).unwrap();
            let mut m = Treasury::load_mode(&f.env);
            m.drawdown_halt = Some(f.env.ledger().timestamp());
            Treasury::save_mode(&f.env, m, Symbol::new(&f.env, "drawdown"));
        });
        let before = pnl_days(&f);
        assert_eq!(
            try_run_op(&f, AdminOp::ResetPnlWindow),
            Err(Error::DrawdownTripped)
        );
        assert_eq!(pnl_days(&f), before);
        assert_eq!(f.treasury.window_pnl(), -(25 * USDC));
    }

    #[test]
    fn admin_op_reset_pnl_window_applies_when_not_tripped() {
        let f = fixture();
        f.env.as_contract(&f.treasury_id, || {
            Treasury::add_daily_pnl(&f.env, -(25 * USDC)).unwrap();
        });
        run_op(&f, AdminOp::ResetPnlWindow);
        assert_eq!(f.treasury.window_pnl(), 0);
    }

    #[test]
    fn admin_op_drawdown_shrink_keeps_newest_days() {
        let f = fixture();
        let start = f.env.ledger().timestamp();
        // Seven consecutive days of losses: day k loses k USDC.
        for k in 1..=7i128 {
            f.env
                .ledger()
                .set_timestamp(start + (k as u64 - 1) * DAY_SECONDS);
            f.env.as_contract(&f.treasury_id, || {
                Treasury::add_daily_pnl(&f.env, -(k * USDC)).unwrap();
            });
        }
        assert_eq!(f.treasury.window_pnl(), -(28 * USDC));
        let (_, p) = propose(&f, &AdminOp::SetDrawdownConfig(500 * USDC, 3));
        // Execute within the same day as the newest bucket.
        assert!(p.executable_at / DAY_SECONDS == f.env.ledger().timestamp() / DAY_SECONDS
            || f.treasury.config_delay() >= DAY_SECONDS);
        let exec_at = p.executable_at;
        let day_shift = exec_at / DAY_SECONDS - f.env.ledger().timestamp() / DAY_SECONDS;
        f.env.ledger().set_timestamp(exec_at);
        f.treasury.execute_op(&2);
        // The newest three days survive; days that have rolled out of the
        // window since then are gone.
        let expected: i128 = (5..=7i128)
            .filter(|k| (7 - k) as u64 + day_shift < 3)
            .map(|k| -(k * USDC))
            .sum();
        assert_eq!(f.treasury.window_pnl(), expected);
        let days = pnl_days(&f);
        assert_eq!(days.amounts.len(), 3);
        assert_eq!(f.treasury.drawdown_status().max_drawdown, 500 * USDC);
    }

    #[test]
    fn resize_pnl_days_walks_back_from_head() {
        let env = Env::default();
        let mut amounts = Vec::new(&env);
        // Ring of 7 with head at index 2: newest = 30, then 20, 10, 70, 60…
        for v in [10i128, 20, 30, 40, 50, 60, 70] {
            amounts.push_back(v);
        }
        let days = PnlDays {
            head_day: 100,
            amounts,
            head_idx: 2,
        };
        let out = Treasury::resize_pnl_days(&env, &days, 7, 3);
        assert_eq!(out.head_idx, 0);
        assert_eq!(out.head_day, 100);
        assert_eq!(out.amounts.get(0), Some(30));
        assert_eq!(out.amounts.get(2), Some(20));
        assert_eq!(out.amounts.get(1), Some(10));
        let grown = Treasury::resize_pnl_days(&env, &days, 7, 9);
        let sum: i128 = grown.amounts.iter().sum();
        assert_eq!(sum, 280);
        assert_eq!(grown.amounts.get(0), Some(30));
        assert_eq!(grown.amounts.get(8), Some(20));
    }

    #[test]
    fn admin_op_drawdown_config_keeps_an_active_trip() {
        let f = fixture();
        f.env.as_contract(&f.treasury_id, || {
            Treasury::add_daily_pnl(&f.env, -(25 * USDC)).unwrap();
            let mut m = Treasury::load_mode(&f.env);
            m.drawdown_halt = Some(f.env.ledger().timestamp());
            Treasury::save_mode(&f.env, m, Symbol::new(&f.env, "drawdown"));
        });
        run_op(&f, AdminOp::SetDrawdownConfig(500 * USDC, 7));
        let status = f.treasury.drawdown_status();
        assert!(status.tripped);
        assert_eq!(status.window_pnl, -(25 * USDC));
    }

    #[test]
    fn admin_op_data_cap_lowers_instantly_raises_after_delay() {
        let f = fixture();
        f.treasury.set_data_global_cap(&(10 * USDC));
        assert_eq!(data_cap(&f), Some(10 * USDC));
        f.treasury.set_data_global_cap(&(5 * USDC));
        assert_eq!(data_cap(&f), Some(5 * USDC));
        for loosen in [5 * USDC, 6 * USDC, 0] {
            assert_eq!(
                f.treasury.try_set_data_global_cap(&loosen),
                Err(Ok(Error::PolicyLoosening))
            );
        }
        assert_eq!(
            f.treasury.try_set_data_global_cap(&-1),
            Err(Ok(Error::InvalidConfig))
        );
        let (_, p) = propose(&f, &AdminOp::RaiseDataGlobalCap(20 * USDC));
        assert_eq!(data_cap(&f), Some(5 * USDC));
        f.env.ledger().set_timestamp(p.executable_at);
        f.treasury.execute_op(&4);
        assert_eq!(data_cap(&f), Some(20 * USDC));
        // Removing the ceiling is a raise too.
        run_op(&f, AdminOp::RaiseDataGlobalCap(0));
        assert_eq!(data_cap(&f), None);
    }

    #[test]
    fn admin_op_one_pending_per_kind_and_cancel() {
        let f = fixture();
        let op = AdminOp::SetDrawdownConfig(500 * USDC, 7);
        let (n1, _) = propose(&f, &op);
        assert_eq!(
            f.treasury.try_propose_op(&AdminOp::SetDrawdownConfig(400 * USDC, 7)),
            Err(Ok(Error::ProposalPending))
        );
        // Kinds are independent slots, and nonces keep counting.
        let n2 = f.treasury.propose_op(&AdminOp::ResetPnlWindow);
        assert_eq!(n2, n1 + 1);
        f.treasury.cancel_op(&2);
        assert!(has_event(&f, &AdminOpCancelled { kind: 2, op }));
        assert_eq!(f.treasury.pending_op(&2), None);
        assert!(f.treasury.pending_op(&3).is_some());
        assert_eq!(f.treasury.try_cancel_op(&2), Err(Ok(Error::NoPendingOp)));
        assert_eq!(f.treasury.try_execute_op(&2), Err(Ok(Error::NoPendingOp)));
        let n3 = f.treasury.propose_op(&AdminOp::SetDrawdownConfig(400 * USDC, 7));
        assert_eq!(n3, n2 + 1);
    }

    #[test]
    fn admin_op_static_validation_at_proposal() {
        let f = fixture();
        let pool = f.env.register(MockBlendPool, ());
        for (op, err) in [
            (AdminOp::SetYieldVenue(pool.clone(), 0), Error::InvalidAmount),
            (AdminOp::AllocateToYield(0), Error::InvalidAmount),
            (AdminOp::SetDrawdownConfig(0, 7), Error::InvalidDrawdownConfig),
            (AdminOp::SetDrawdownConfig(USDC, 31), Error::InvalidDrawdownConfig),
            (AdminOp::RaiseDataGlobalCap(-1), Error::InvalidConfig),
        ] {
            assert_eq!(f.treasury.try_propose_op(&op), Err(Ok(err)));
        }
    }

    #[test]
    fn admin_op_risk_reducing_powers_stay_instant() {
        let f = fixture();
        let pool = f.env.register(MockBlendPool, ());
        run_op(&f, AdminOp::SetYieldVenue(pool.clone(), 200 * USDC));
        run_op(&f, AdminOp::AllocateToYield(100 * USDC));
        let t = f.env.ledger().timestamp();
        f.treasury.recall_from_yield(&(40 * USDC));
        f.treasury.disable_yield();
        f.treasury.set_paused(&true);
        assert_eq!(f.env.ledger().timestamp(), t);
        assert!(f.treasury.capital_breakdown().yield_principal <= 60 * USDC);
    }

    #[test]
    fn admin_op_allocation_refused_while_paused() {
        let f = fixture();
        let pool = f.env.register(MockBlendPool, ());
        run_op(&f, AdminOp::SetYieldVenue(pool.clone(), 200 * USDC));
        let (_, p) = propose(&f, &AdminOp::AllocateToYield(100 * USDC));
        f.treasury.set_paused(&true);
        f.env.ledger().set_timestamp(p.executable_at);
        assert!(f.treasury.try_execute_op(&1).is_err());
        assert_eq!(f.treasury.capital_breakdown().yield_principal, 0);
    }

    // ── #366: Blend liquidity shortfalls never block settlement ────────────

    /// Queue one withdrawal ticket worth about `assets` of collateral by
    /// asking `owner` (the admin, whose shares cover the whole vault) to
    /// redeem while most idle capital sits in Blend.
    fn queue_ticket_worth(f: &Fixture, assets: i128) -> i128 {
        let nav = f.treasury.nav().max(1);
        let supply = f.treasury.total_shares().max(1);
        let shares = (assets * supply) / nav.max(assets);
        clear_holding(&f, &f.admin);
        let (paid, _ticket) = f.treasury.request_withdraw(&f.admin, &shares.max(1));
        assets - paid
    }

    #[test]
    fn buy_succeeds_with_partial_pool_liquidity_when_enough_for_trade() {
        let f = fixture();
        let pool = f.env.register(MockBlendPool, ());
        run_op(&f, AdminOp::SetYieldVenue(pool.clone(), 950 * USDC));
        run_op(&f, AdminOp::AllocateToYield(940 * USDC));
        drain_idle(&f, 50 * USDC); // 10 USDC idle

        // The pool can only return exactly the shortfall (+ rounding).
        MockBlendPoolClient::new(&f.env, &pool).set_available(&(6 * USDC));

        assert!(f
            .treasury
            .try_agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(15 * USDC), &0)
            .is_ok());
        assert_eq!(f.treasury.capital_breakdown().yield_principal, 934 * USDC);
    }

    #[test]
    fn buy_with_queued_ticket_recalls_amount_plus_reserved() {
        let f = fixture();
        let pool = f.env.register(MockBlendPool, ());
        run_op(&f, AdminOp::SetYieldVenue(pool.clone(), 950 * USDC));
        run_op(&f, AdminOp::AllocateToYield(940 * USDC)); // 60 USDC idle
        let reserved = queue_ticket_worth(&f, 100 * USDC);
        assert!(reserved > 0);
        assert_eq!(f.treasury.queue_reserved(), reserved);
        drain_idle(&f, 50 * USDC); // 10 USDC idle

        // Enough free pool liquidity to cover trade + reservation.
        MockBlendPoolClient::new(&f.env, &pool).set_available(&(60 * USDC));
        assert!(f
            .treasury
            .try_agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(15 * USDC), &0)
            .is_ok());
        // The queue's reservation survived the buy untouched.
        assert_eq!(f.treasury.queue_reserved(), reserved);
    }

    #[test]
    fn create_market_and_buy_use_same_spendable_check() {
        let f = fixture();
        let pool = f.env.register(MockBlendPool, ());
        run_op(&f, AdminOp::SetYieldVenue(pool.clone(), 950 * USDC));
        run_op(&f, AdminOp::AllocateToYield(940 * USDC));
        let reserved = queue_ticket_worth(&f, 100 * USDC);
        assert!(reserved > 0);
        drain_idle(&f, 55 * USDC); // 5 USDC idle

        MockBlendPoolClient::new(&f.env, &pool).set_available(&(60 * USDC));
        let close = f.env.ledger().timestamp() + 5_000;
        // Seed 10 USDC plus the queue's reservation is recallable in one gate.
        assert!(f
            .treasury
            .try_agent_create_market(
                &f.agent,
                &BytesN::from_array(&f.env, &[91u8; 32]),
                &BytesN::from_array(&f.env, &[92u8; 32]),
                &String::from_str(&f.env, "ipfs://spendable"),
                &Category::Crypto,
                &close,
                &(10 * USDC),
                &5_000u32,
            )
            .is_ok());
        assert_eq!(f.treasury.queue_reserved(), reserved);
    }

    #[test]
    fn rebalance_serves_queue_fifo_with_partial_liquidity() {
        let f = fixture();
        let pool = f.env.register(MockBlendPool, ());
        run_op(&f, AdminOp::SetYieldVenue(pool.clone(), 950 * USDC));
        run_op(&f, AdminOp::AllocateToYield(940 * USDC));
        let reserved = queue_ticket_worth(&f, 200 * USDC);
        assert!(reserved > 0);

        // Thin pool: the recall only partially tops idle up, yet the head
        // ticket is still paid from what arrived — never skipped past.
        MockBlendPoolClient::new(&f.env, &pool).set_available(&(60 * USDC));
        let report = f.treasury.rebalance_yield(&8u32);
        assert!(report.recalled > 0);
        assert!(report.paid > 0);
        assert!(report.supplied == 0);
        assert!(f.treasury.queue_reserved() < reserved);
    }

    #[test]
    fn rebalance_supplies_excess_above_high_watermark_only() {
        let f = fixture();
        let pool = f.env.register(MockBlendPool, ());
        run_op(&f, AdminOp::SetYieldVenue(pool.clone(), 2_000 * USDC));

        let before = f.treasury.capital_breakdown().yield_principal;
        let report = f.treasury.rebalance_yield(&8u32);
        // Idle (1000 USDC) is above the 25% high watermark: the keeper
        // supplies the excess above the 15% target, never below it.
        assert!(report.recalled == 0);
        assert!(report.paid == 0);
        assert!(report.supplied > 0);
        assert_eq!(
            f.treasury.capital_breakdown().yield_principal,
            before + report.supplied
        );
        assert!(f.treasury.liquid_capital() >= 150 * USDC);
    }

    #[test]
    fn repeated_short_recalls_mark_venue_impaired_and_block_allocate() {
        let f = fixture();
        let pool = f.env.register(MockBlendPool, ());
        run_op(&f, AdminOp::SetYieldVenue(pool.clone(), 950 * USDC));
        run_op(&f, AdminOp::AllocateToYield(940 * USDC));
        drain_idle(&f, 50 * USDC); // 10 USDC idle

        // Three buys whose recalls all come back short (1 USDC available).
        MockBlendPoolClient::new(&f.env, &pool).set_available(&(1 * USDC));
        for _ in 0..3 {
            let _ = f
                .treasury
                .try_agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(15 * USDC), &0);
        }
        assert!(f.treasury.venue_health().impaired);
        assert_eq!(
            try_run_op(&f, AdminOp::AllocateToYield(10 * USDC)),
            Err(Error::VenueImpaired)
        );
    }

    #[test]
    fn full_recall_clears_impairment() {
        let f = fixture();
        let pool = f.env.register(MockBlendPool, ());
        run_op(&f, AdminOp::SetYieldVenue(pool.clone(), 950 * USDC));
        run_op(&f, AdminOp::AllocateToYield(940 * USDC));
        drain_idle(&f, 50 * USDC);

        let client = MockBlendPoolClient::new(&f.env, &pool);
        client.set_available(&(1 * USDC));
        for _ in 0..3 {
            let _ = f
                .treasury
                .try_agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(15 * USDC), &0);
        }
        assert!(f.treasury.venue_health().impaired);

        // A recall the pool fully satisfies clears the impairment.
        client.set_available(&(940 * USDC));
        f.treasury.recall_from_yield(&(30 * USDC));
        assert!(!f.treasury.venue_health().impaired);
    }

    #[test]
    fn disable_yield_still_allows_recall_and_rebalance() {
        let f = fixture();
        let pool = f.env.register(MockBlendPool, ());
        run_op(&f, AdminOp::SetYieldVenue(pool.clone(), 950 * USDC));
        run_op(&f, AdminOp::AllocateToYield(940 * USDC));
        let reserved = queue_ticket_worth(&f, 200 * USDC);
        assert!(reserved > 0);

        f.treasury.disable_yield();
        assert_eq!(
            try_run_op(&f, AdminOp::AllocateToYield(10 * USDC)),
            Err(Error::YieldDisabled)
        );

        // Disabled means "stop allocating": recalls still work…
        f.treasury.recall_from_yield(&(50 * USDC));
        assert!(f.treasury.capital_breakdown().yield_principal <= 890 * USDC);
        // …and the keeper rebalances (recall + queue service, no supply).
        let report = f.treasury.rebalance_yield(&8u32);
        assert!(report.supplied == 0);
        assert!(f.treasury.queue_reserved() < reserved);
    }

    #[test]
    fn principal_reduced_by_actual_delta_on_partial_recall() {
        let f = fixture();
        let pool = f.env.register(MockBlendPool, ());
        run_op(&f, AdminOp::SetYieldVenue(pool.clone(), 950 * USDC));
        run_op(&f, AdminOp::AllocateToYield(940 * USDC));
        drain_idle(&f, 50 * USDC); // 10 USDC idle

        // Shortfall is 5 USDC for a 15 USDC buy; the pool can only return 6.
        MockBlendPoolClient::new(&f.env, &pool).set_available(&(6 * USDC));
        assert!(f
            .treasury
            .try_agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(15 * USDC), &0)
            .is_ok());
        // Booked by the measured balance delta, never the requested amount.
        assert_eq!(f.treasury.capital_breakdown().yield_principal, 934 * USDC);
    }

    #[test]
    fn rebalance_cool_down_blocks_same_ledger_ping_pong() {
        let f = fixture();
        let pool = f.env.register(MockBlendPool, ());
        run_op(&f, AdminOp::SetYieldVenue(pool.clone(), 950 * USDC));
        run_op(&f, AdminOp::AllocateToYield(940 * USDC));

        let _ = f.treasury.rebalance_yield(&8u32);
        assert_eq!(
            f.treasury.try_rebalance_yield(&8u32),
            Err(Ok(Error::RebalanceCooldown))
        );
    }

    #[test]
    fn migration_protocol_version_is_stable() {
        assert_eq!(MIGRATION_VERSION, 1);
        assert_eq!(MIGRATION_EXIT_WINDOW, 7 * DAY_SECONDS);
    }
    // Scenarios re-run against both market-core registrations (restored
    // from #75; the invocation was lost in a merge), plus the #277 queue
    // drains that cross into market-core.
    both_modes!(
        enforces_caps_and_closes_exposure,
        rejects_trade_above_single_trade_cap,
        rejects_trade_above_daily_cap,
        agent_sell_returns_capital_without_touching_caps,
        paused_treasury_rejects_agent_trading,
        daily_cap_frees_capacity_after_window_slides,
        burst_across_old_window_boundary_is_rejected,
        explorer_i4_sequence_stays_within_max_daily,
        redeem_and_claim_reduce_net_exposure,
        nav_unchanged_by_redeem_after_resolution,
        settle_market_redeems_position_after_resolution,
        settle_market_is_idempotent_and_never_errors_on_retry,
        market_core_switch_namespaces_exposure_and_allows_legacy_redeem,
        settle_market_drains_queue_in_same_tx,
        estimated_unlock_orders_by_close_time,
    );

    // -----------------------------------------------------------------------
    // Issue #137: Adversarial hostile SEP-41 token suite for treasury
    // -----------------------------------------------------------------------

    mod adversarial {
        use super::*;
        use adversarial_mocks::harness::{deploy_token, mint_hostile, snapshot, TokenKind};
        use adversarial_mocks::{FlipFlopTokenClient, PanicTokenClient, ShortTokenClient};

        fn fixture_hostile(kind: TokenKind) -> Fixture {
            let env = Env::default();
            env.mock_all_auths();
            env.ledger().set_timestamp(1_000);
            let admin = Address::generate(&env);
            let agent = Address::generate(&env);
            let creator = Address::generate(&env);
            let treasury_id = Address::generate(&env);
            let token_id = deploy_token(&env, kind);

            // Disarm during setup where needed so market creation succeeds.
            if kind == TokenKind::Short {
                ShortTokenClient::new(&env, &token_id).set_fee_bps(&0);
            } else if kind == TokenKind::Panic {
                PanicTokenClient::new(&env, &token_id).set_panic(&false);
            }
            mint_hostile(&env, kind, &token_id, &creator, 1_000 * 10_000_000_i128);
            mint_hostile(&env, kind, &token_id, &treasury_id, 1_000 * 10_000_000_i128);

            let resolver = Address::generate(&env);
            let market_core_id = register_market_core(
                &env,
                (
                    admin.clone(),
                    token_id.clone(),
                    treasury_id.clone(),
                    resolver.clone(),
                    100u32,
                    10_000u32,
                ),
            );
            let market_core = MarketCoreClient::new(&env, &market_core_id);
            let market_id = market_core.create_market(
                &creator,
                &BytesN::from_array(&env, &[11u8; 32]),
                &BytesN::from_array(&env, &[111u8; 32]),
                &String::from_str(&env, "ipfs://treasury-adv"),
                &Category::Crypto,
                &MARKET_CLOSE,
                &(100 * 10_000_000_i128),
                &5000u32,
            );
            let max_trade = 200 * 10_000_000_i128;
            let max_market = 500 * 10_000_000_i128;
            let max_daily = 600 * 10_000_000_i128;
            let creation_policy = CreationPolicy {
                max_seed: max_trade,
                max_markets_per_window: 100,
                creation_window_secs: 86_400,
                min_close_horizon: 60,
                max_close_horizon: 365 * DAY_SECONDS,
                allowed_categories: 0x3F,
            };
            let treasury = env.register_at(
                &treasury_id,
                Treasury,
                TreasuryArgs::__constructor(
                    &admin,
                    &agent,
                    &token_id,
                    &market_core_id,
                    &max_trade,
                    &max_market,
                    &max_daily,
                    &max_daily,
                    &DELAY,
                    &(max_daily * 10),
                    &7u32,
                    &creation_policy,
                ),
            );
            install_price_policy(&env, &treasury, PERMISSIVE);
            Fixture {
                env: env.clone(),
                admin,
                agent,
                treasury: TreasuryClient::new(&env, &treasury),
                treasury_id,
                token: token_id,
                market_core,
                market_id,
            }
        }

        #[test]
        fn adversarial_treasury_agent_buy_revert_keeps_daily_usage() {
            let f = fixture_hostile(TokenKind::Short);
            ShortTokenClient::new(&f.env, &f.token).set_fee_bps(&100);

            let before = snapshot(
                &f.env,
                &f.token,
                &[&f.treasury_id],
                (f.treasury.daily_usage(), f.treasury.net_exposure()),
            );
            assert!(f
                .treasury
                .try_agent_buy(
                    &f.agent,
                    &f.market_id,
                    &Outcome::Yes,
                    &(20 * 10_000_000_i128),
                    &0,
                )
                .is_err());
            let after = snapshot(
                &f.env,
                &f.token,
                &[&f.treasury_id],
                (f.treasury.daily_usage(), f.treasury.net_exposure()),
            );
            assert_eq!(before, after);
        }

        #[test]
        fn adversarial_treasury_agent_create_market_short_token_keeps_caps() {
            let f = fixture_hostile(TokenKind::Short);
            ShortTokenClient::new(&f.env, &f.token).set_fee_bps(&100);

            let before = snapshot(
                &f.env,
                &f.token,
                &[&f.treasury_id],
                (f.treasury.daily_usage(), f.market_core.market_count()),
            );
            assert!(f
                .treasury
                .try_agent_create_market(
                    &f.agent,
                    &BytesN::from_array(&f.env, &[3u8; 32]),
                    &BytesN::from_array(&f.env, &[4u8; 32]),
                    &String::from_str(&f.env, "ipfs://adv-seed"),
                    &Category::Crypto,
                    &MARKET_CLOSE,
                    &(100 * 10_000_000_i128),
                    &5000u32,
                )
                .is_err());
            let after = snapshot(
                &f.env,
                &f.token,
                &[&f.treasury_id],
                (f.treasury.daily_usage(), f.market_core.market_count()),
            );
            assert_eq!(before, after);
        }

        #[test]
        fn adversarial_treasury_agent_sell_revert_keeps_exposure() {
            let f = fixture_hostile(TokenKind::FlipFlop);
            f.treasury.agent_buy(
                &f.agent,
                &f.market_id,
                &Outcome::Yes,
                &(20 * 10_000_000_i128),
                &0,
            );
            FlipFlopTokenClient::new(&f.env, &f.token).set_frozen(&true);
            let before = snapshot(
                &f.env,
                &f.token,
                &[&f.treasury_id],
                (f.treasury.daily_usage(), f.treasury.net_exposure()),
            );
            assert!(f
                .treasury
                .try_agent_sell(
                    &f.agent,
                    &f.market_id,
                    &Outcome::Yes,
                    &(5 * 10_000_000_i128),
                    &(50 * 10_000_000_i128),
                )
                .is_err());
            let after = snapshot(
                &f.env,
                &f.token,
                &[&f.treasury_id],
                (f.treasury.daily_usage(), f.treasury.net_exposure()),
            );
            assert_eq!(before, after);
        }

        #[test]
        fn adversarial_treasury_settlement_revert_keeps_state() {
            let f = fixture_hostile(TokenKind::FlipFlop);
            f.treasury.agent_buy(
                &f.agent,
                &f.market_id,
                &Outcome::Yes,
                &(20 * 10_000_000_i128),
                &0,
            );
            f.env.ledger().set_timestamp(MARKET_CLOSE + 1);
            f.market_core.resolve(&f.market_id, &Outcome::Yes);

            FlipFlopTokenClient::new(&f.env, &f.token).set_frozen(&true);
            let before = snapshot(
                &f.env,
                &f.token,
                &[&f.treasury_id],
                f.treasury.open_market_count(),
            );
            assert!(f.treasury.try_redeem(&f.agent, &f.market_id).is_err());
            let after = snapshot(
                &f.env,
                &f.token,
                &[&f.treasury_id],
                f.treasury.open_market_count(),
            );
            assert_eq!(before, after);
        }

        #[test]
        fn adversarial_treasury_collect_fees_revert_keeps_state() {
            let f = fixture_hostile(TokenKind::FlipFlop);
            f.treasury.agent_buy(
                &f.agent,
                &f.market_id,
                &Outcome::Yes,
                &(20 * 10_000_000_i128),
                &0,
            );
            FlipFlopTokenClient::new(&f.env, &f.token).set_frozen(&true);
            let before = snapshot(
                &f.env,
                &f.token,
                &[&f.treasury_id],
                f.market_core.get_market(&f.market_id).fees_accrued,
            );
            assert!(f.treasury.try_collect_market_fees(&f.market_id).is_err());
            let after = snapshot(
                &f.env,
                &f.token,
                &[&f.treasury_id],
                f.market_core.get_market(&f.market_id).fees_accrued,
            );
            assert_eq!(before, after);
        }

        #[test]
        fn adversarial_treasury_deposit_and_withdraw_revert_cleanly() {
            let f = fixture_hostile(TokenKind::Panic);
            let depositor = Address::generate(&f.env);
            mint_hostile(
                &f.env,
                TokenKind::Panic,
                &f.token,
                &depositor,
                500 * 10_000_000_i128,
            );
            PanicTokenClient::new(&f.env, &f.token).set_panic(&true);
            let before = snapshot(
                &f.env,
                &f.token,
                &[&depositor, &f.treasury_id],
                f.treasury.total_shares(),
            );
            assert!(f
                .treasury
                .try_deposit(&depositor, &(100 * 10_000_000_i128))
                .is_err());
            let after = snapshot(
                &f.env,
                &f.token,
                &[&depositor, &f.treasury_id],
                f.treasury.total_shares(),
            );
            assert_eq!(before, after);
        }
    }

    // -----------------------------------------------------------------------
    // Issue #320: core switches and retirement
    // -----------------------------------------------------------------------

    /// Buys 20 USDC on the original core's market, switches the treasury to a
    /// fresh core and creates (and buys into) market id 0 there too.
    fn switched(f: &Fixture) -> (Address, Address, MarketCoreClient<'static>) {
        let old_core = f.market_core.address.clone();
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(20 * USDC), &0);
        let creator = f.market_core.get_market(&f.market_id).creator;
        let new_core_id = register_market_core(
            &f.env,
            (
                f.admin.clone(),
                f.token.clone(),
                f.treasury_id.clone(),
                Address::generate(&f.env),
                100u32,
                10_000u32,
            ),
        );
        let new_core = MarketCoreClient::new(&f.env, &new_core_id);
        f.treasury
            .propose_config(&global_with(f, |g| g.market_core = new_core_id.clone()));
        f.env.ledger().set_timestamp(1_000 + DELAY);
        f.treasury.execute_config();
        let new_market = new_core.create_market(
            &creator,
            &BytesN::from_array(&f.env, &[42; 32]),
            &BytesN::from_array(&f.env, &[142; 32]),
            &String::from_str(&f.env, "ipfs://new-core"),
            &Category::Crypto,
            &MARKET_CLOSE,
            &(100 * USDC),
            &5000u32,
        );
        assert_eq!(new_market, f.market_id);
        f.treasury
            .agent_buy(&f.agent, &new_market, &Outcome::Yes, &(10 * USDC), &0);
        (old_core, new_core_id, new_core)
    }

    #[test]
    fn pnl_keys_namespaced_after_core_switch() {
        let f = fixture();
        let (old_core, new_core, _) = switched(&f);
        // Same market id on two cores: cost bases stay separate.
        assert_eq!(
            f.treasury.market_pnl_on(&old_core, &f.market_id).cost,
            20 * USDC
        );
        assert_eq!(
            f.treasury.market_pnl_on(&new_core, &f.market_id).cost,
            10 * USDC
        );
        assert_eq!(f.treasury.market_pnl(&f.market_id).cost, 10 * USDC);
        assert_eq!(
            f.treasury.known_cores(),
            vec![&f.env, old_core.clone(), new_core.clone()]
        );
        let old = f.treasury.core_status(&old_core);
        let new = f.treasury.core_status(&new_core);
        assert_eq!(
            (old.open_index, old.open_exposures, old.net),
            (1, 1, 20 * USDC)
        );
        assert_eq!(
            (new.open_index, new.open_exposures, new.net),
            (1, 1, 10 * USDC)
        );
        assert_eq!(f.treasury.net_exposure(), old.net + new.net);
    }

    #[test]
    fn settle_market_on_legacy_core_then_retire() {
        let f = fixture();
        let (old_core, new_core, _) = switched(&f);
        f.env.ledger().set_timestamp(MARKET_CLOSE);
        f.market_core.resolve(&f.market_id, &Outcome::No);
        let caller = Address::generate(&f.env);
        // The current core's market 0 is still open; the legacy one settles.
        assert_eq!(
            f.treasury
                .try_settle_market_on(&caller, &Address::generate(&f.env), &f.market_id),
            Err(Ok(Error::LegacyCoreUnknown))
        );
        let report = f
            .treasury
            .settle_market_on(&caller, &old_core, &f.market_id);
        assert!(!report.already_settled);
        assert!(f.treasury.realized_on(&old_core, &f.market_id).settled);
        assert!(!f.treasury.realized_on(&new_core, &f.market_id).settled);
        assert!(f.treasury.market_pnl_on(&old_core, &f.market_id).realized);
        let st = f.treasury.core_status(&old_core);
        assert_eq!((st.open_index, st.open_exposures), (0, 0));
        // A losing position leaves its cost basis in net until retirement.
        assert_eq!(st.net, 20 * USDC);

        let total = f.treasury.net_exposure();
        assert_eq!(f.treasury.retire_core(&old_core), 20 * USDC);
        assert_eq!(f.treasury.net_exposure(), total - 20 * USDC);
        let st = f.treasury.core_status(&old_core);
        assert!(st.retired);
        assert_eq!(st.net, 0);
        assert_eq!(f.treasury.known_cores(), vec![&f.env, new_core.clone()]);
        // Irreversible and closed to the legacy entrypoints.
        assert_eq!(
            f.treasury.try_retire_core(&old_core),
            Err(Ok(Error::CoreRetired))
        );
        assert_eq!(
            f.treasury
                .try_legacy_redeem(&f.agent, &old_core, &f.market_id),
            Err(Ok(Error::LegacyCoreUnknown))
        );
        assert_eq!(
            f.treasury
                .try_settle_market_on(&caller, &old_core, &f.market_id),
            Err(Ok(Error::LegacyCoreUnknown))
        );
    }

    #[test]
    fn retire_core_requires_drained() {
        let f = fixture();
        let (old_core, new_core, _) = switched(&f);
        assert_eq!(
            f.treasury.try_retire_core(&old_core),
            Err(Ok(Error::CoreNotDrained))
        );
        assert_eq!(
            f.treasury.try_retire_core(&new_core),
            Err(Ok(Error::CoreIsCurrent))
        );
        assert_eq!(
            f.treasury.try_retire_core(&Address::generate(&f.env)),
            Err(Ok(Error::LegacyCoreUnknown))
        );
    }

    #[test]
    fn execute_config_cannot_return_to_retired_core() {
        let f = fixture();
        let (old_core, _, _) = switched(&f);
        f.env.ledger().set_timestamp(MARKET_CLOSE);
        f.market_core.resolve(&f.market_id, &Outcome::Yes);
        f.treasury
            .settle_market_on(&Address::generate(&f.env), &old_core, &f.market_id);
        f.treasury.retire_core(&old_core);
        f.treasury
            .propose_config(&global_with(&f, |g| g.market_core = old_core.clone()));
        f.env.ledger().set_timestamp(MARKET_CLOSE + DELAY);
        assert_eq!(f.treasury.try_execute_config(), Err(Ok(Error::CoreRetired)));
    }

    #[test]
    fn stray_position_after_retire_swept_not_indexed() {
        let f = fixture();
        let (old_core, new_core, _) = switched(&f);
        f.env.ledger().set_timestamp(MARKET_CLOSE);
        f.market_core.resolve(&f.market_id, &Outcome::Yes);
        f.treasury
            .settle_market_on(&Address::generate(&f.env), &old_core, &f.market_id);
        f.treasury.retire_core(&old_core);
        // A retired core can never re-enter the NAV index.
        f.env.as_contract(&f.treasury_id, || {
            assert_eq!(
                Treasury::index_add(&f.env, &old_core, f.market_id),
                Err(Error::CoreRetired)
            );
        });
        // Nothing stray here, so the sweep collects 0; only retired cores.
        assert_eq!(f.treasury.sweep_retired(&old_core, &f.market_id), 0);
        assert_eq!(
            f.treasury.try_sweep_retired(&new_core, &f.market_id),
            Err(Ok(Error::CoreNotRetired))
        );
        assert_eq!(f.treasury.open_market_count(), 1);
    }

    #[test]
    fn init_core_accounting_backfill_and_unattributed() {
        let f = fixture();
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(20 * USDC), &0);
        let core = f.market_core.address.clone();
        // A fresh deployment needs no backfill.
        assert!(f.treasury.core_accounting_initialized());
        assert_eq!(
            f.treasury.try_init_core_accounting(),
            Err(Ok(Error::InvalidConfig))
        );
        // Simulate a treasury deployed before #320, with 5 USDC of net that no
        // indexed market explains.
        f.env.as_contract(&f.treasury_id, || {
            let i = f.env.storage().instance();
            i.remove(&DataKey::AccountingInitialized);
            i.remove(&DataKey::KnownCores);
            let total: i128 = i.get(&DataKey::NetTotal).unwrap();
            i.set(&DataKey::NetTotal, &(total + 5 * USDC));
            f.env
                .storage()
                .persistent()
                .remove(&DataKey::CoreState(core.clone()));
        });
        assert_eq!(
            f.treasury.try_retire_core(&core),
            Err(Ok(Error::AccountingNotInitialized))
        );
        assert_eq!(f.treasury.init_core_accounting(), 5 * USDC);
        assert_eq!(f.treasury.unattributed_net(), 5 * USDC);
        let st = f.treasury.core_status(&core);
        assert_eq!(
            (st.open_index, st.open_exposures, st.net),
            (1, 1, 20 * USDC)
        );
        assert_eq!(f.treasury.known_cores(), vec![&f.env, core.clone()]);
        assert_eq!(
            f.treasury.try_init_core_accounting(),
            Err(Ok(Error::InvalidConfig))
        );
    }

    #[test]
    fn batch_paths_update_core_counters() {
        let f = fixture();
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(20 * USDC), &0);
        let core = f.market_core.address.clone();
        f.env.ledger().set_timestamp(MARKET_CLOSE);
        f.market_core.resolve(&f.market_id, &Outcome::Yes);
        f.treasury.redeem_many(&f.agent, &vec![&f.env, f.market_id]);
        let st = f.treasury.core_status(&core);
        assert_eq!((st.open_index, st.open_exposures), (0, 0));
        assert!(f.treasury.realized(&f.market_id).settled);
        assert!(f.treasury.market_pnl(&f.market_id).realized);
    }

    #[test]
    fn settle_after_finalize_market_closes_exposure() {
        with_market_core(McImpl::Native, || {
            let f = fixture();
            let (old_core, _, _) = switched(&f);
            f.env.ledger().set_timestamp(MARKET_CLOSE);
            f.market_core.resolve(&f.market_id, &Outcome::Yes);
            // Nobody redeems before market-core's redemption horizon ends.
            f.env
                .ledger()
                .set_timestamp(MARKET_CLOSE + 366 * DAY_SECONDS);
            f.market_core.finalize_market(&f.market_id);
            let report =
                f.treasury
                    .settle_market_on(&Address::generate(&f.env), &old_core, &f.market_id);
            // #351: the share the sweep paid counts as redeemed.
            assert_eq!(
                report.redeemed,
                f.treasury.market_pnl_on(&old_core, &f.market_id).proceeds
            );
            assert!(report.redeemed > 0);
            let st = f.treasury.core_status(&old_core);
            assert_eq!((st.open_index, st.open_exposures), (0, 0));
            assert!(f.treasury.realized_on(&old_core, &f.market_id).settled);
            f.treasury.retire_core(&old_core);
            assert!(f.treasury.core_status(&old_core).retired);
        });
    }

    // ----- finalized markets (#351) --------------------------------------------------

    /// Resolves `ids` YES with the treasury's marks refreshed, then closes
    /// them once the redemption window is over.
    fn finalize_all(f: &Fixture, ids: &[u64]) {
        f.env.ledger().set_timestamp(MARKET_CLOSE);
        for id in ids {
            f.market_core.resolve(id, &Outcome::Yes);
            f.treasury.refresh_mark(&vec![&f.env, *id]);
        }
        f.env
            .ledger()
            .set_timestamp(MARKET_CLOSE + 366 * DAY_SECONDS);
        for id in ids {
            f.market_core.finalize_market(id);
        }
    }

    fn idle_of(f: &Fixture) -> i128 {
        token::TokenClient::new(&f.env, &f.token).balance(&f.treasury_id)
    }

    /// The treasury and an outsider both hold winning YES shares that nobody
    /// redeems. Returns the treasury's shares.
    fn held_market(f: &Fixture) -> i128 {
        let shares = f
            .treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(20 * USDC), &0);
        push_price(f, f.market_id, Outcome::Yes, 30 * USDC);
        shares
    }

    fn nav_unchanged_except_windfall_across_external_finalize() {
        let f = fixture();
        let shares = held_market(&f);
        f.env.ledger().set_timestamp(MARKET_CLOSE);
        f.market_core.resolve(&f.market_id, &Outcome::Yes);
        f.treasury.refresh_mark(&vec![&f.env, f.market_id]);
        f.env
            .ledger()
            .set_timestamp(MARKET_CLOSE + 366 * DAY_SECONDS);
        let (nav, idle) = (f.treasury.nav(), idle_of(&f));
        f.market_core.finalize_market(&f.market_id);
        let windfall = idle_of(&f) - idle - shares;
        assert!(windfall > 0, "the outsider's forfeit and the fees");
        // Correct at once, with the stale mark still cached ...
        assert_eq!(f.treasury.nav(), nav + windfall);
        // ... and after anyone refreshes it or settles the market.
        f.treasury.refresh_mark(&vec![&f.env, f.market_id]);
        assert_eq!(f.treasury.nav(), nav + windfall);
        f.treasury
            .settle_market(&Address::generate(&f.env), &f.market_id);
        assert_eq!(f.treasury.nav(), nav + windfall);
        assert_eq!(f.treasury.protocol_windfall(), windfall);
    }

    fn settle_market_after_finalize_books_own_share_and_closes() {
        let f = fixture();
        let shares = held_market(&f);
        finalize_all(&f, &[f.market_id]);
        // Neither a refresh nor a purge of the dead position loses the share.
        f.treasury.refresh_mark(&vec![&f.env, f.market_id]);
        f.market_core
            .purge_closed_positions(&f.market_id, &vec![&f.env, f.treasury_id.clone()]);
        assert_eq!(
            f.treasury.try_redeem(&f.agent, &f.market_id),
            Err(Ok(Error::MarketClosedOut))
        );
        let caller = Address::generate(&f.env);
        let report = f.treasury.settle_market(&caller, &f.market_id);
        assert_eq!((report.redeemed, report.lp_claimed), (shares, 0));
        assert!(
            f.treasury
                .settle_market(&caller, &f.market_id)
                .already_settled
        );
        let r = f.treasury.realized(&f.market_id);
        assert_eq!((r.position_proceeds, r.settled), (shares, true));
        let pnl = f.treasury.market_pnl(&f.market_id);
        assert_eq!(
            (pnl.cost, pnl.proceeds, pnl.realized),
            (20 * USDC, shares, true)
        );
        assert_eq!(f.treasury.open_market_count(), 0);
        assert_eq!(f.treasury.net_exposure(), 0);
        let core = f.market_core.address.clone();
        assert_eq!(f.treasury.core_status(&core).open_exposures, 0);
    }

    fn settle_closed_books_lp_share() {
        let f = fixture_with_caps(150 * USDC, 300 * USDC, 300 * USDC);
        let id = agent_market(&f, 23);
        push_price(&f, id, Outcome::Yes, 30 * USDC);
        f.env.ledger().set_timestamp(MARKET_CLOSE);
        f.market_core.resolve(&id, &Outcome::Yes);
        let pool = f.market_core.get_market(&id).reserve_yes;
        assert!(pool > 0);
        f.env
            .ledger()
            .set_timestamp(MARKET_CLOSE + 366 * DAY_SECONDS);
        f.market_core.finalize_market(&id);
        assert_eq!(
            f.treasury.try_claim_pool_remainder(&f.agent, &id),
            Err(Ok(Error::MarketClosedOut))
        );
        let report = f.treasury.settle_market(&Address::generate(&f.env), &id);
        assert_eq!(report.lp_claimed, pool);
        assert_eq!(f.treasury.realized(&id).lp_proceeds, pool);
    }

    #[test]
    fn settle_market_after_finalize_frees_index_slot() {
        let f = fixture();
        fill_open_markets(&f, 3);
        let id = f.treasury.open_market_at(&0).unwrap().market_id;
        finalize_all(&f, &[id]);
        f.treasury.settle_market(&Address::generate(&f.env), &id);
        assert_eq!(f.treasury.open_market_count(), 2);
        for i in 0..2 {
            assert_ne!(f.treasury.open_market_at(&i).unwrap().market_id, id);
        }
    }

    #[test]
    fn sweep_closed_markets_frees_all_closed_slots() {
        let f = fixture();
        fill_open_markets(&f, 12);
        let ids: std::vec::Vec<u64> = (0..12)
            .map(|i| f.treasury.open_market_at(&i).unwrap().market_id)
            .collect();
        // One survivor in the middle of the index, resolved but not closed.
        let (open, closed) = (ids[5], [&ids[..5], &ids[6..]].concat());
        finalize_all(&f, &closed);
        let nav = f.treasury.nav();
        f.env.set_auths(&[]); // permissionless
        assert_eq!(f.treasury.sweep_closed_markets(), MAX_SWEEP_BATCH);
        assert_eq!(
            f.treasury.nav(),
            nav,
            "some closed markets are still indexed"
        );
        assert_eq!(f.treasury.sweep_closed_markets(), MAX_SWEEP_BATCH);
        assert_eq!(f.treasury.sweep_closed_markets(), 1);
        assert_eq!(f.treasury.sweep_closed_markets(), 0);
        assert_eq!(f.treasury.open_market_count(), 1);
        assert_eq!(f.treasury.open_market_at(&0).unwrap().market_id, open);
        assert_eq!(f.treasury.nav(), nav);
        for id in closed {
            assert!(f.treasury.market_pnl(&id).proceeds > 0);
            assert!(f.treasury.market_pnl(&id).realized);
        }
    }

    /// The test host enforces the network's per-transaction limits on every
    /// invocation, so NAV, a deposit and each sweep must fit with a full index
    /// of closed markets. Only the host's own running budget is lifted.
    #[test]
    fn full_index_of_finalized_markets_no_longer_blocks_trading() {
        let f = fixture();
        fill_open_markets(&f, MAX_OPEN_MARKETS);
        let ids: std::vec::Vec<u64> = (0..MAX_OPEN_MARKETS)
            .map(|i| f.treasury.open_market_at(&i).unwrap().market_id)
            .collect();
        finalize_all(&f, &ids);
        let report = |step: &str| {
            let used = f.env.cost_estimate().resources();
            std::println!(
                "{step}: {} instructions, {} memory bytes, {} reads, {} writes",
                used.instructions,
                used.mem_bytes,
                used.disk_read_entries + used.memory_read_entries,
                used.write_entries
            );
        };
        let alice = depositor(&f, 100 * USDC);
        f.env.cost_estimate().budget().reset_unlimited();
        f.treasury.deposit(&alice, &(100 * USDC));
        report("deposit over a full index of closed markets");
        f.env.cost_estimate().budget().reset_unlimited();
        assert_eq!(f.treasury.sweep_closed_markets(), MAX_SWEEP_BATCH);
        report("first sweep");
        loop {
            f.env.cost_estimate().budget().reset_unlimited();
            if f.treasury.sweep_closed_markets() == 0 {
                break;
            }
        }
        assert_eq!(f.treasury.open_market_count(), 0);
    }

    /// `realize` is permissionless: called before settlement it must not lock
    /// in the whole cost as a loss.
    #[test]
    fn try_realize_books_pnl_for_closed_market() {
        let f = fixture();
        let shares = held_market(&f);
        finalize_all(&f, &[f.market_id]);
        f.treasury.realize(&f.market_id);
        let pnl = f.treasury.market_pnl(&f.market_id);
        assert_eq!((pnl.proceeds, pnl.realized), (shares, true));
        assert_eq!(f.treasury.window_pnl(), shares - 20 * USDC);
        assert_eq!(f.treasury.open_market_count(), 0);
        // The batch path reaches the same state without double booking.
        f.treasury.redeem_many(&f.agent, &vec![&f.env, f.market_id]);
        f.treasury.realize(&f.market_id);
        assert_eq!(f.treasury.window_pnl(), shares - 20 * USDC);
    }

    #[test]
    fn redeem_many_settles_closed_market() {
        let f = fixture();
        let shares = held_market(&f);
        finalize_all(&f, &[f.market_id]);
        f.treasury.redeem_many(&f.agent, &vec![&f.env, f.market_id]);
        assert_eq!(f.treasury.market_pnl(&f.market_id).proceeds, shares);
        assert_eq!(f.treasury.open_market_count(), 0);
    }

    #[test]
    fn windfall_booked_separately_and_not_in_drawdown() {
        let f = fixture();
        // The treasury holds only losing shares; the outsider forfeits YES.
        f.treasury
            .agent_buy(&f.agent, &f.market_id, &Outcome::No, &(20 * USDC), &0);
        push_price(&f, f.market_id, Outcome::Yes, 30 * USDC);
        let idle = idle_of(&f);
        finalize_all(&f, &[f.market_id]);
        assert_eq!(f.treasury.sweep_closed_markets(), 1);
        let pnl = f.treasury.market_pnl(&f.market_id);
        assert_eq!((pnl.proceeds, pnl.realized), (0, true));
        assert_eq!(f.treasury.window_pnl(), -20 * USDC);
        assert!(f.treasury.protocol_windfall() > 30 * USDC);
        assert_eq!(f.treasury.protocol_windfall(), idle_of(&f) - idle);
    }

    #[test]
    fn migrated_treasury_does_not_book_foreign_sweep() {
        let f = fixture();
        // Sweep terms are fixed at creation: this market pays someone else.
        let other = Address::generate(&f.env);
        f.env.as_contract(&f.market_core.address, || {
            f.env
                .storage()
                .instance()
                .set(&::market_core_native::DataKey::Treasury, &other);
        });
        let id = extra_market(&f, 24);
        f.treasury
            .agent_buy(&f.agent, &id, &Outcome::Yes, &(20 * USDC), &0);
        finalize_all(&f, &[id]);
        f.treasury.settle_market(&Address::generate(&f.env), &id);
        let pnl = f.treasury.market_pnl(&id);
        assert_eq!((pnl.proceeds, pnl.realized), (0, true));
        assert_eq!(f.treasury.protocol_windfall(), 0);
        assert_eq!(f.treasury.open_market_count(), 0);
    }

    #[test]
    fn legacy_market_without_settle_state_unchanged() {
        let f = fixture();
        let shares = held_market(&f);
        f.env.as_contract(&f.market_core.address, || {
            f.env
                .storage()
                .persistent()
                .remove(&::market_core_native::DataKey::Settle(f.market_id));
        });
        f.env.ledger().set_timestamp(MARKET_CLOSE);
        f.market_core.resolve(&f.market_id, &Outcome::Yes);
        f.treasury.refresh_mark(&vec![&f.env, f.market_id]);
        f.env
            .ledger()
            .set_timestamp(MARKET_CLOSE + 366 * DAY_SECONDS);
        assert!(f.market_core.try_finalize_market(&f.market_id).is_err());
        let nav = f.treasury.nav();
        assert_eq!(f.treasury.sweep_closed_markets(), 0);
        let report = f
            .treasury
            .settle_market(&Address::generate(&f.env), &f.market_id);
        assert_eq!(report.redeemed, shares);
        assert_eq!(f.treasury.nav(), nav);
        assert_eq!(f.treasury.protocol_windfall(), 0);
    }

    // ----- #478: fund_data_spend --------------------------------------------

    /// `set_data_budget` + timelock + `execute_data_budget`, clock restored.
    fn data_budget_ready(f: &Fixture, agent: &Address, max_daily: i128, account: &Address) {
        f.treasury.set_data_budget(agent, &max_daily, account);
        let now = f.env.ledger().timestamp();
        f.env.ledger().set_timestamp(now + DELAY);
        f.treasury.execute_data_budget(agent);
        f.env.ledger().set_timestamp(now);
        assert_eq!(
            f.treasury.data_budget(agent).map(|b| b.max_daily),
            Some(max_daily)
        );
    }

    // spec: TR-FUND_DATA_SPEND-PRE-1, TR-FUND_DATA_SPEND-PRE-3
    // spec: TR-FUND_DATA_SPEND-PRE-4, TR-FUND_DATA_SPEND-PRE-5
    // spec: TR-FUND_DATA_SPEND-POST-1, TR-FUND_DATA_SPEND-POST-2, TR-FUND_DATA_SPEND-EVT-1
    #[test]
    fn fund_data_spend_moves_collateral_and_tracks_both_windows() {
        let f = fixture();
        let account = Address::generate(&f.env);
        data_budget_ready(&f, &f.agent, 10 * USDC, &account);
        let purpose = BytesN::from_array(&f.env, &[7u8; 32]);
        let treasury_before = balance(&f, &f.treasury_id);
        assert_eq!(
            f.treasury.try_fund_data_spend(&f.agent, &(0), &purpose),
            Err(Ok(Error::InvalidAmount))
        );
        f.treasury.fund_data_spend(&f.agent, &(2 * USDC), &purpose);
        assert_eq!(balance(&f, &account), 2 * USDC);
        assert_eq!(balance(&f, &f.treasury_id), treasury_before - 2 * USDC);
        let (agent_used, global_used) = f.treasury.data_spend_usage(&f.agent);
        assert_eq!(agent_used, 2 * USDC);
        assert_eq!(global_used, 2 * USDC);
        assert!(has_event(
            &f,
            &DataSpendFunded {
                agent: f.agent.clone(),
                account,
                amount: 2 * USDC,
                purpose_hash: purpose,
                agent_window_used: 2 * USDC,
                global_window_used: 2 * USDC,
            }
        ));
    }

    // spec: TR-FUND_DATA_SPEND-PRE-4, TR-FUND_DATA_SPEND-ERR-2, TR-FUND_DATA_SPEND-POST-1
    #[test]
    fn fund_data_spend_enforces_per_agent_window() {
        let f = fixture();
        let account = Address::generate(&f.env);
        data_budget_ready(&f, &f.agent, 5 * USDC, &account);
        let purpose = BytesN::from_array(&f.env, &[8u8; 32]);
        f.treasury.fund_data_spend(&f.agent, &(4 * USDC), &purpose);
        assert_eq!(
            f.treasury
                .try_fund_data_spend(&f.agent, &(2 * USDC), &purpose),
            Err(Ok(Error::AgentDailyCapExceeded))
        );
        // The rejected spend consumed nothing.
        let (agent_used, global_used) = f.treasury.data_spend_usage(&f.agent);
        assert_eq!(agent_used, 4 * USDC);
        assert_eq!(global_used, 4 * USDC);
        assert_eq!(balance(&f, &account), 4 * USDC);
    }

    // spec: TR-FUND_DATA_SPEND-PRE-5, TR-FUND_DATA_SPEND-ERR-1, TR-FUND_DATA_SPEND-POST-1
    // spec: UNTESTED(#478): the QueueReserved/CapitalReserved branch of
    // PRE-6 needs a funded withdrawal queue; covered by the caps
    // exhaustive sim instead.
    #[test]
    fn fund_data_spend_enforces_global_cap_without_consuming_agent_window() {
        let f = fixture();
        let account = Address::generate(&f.env);
        data_budget_ready(&f, &f.agent, 10 * USDC, &account);
        f.treasury.set_data_global_cap(&(3 * USDC));
        let purpose = BytesN::from_array(&f.env, &[9u8; 32]);
        assert_eq!(
            f.treasury
                .try_fund_data_spend(&f.agent, &(4 * USDC), &purpose),
            Err(Ok(Error::DataGlobalCapExceeded))
        );
        // Both windows are checked before either is persisted.
        let (agent_used, global_used) = f.treasury.data_spend_usage(&f.agent);
        assert_eq!(agent_used, 0);
        assert_eq!(global_used, 0);
        assert_eq!(balance(&f, &account), 0);
    }

    // spec: TR-FUND_DATA_SPEND-AUTH-1, TR-FUND_DATA_SPEND-PRE-3
    #[test]
    fn fund_data_spend_requires_active_budget_and_role() {
        let f = fixture();
        let account = Address::generate(&f.env);
        let purpose = BytesN::from_array(&f.env, &[10u8; 32]);
        // No DataBudget at all.
        assert_eq!(
            f.treasury
                .try_fund_data_spend(&f.agent, &(USDC), &purpose),
            Err(Ok(Error::Unauthorized))
        );
        // A registered agent without ROLE_TRADE.
        let settler_only = Address::generate(&f.env);
        register_agent(&f, &settler_only, policy(ROLE_SETTLE, USDC, USDC));
        f.treasury.set_data_budget(&settler_only, &USDC, &account);
        let now = f.env.ledger().timestamp();
        f.env.ledger().set_timestamp(now + DELAY);
        f.treasury.execute_data_budget(&settler_only);
        f.env.ledger().set_timestamp(now);
        assert_eq!(
            f.treasury
                .try_fund_data_spend(&settler_only, &(USDC), &purpose),
            Err(Ok(Error::Unauthorized))
        );
    }

    // spec: TR-FUND_DATA_SPEND-PRE-2
    #[test]
    fn fund_data_spend_is_blocked_while_paused() {
        let f = fixture();
        let account = Address::generate(&f.env);
        data_budget_ready(&f, &f.agent, 10 * USDC, &account);
        f.treasury.set_paused(&true);
        let purpose = BytesN::from_array(&f.env, &[11u8; 32]);
        assert_eq!(
            f.treasury
                .try_fund_data_spend(&f.agent, &(USDC), &purpose),
            Err(Ok(Error::Paused))
        );
        assert_eq!(balance(&f, &account), 0);
    }

    // spec: TR-FUND_DATA_SPEND-POST-3
    #[test]
    fn fund_data_spend_books_loss_and_can_trip_drawdown() {
        let f = fixture();
        let account = Address::generate(&f.env);
        // max_drawdown = max_daily * 10 = 600 USDC for the default fixture.
        data_budget_ready(&f, &f.agent, 1_000 * USDC, &account);
        let purpose = BytesN::from_array(&f.env, &[12u8; 32]);
        let pnl_before = f.treasury.window_pnl();
        f.treasury.fund_data_spend(&f.agent, &(2 * USDC), &purpose);
        assert_eq!(f.treasury.window_pnl(), pnl_before - 2 * USDC);
        // A spend past the drawdown limit still lands, then trips the
        // breaker for the next call with the data-spend sentinel.
        f.treasury
            .fund_data_spend(&f.agent, &(700 * USDC), &purpose);
        assert_eq!(
            f.treasury
                .try_fund_data_spend(&f.agent, &(USDC), &purpose),
            Err(Ok(Error::DrawdownTripped))
        );
        assert_eq!(balance(&f, &account), 702 * USDC);
    }

    #[test]
    fn set_data_budget_rejects_a_second_pending_proposal() {
        let f = fixture();
        let account = Address::generate(&f.env);
        f.treasury.set_data_budget(&f.agent, &USDC, &account);
        assert_eq!(
            f.treasury
                .try_set_data_budget(&f.agent, &USDC, &account),
            Err(Ok(Error::ProposalPending))
        );
        assert!(has_event(
            &f,
            &DataBudgetProposed {
                agent: f.agent.clone(),
                max_daily: USDC,
                account: account.clone(),
                executable_at: 1_000 + DELAY,
            }
        ));
    }

    both_modes!(
        nav_unchanged_except_windfall_across_external_finalize,
        settle_market_after_finalize_books_own_share_and_closes,
        settle_closed_books_lp_share,
    );

    // ----- #492 epoch records in persistent storage --------------------------

    #[test]
    fn fresh_deployment_stores_epoch0_persistently() {
        let f = fixture();
        f.env.as_contract(&f.treasury_id, || {
            let inst = &f.env.storage().instance();
            assert!(inst.get::<_, Epoch>(&DataKey::Epoch(0)).is_none());
            assert_eq!(inst.get::<_, bool>(&DataKey::EpochsMigrated), Some(true));
            let stored: Epoch = f
                .env
                .storage()
                .persistent()
                .get(&DataKey::Epoch(0))
                .expect("epoch 0 lives in persistent storage");
            assert_eq!(stored.id, 0);
            assert!(!stored.closed);
        });
    }

    #[test]
    fn close_epoch_never_writes_instance_epoch_records() {
        let f = fixture();
        let starts_at = f.env.as_contract(&f.treasury_id, || {
            f.env
                .storage()
                .persistent()
                .get::<_, Epoch>(&DataKey::Epoch(0))
                .expect("epoch 0")
                .starts_at
        });
        let closed_at = starts_at + EPOCH_SECS;
        f.env.ledger().set_timestamp(closed_at);

        assert_eq!(f.treasury.close_epoch(), 0);
        // Read the snapshot back without a client call: `Events::all()`
        // reports only the last invocation's events.
        let closed = f
            .env
            .as_contract(&f.treasury_id, || {
                f.env
                    .storage()
                    .persistent()
                    .get::<_, Epoch>(&DataKey::Epoch(0))
                    .expect("closed epoch")
            });
        assert!(has_event(
            &f,
            &EpochClosed {
                id: 0,
                nav: closed.nav,
                supply: closed.supply,
                starts_at,
                closed_at,
            }
        ));
        f.env.as_contract(&f.treasury_id, || {
            let inst = &f.env.storage().instance();
            assert!(inst.get::<_, Epoch>(&DataKey::Epoch(0)).is_none());
            assert!(inst.get::<_, Epoch>(&DataKey::Epoch(1)).is_none());
            assert_eq!(inst.get::<_, u64>(&DataKey::CurrentEpoch), Some(1));
        });
        assert!(closed.closed);
        let open = f.treasury.epoch(&1).expect("open epoch");
        assert!(!open.closed);
        // Already closed: idempotent, no second close.
        assert_eq!(f.treasury.close_epoch(), 0);
    }

    #[test]
    fn legacy_instance_epochs_migrate_to_persistent_storage() {
        let f = fixture();
        f.env.as_contract(&f.treasury_id, || {
            let inst = &f.env.storage().instance();
            inst.remove(&DataKey::EpochsMigrated);
            inst.set(&DataKey::CurrentEpoch, &99u64);
            for id in 0..100u64 {
                inst.set(
                    &DataKey::Epoch(id),
                    &Epoch {
                        id,
                        starts_at: 1_000,
                        nav: 0,
                        supply: 0,
                        closed: id < 50,
                    },
                );
            }
        });

        // The instance fallback keeps not-yet-migrated records readable.
        assert_eq!(f.treasury.epoch(&42).map(|e| e.id), Some(42));

        assert_eq!(f.treasury.migrate_epochs(&64), 36);
        assert!(has_event(
            &f,
            &EpochsMigrated {
                from: 0,
                to: 64,
                remaining: 36,
            }
        ));
        assert_eq!(f.treasury.migrate_epochs(&64), 0);
        assert!(has_event(
            &f,
            &EpochsMigrated {
                from: 64,
                to: 100,
                remaining: 0,
            }
        ));

        f.env.as_contract(&f.treasury_id, || {
            let inst = &f.env.storage().instance();
            assert_eq!(inst.get::<_, bool>(&DataKey::EpochsMigrated), Some(true));
            assert!(inst.get::<_, u64>(&DataKey::EpochMigrationCursor).is_none());
            for id in 0..100u64 {
                assert!(inst.get::<_, Epoch>(&DataKey::Epoch(id)).is_none());
            }
        });
        assert_eq!(
            f.treasury.epoch(&42).map(|e| (e.id, e.closed)),
            Some((42, true))
        );
        // Post-migration calls are no-ops.
        assert_eq!(f.treasury.migrate_epochs(&64), 0);
    }

    // ----- epoch-priced entry/exit (#489, ADR 0005) -------------------------

    /// Closes `n` epochs back to back, one `EPOCH_SECS` apart: a request made
    /// in epoch `E` targets `E + 1`, whose record only exists after the first
    /// close and only closes with the second.
    /// Clears `who`'s holding-period record so a pre-#489 test can withdraw
    /// right after minting instead of advancing two epochs; the hold itself
    /// is covered by
    /// `holding_period_locks_the_mint_epoch_and_the_next_one`.
    fn clear_holding(f: &Fixture, who: &Address) {
        f.env.as_contract(&f.treasury_id, || {
            f.env
                .storage()
                .persistent()
                .remove(&DataKey::LastMintEpoch(who.clone()));
        });
    }

    fn close_epochs(f: &Fixture, n: u64) {
        for _ in 0..n {
            let now = f.env.ledger().timestamp();
            f.env.ledger().set_timestamp(now + EPOCH_SECS);
            f.treasury.close_epoch();
        }
    }

    #[test]
    fn request_deposit_escrows_collateral_and_keeps_nav_flat() {
        let f = vault_fixture();
        let alice = depositor(&f, 150 * USDC);
        f.treasury.deposit(&alice, &(100 * USDC));
        let nav = f.treasury.nav();
        let alice_before = balance(&f, &alice);
        let vault_before = balance(&f, &f.treasury_id);

        assert_eq!(f.treasury.request_deposit(&alice, &(50 * USDC)), 1);
        assert!(has_event(
            &f,
            &DepositRequested {
                owner: alice.clone(),
                amount: 50 * USDC,
                epoch: 1,
            }
        ));
        assert_eq!(balance(&f, &alice), alice_before - 50 * USDC);
        assert_eq!(balance(&f, &f.treasury_id), vault_before + 50 * USDC);
        // The collateral is escrowed, not owned yet: NAV must not move.
        assert_eq!(f.treasury.nav(), nav);
        assert_eq!(
            f.treasury.pending_deposit(&alice),
            Some(PendingDeposit {
                owner: alice.clone(),
                amount: 50 * USDC,
                epoch: 1,
            })
        );
    }

    #[test]
    fn request_deposit_merges_in_epoch_and_refuses_to_straddle() {
        let f = vault_fixture();
        let alice = depositor(&f, 200 * USDC);
        assert_eq!(f.treasury.request_deposit(&alice, &(50 * USDC)), 1);
        assert_eq!(f.treasury.request_deposit(&alice, &(30 * USDC)), 1);
        assert_eq!(
            f.treasury.pending_deposit(&alice),
            Some(PendingDeposit {
                owner: alice.clone(),
                amount: 80 * USDC,
                epoch: 1,
            })
        );

        // The target epoch has closed but the deposit never settled: a new
        // request would straddle the priced epoch (#489).
        close_epochs(&f, 2);
        assert_eq!(
            f.treasury.try_request_deposit(&alice, &(10 * USDC)),
            Err(Ok(Error::PendingNotSettled))
        );
        assert_eq!(
            f.treasury.pending_deposit(&alice),
            Some(PendingDeposit {
                owner: alice.clone(),
                amount: 80 * USDC,
                epoch: 1,
            })
        );
    }

    #[test]
    fn settle_deposit_waits_for_the_target_epoch_and_prices_at_the_snapshot() {
        let f = vault_fixture();
        let alice = depositor(&f, 150 * USDC);
        f.treasury.deposit(&alice, &(100 * USDC));
        assert_eq!(f.treasury.request_deposit(&alice, &(50 * USDC)), 1);

        // The first close opens epoch 1 but does not price it yet.
        close_epochs(&f, 1);
        assert_eq!(
            f.treasury.try_settle_deposit(&alice),
            Err(Ok(Error::EpochNotClosed))
        );

        close_epochs(&f, 1);
        let epoch = f.treasury.epoch(&1).unwrap();
        let expected = shares_for_deposit(50 * USDC, epoch.nav, epoch.supply).unwrap();
        let shares = f.treasury.settle_deposit(&alice);
        assert!(has_event(
            &f,
            &DepositSettled {
                owner: alice.clone(),
                amount: 50 * USDC,
                shares,
                nav: epoch.nav,
                epoch: 1,
            }
        ));
        assert_eq!(shares, expected);
        assert_eq!(f.treasury.pending_deposit(&alice), None);
        // The escrow became shares, so the whole balance counts again.
        assert_eq!(f.treasury.nav(), 150 * USDC);
    }

    #[test]
    fn settle_deposit_pays_the_same_price_regardless_of_order() {
        let f = vault_fixture();
        let alice = depositor(&f, 150 * USDC);
        let bob = depositor(&f, 100 * USDC);
        f.treasury.deposit(&alice, &(100 * USDC));
        assert_eq!(f.treasury.request_deposit(&alice, &(50 * USDC)), 1);
        assert_eq!(f.treasury.request_deposit(&bob, &(100 * USDC)), 1);
        close_epochs(&f, 2);

        let epoch = f.treasury.epoch(&1).unwrap();
        // Bob settles first: Alice's settlement then runs against a live
        // supply that already includes Bob's mint and must still price at
        // the closing snapshot.
        let bob_shares = f.treasury.settle_deposit(&bob);
        let alice_shares = f.treasury.settle_deposit(&alice);
        assert_eq!(
            bob_shares,
            shares_for_deposit(100 * USDC, epoch.nav, epoch.supply).unwrap()
        );
        assert_eq!(
            alice_shares,
            shares_for_deposit(50 * USDC, epoch.nav, epoch.supply).unwrap()
        );
        assert_eq!(f.treasury.pending_deposit(&alice), None);
        assert_eq!(f.treasury.pending_deposit(&bob), None);
    }

    #[test]
    fn request_redeem_escrows_and_full_idle_settles_in_one_payment() {
        let f = vault_fixture();
        let alice = depositor(&f, 100 * USDC);
        f.treasury.deposit(&alice, &(100 * USDC));
        close_epochs(&f, 2);

        let shares = f.treasury.shares_of(&alice);
        let supply = f.treasury.total_shares();
        assert_eq!(f.treasury.request_redeem(&alice, &shares), 3);
        assert!(has_event(
            &f,
            &RedeemRequested {
                owner: alice.clone(),
                shares,
                epoch: 3,
            }
        ));
        assert_eq!(f.treasury.shares_of(&alice), 0);
        // Escrowed shares stay in TotalShares so the snapshot prices them.
        assert_eq!(f.treasury.total_shares(), supply);
        assert_eq!(
            f.treasury.pending_redeem(&alice),
            Some(PendingRedeem {
                owner: alice.clone(),
                shares,
                epoch: 3,
            })
        );

        close_epochs(&f, 2);
        let epoch = f.treasury.epoch(&3).unwrap();
        let assets = assets_for_shares(shares, epoch.nav, epoch.supply).unwrap();
        let paid = f.treasury.settle_redeem(&alice);
        assert!(has_event(
            &f,
            &RedeemSettled {
                owner: alice.clone(),
                shares,
                assets,
                paid_now: paid,
                ticket_id: 0,
                epoch: 3,
            }
        ));
        // Idle covers the whole payout: no ticket, nothing queued.
        assert_eq!(paid, assets);
        assert_eq!(balance(&f, &alice), assets);
        assert_eq!(f.treasury.total_shares(), supply - shares);
        assert_eq!(f.treasury.queue_reserved(), 0);
        assert_eq!(f.treasury.pending_redeem(&alice), None);
    }

    #[test]
    fn settle_redeem_queues_the_shortfall_until_claim() {
        let (f, alice, _) = deployed_vault();
        close_epochs(&f, 2);

        let shares = f.treasury.shares_of(&alice);
        assert_eq!(f.treasury.request_redeem(&alice, &shares), 3);
        close_epochs(&f, 2);

        let epoch = f.treasury.epoch(&3).unwrap();
        let assets = assets_for_shares(shares, epoch.nav, epoch.supply).unwrap();
        let idle = balance(&f, &f.treasury_id);
        assert!(assets > idle, "queue needs a shortfall: {assets} <= {idle}");

        let paid = f.treasury.settle_redeem(&alice);
        assert!(has_event(
            &f,
            &RedeemSettled {
                owner: alice.clone(),
                shares,
                assets,
                paid_now: paid,
                ticket_id: 1,
                epoch: 3,
            }
        ));
        assert_eq!(paid, idle);
        assert_eq!(f.treasury.queue_reserved(), assets - paid);
        assert_eq!(
            f.treasury.withdraw_ticket(&1),
            Some(WithdrawTicket {
                owner: alice.clone(),
                remaining: assets - paid,
                created_at: 1_000 + 4 * EPOCH_SECS,
            })
        );
        assert_queue_consistent(&f);

        // Collateral arrives later; the permissionless claim pays the ticket.
        let giver = sponsor(&f, assets - paid);
        donate(&f, &giver, assets - paid);
        assert_eq!(f.treasury.claim_withdraw(&1), assets - paid);
        assert_eq!(f.treasury.withdraw_ticket(&1), None);
        assert_eq!(f.treasury.queue_reserved(), 0);
        assert_eq!(balance(&f, &alice), assets);
        assert_queue_consistent(&f);
    }

    #[test]
    fn holding_period_locks_the_mint_epoch_and_the_next_one() {
        let f = vault_fixture();
        let alice = depositor(&f, 100 * USDC);
        f.treasury.deposit(&alice, &(100 * USDC));
        let shares = f.treasury.shares_of(&alice);

        // Minted in epoch 0: locked in epochs 0 and 1, open from epoch 2.
        assert_eq!(
            f.treasury.try_request_redeem(&alice, &shares),
            Err(Ok(Error::HoldingPeriod))
        );
        close_epochs(&f, 1);
        assert_eq!(
            f.treasury.try_request_redeem(&alice, &shares),
            Err(Ok(Error::HoldingPeriod))
        );
        close_epochs(&f, 1);
        assert_eq!(f.treasury.request_redeem(&alice, &shares), 3);
    }

    #[test]
    fn transfer_shares_carries_the_holding_period() {
        let f = vault_fixture();
        let alice = depositor(&f, 100 * USDC);
        f.treasury.deposit(&alice, &(100 * USDC));
        let bob = Address::generate(&f.env);
        let shares = f.treasury.shares_of(&alice);
        f.treasury.transfer_shares(&alice, &bob, &shares);
        assert_eq!(f.treasury.shares_of(&bob), shares);

        // Bob never minted, but the shares carry Alice's holding period.
        close_epochs(&f, 1);
        assert_eq!(
            f.treasury.try_request_redeem(&bob, &shares),
            Err(Ok(Error::HoldingPeriod))
        );
        close_epochs(&f, 1);
        assert_eq!(f.treasury.request_redeem(&bob, &shares), 3);
    }

    #[test]
    fn cancel_deposit_refunds_before_pricing_and_while_paused() {
        // Before the target epoch is priced the escrow is refundable outright.
        let f = vault_fixture();
        let alice = depositor(&f, 100 * USDC);
        assert_eq!(f.treasury.request_deposit(&alice, &(50 * USDC)), 1);
        close_epochs(&f, 1); // opens epoch 1; nothing priced yet
        assert_eq!(f.treasury.cancel_deposit(&alice), 50 * USDC);
        assert!(has_event(
            &f,
            &DepositCancelled {
                owner: alice.clone(),
                amount: 50 * USDC,
                epoch: 1,
            }
        ));
        assert_eq!(f.treasury.pending_deposit(&alice), None);
        assert_eq!(balance(&f, &alice), 100 * USDC);

        // Once priced the refund closes, except while paused.
        let g = vault_fixture();
        let bob = depositor(&g, 100 * USDC);
        assert_eq!(g.treasury.request_deposit(&bob, &(50 * USDC)), 1);
        close_epochs(&g, 2);
        assert_eq!(
            g.treasury.try_cancel_deposit(&bob),
            Err(Ok(Error::EpochNotClosed))
        );
        g.treasury.set_paused(&true);
        assert_eq!(g.treasury.cancel_deposit(&bob), 50 * USDC);
        assert!(has_event(
            &g,
            &DepositCancelled {
                owner: bob.clone(),
                amount: 50 * USDC,
                epoch: 1,
            }
        ));
        assert_eq!(balance(&g, &bob), 100 * USDC);
    }

    #[test]
    fn cancel_redeem_returns_escrowed_shares_only_while_paused() {
        let f = vault_fixture();
        let alice = depositor(&f, 100 * USDC);
        f.treasury.deposit(&alice, &(100 * USDC));
        close_epochs(&f, 2);
        let shares = f.treasury.shares_of(&alice);
        let supply = f.treasury.total_shares();
        assert_eq!(f.treasury.request_redeem(&alice, &shares), 3);

        assert_eq!(
            f.treasury.try_cancel_redeem(&alice),
            Err(Ok(Error::NotPaused))
        );
        f.treasury.set_paused(&true);
        assert_eq!(f.treasury.cancel_redeem(&alice), shares);
        assert!(has_event(
            &f,
            &RedeemCancelled {
                owner: alice.clone(),
                shares,
                epoch: 3,
            }
        ));
        assert_eq!(f.treasury.shares_of(&alice), shares);
        assert_eq!(f.treasury.pending_redeem(&alice), None);
        // The shares never left TotalShares, so returning them changes nothing.
        assert_eq!(f.treasury.total_shares(), supply);
    }

    #[test]
    fn close_epoch_refuses_stale_marks() {
        let f = vault_fixture();
        // One live LP mark past the age window: the snapshot must not be
        // taken from stale marks (#489).
        f.env.as_contract(&f.treasury_id, || {
            f.env.storage().instance().set(&DataKey::StaleLpCount, &1u32);
            f.env
                .storage()
                .instance()
                .set(&DataKey::OldestLpRefresh, &0u32);
            f.env
                .storage()
                .instance()
                .set(&DataKey::MaxMarkAgeLedgers, &0u32);
        });
        f.env.ledger().set_sequence_number(1);
        f.env.ledger().set_timestamp(1_000 + EPOCH_SECS);
        assert_eq!(f.treasury.try_close_epoch(), Err(Ok(Error::StaleMarks)));
    }

    #[test]
    fn enable_epoch_pricing_retires_the_spot_paths() {
        let f = vault_fixture();
        let alice = depositor(&f, 150 * USDC);
        f.treasury.deposit(&alice, &(100 * USDC));

        f.treasury.enable_epoch_pricing();
        assert_eq!(
            f.treasury.try_deposit(&alice, &(50 * USDC)),
            Err(Ok(Error::EpochPricingActive))
        );
        assert_eq!(
            f.treasury.try_request_withdraw(&alice, &1),
            Err(Ok(Error::EpochPricingActive))
        );
        // The epoch path keeps working.
        assert_eq!(f.treasury.request_deposit(&alice, &(50 * USDC)), 1);
    }
}

/// #504 / #505: each registry trace-consumption failure maps to a distinct
/// treasury error, so operators and agents can tell why a trade was refused.
#[cfg(test)]
mod trace_error_map_tests {
    extern crate std;

    use super::*;

    fn map(code: u32) -> Error {
        Treasury::map_registry_trace_error(soroban_sdk::Error::from_contract_error(code))
    }

    #[test]
    fn registry_trace_errors_map_to_distinct_treasury_errors() {
        assert_eq!(map(3010), Error::TraceConsumed);
        assert_eq!(map(3032), Error::TraceFlagged);
        assert_eq!(map(3028), Error::TraceAgentInactive);
        assert_eq!(map(3061), Error::TraceAgentRevoked);
        assert_eq!(map(3062), Error::TraceKeyCompromised);
        assert_eq!(map(3063), Error::TraceRevealPenalty);
        assert_eq!(map(3064), Error::TraceStale);
        // #502: `consume_trace_for`'s own failures.
        assert_eq!(map(3033), Error::TraceStale);
        assert_eq!(map(3034), Error::TraceDecisionMismatch);
        assert_eq!(map(3035), Error::TraceAgentMismatch);
        assert_eq!(map(3036), Error::TraceMismatch);
        assert_eq!(map(3005), Error::TraceMismatch);
        // Wiring problems: not a registered consumer, an unknown code, or a
        // host error, never a statement about the trace.
        assert_eq!(map(3002), Error::TraceRegistryCallFailed);
        assert_eq!(map(3999), Error::TraceRegistryCallFailed);
        // The pre-ADR-0006 code the old mapping compared against means nothing.
        assert_eq!(map(10), Error::TraceRegistryCallFailed);
        let host = soroban_sdk::Error::from_type_and_code(
            soroban_sdk::xdr::ScErrorType::Context,
            soroban_sdk::xdr::ScErrorCode::InvalidAction,
        );
        assert_eq!(
            Treasury::map_registry_trace_error(host),
            Error::TraceRegistryCallFailed
        );
    }

    /// Pins the decision-hash preimage to `docs/vectors/decision-v1.json`
    /// (#502). The router (`decision_hash` in contracts/router) and
    /// `agents/core/trace.ts` check the same file, so a preimage change on
    /// any side fails CI. Keep these cases in sync with that file.
    #[test]
    fn decision_hash_matches_golden_vectors() {
        let env = Env::default();
        let hex = |b: &BytesN<32>| {
            b.to_array()
                .iter()
                .map(|x| std::format!("{x:02x}"))
                .collect::<std::string::String>()
        };
        let o = |tag: u32| if tag == 0 { Outcome::Yes } else { Outcome::No };
        // (name, market_id, action_tag, outcome_tag, amount, bound, limit, deadline, hash)
        type Case = (&'static str, u64, u32, u32, i128, i128, u32, u64, &'static str);
        let cases: [Case; 5] = [
            ("buy_yes", 7, 2, 0, 1000, 900, 6000, 100,
             "715c6f5e16d59a6567df9f666a3ee93237a36b4d86baa8a04e927b32f93f392d"),
            ("sell_no", 7, 3, 1, 900, 1000, 4000, 100,
             "46729b70575b48c7910a7dfbe68620f7aac6f123d2550ee9fa4a7338881a3311"),
            ("buy_no_negative_bound", 42, 2, 1, 5_000_000, -1, 0, 1_700_000_000,
             DECISION_VECTOR_NEG),
            ("sell_yes_extremes", u64::MAX, 3, 0, i128::MAX, i128::MIN, u32::MAX, u64::MAX,
             DECISION_VECTOR_EXTREME),
            ("create_market", 9, 4, 0, 100, 0, 5000, 200, DECISION_VECTOR_CREATE),
        ];
        for (name, market_id, tag, outcome, amount, bound, limit, deadline, want) in cases {
            let got = match tag {
                2 => Treasury::decision_hash_buy(
                    &env, market_id, &o(outcome), amount, bound, limit, deadline,
                ),
                3 => Treasury::decision_hash_sell(
                    &env, market_id, &o(outcome), amount, bound, limit, deadline,
                ),
                _ => decision_hash_tagged(&env, market_id, tag, outcome, amount, bound, limit, deadline),
            };
            assert_eq!(hex(&got), want, "vector {name}");
        }
    }

    /// The generic preimage, for tags the treasury has no entrypoint for
    /// (`create_market` = 4). Built independently of the contract helpers.
    #[allow(clippy::too_many_arguments)]
    fn decision_hash_tagged(
        env: &Env,
        market_id: u64,
        tag: u32,
        outcome: u32,
        amount: i128,
        bound: i128,
        limit: u32,
        deadline: u64,
    ) -> BytesN<32> {
        let mut pre = Bytes::from_slice(env, DECISION_DOMAIN);
        pre.append(&Bytes::from_slice(env, &market_id.to_be_bytes()));
        pre.append(&Bytes::from_slice(env, &tag.to_be_bytes()));
        pre.append(&Bytes::from_slice(env, &outcome.to_be_bytes()));
        pre.append(&Bytes::from_slice(env, &amount.to_be_bytes()));
        pre.append(&Bytes::from_slice(env, &bound.to_be_bytes()));
        pre.append(&Bytes::from_slice(env, &limit.to_be_bytes()));
        pre.append(&Bytes::from_slice(env, &deadline.to_be_bytes()));
        env.crypto().sha256(&pre).into()
    }

    const DECISION_VECTOR_NEG: &str =
        "5b76cdd00919bab95dc84c9692124906ed898e2fdfeb36795dc3728d259d8a6c";
    const DECISION_VECTOR_EXTREME: &str =
        "4f26f1e36f5f8ad0c3a51f2623e019c5a506acfc580c963bc7a4b19c5890a94b";
    const DECISION_VECTOR_CREATE: &str =
        "601109832edae987248fc7249f1c367f809f4b6153db87a7f46325b5b9dc3db8";

    #[test]
    fn new_trace_error_codes_are_pinned() {
        assert_eq!(Error::TraceAgentInactive as u32, 2130);
        assert_eq!(Error::TraceAgentRevoked as u32, 2131);
        assert_eq!(Error::TraceKeyCompromised as u32, 2132);
        assert_eq!(Error::TraceRevealPenalty as u32, 2133);
    }
}

/// #501: every exported function is classified against the mode table, and
/// the classification matches the code. A new entrypoint without a row here,
/// or a row whose function does not gate on its `Op`, fails this test.
#[cfg(test)]
mod entrypoint_ops_tests {
    extern crate std;

    use super::Op;
    use std::{collections::BTreeSet, format, string::String, vec::Vec};

    /// `None`: admin configuration, views, migration plumbing and share
    /// transfers, which the mode table does not gate (ADR 0005).
    /// `exit_to_successor` is deliberately ungated: it only swaps shares for
    /// successor shares. `execute_op` and `rebalance_yield` reach the
    /// `YieldAllocate` gate through `supply_to_yield`.
    const ENTRYPOINT_OPS: &[(&str, Option<Op>)] = &[
        ("deposit", Some(Op::Deposit)),
        ("request_deposit", Some(Op::Deposit)),
        ("request_withdraw", Some(Op::RequestWithdraw)),
        ("cancel_withdraw", Some(Op::RequestWithdraw)),
        ("request_redeem", Some(Op::RequestWithdraw)),
        ("claim_withdraw", Some(Op::ClaimWithdraw)),
        ("settle_deposit", Some(Op::ClaimWithdraw)),
        ("settle_redeem", Some(Op::ClaimWithdraw)),
        ("emergency_withdraw", Some(Op::EmergencyWithdraw)),
        ("agent_create_market", Some(Op::AgentOpen)),
        ("agent_create_market_and_reveal", Some(Op::AgentOpen)),
        ("agent_create_market_reveal_v2", Some(Op::AgentOpen)),
        ("fund_data_spend", Some(Op::AgentOpen)),
        ("agent_buy", Some(Op::AgentOpen)),
        ("agent_buy_v2", Some(Op::AgentOpen)),
        ("agent_buy_traced", Some(Op::AgentOpen)),
        ("agent_sell", Some(Op::AgentReduce)),
        ("agent_sell_v2", Some(Op::AgentReduce)),
        ("agent_sell_traced", Some(Op::AgentReduce)),
        ("close_trade", Some(Op::AgentReduce)),
        ("redeem", Some(Op::AgentSettle)),
        ("claim_pool_remainder", Some(Op::AgentSettle)),
        ("legacy_redeem", Some(Op::AgentSettle)),
        ("legacy_claim_pool_remainder", Some(Op::AgentSettle)),
        ("redeem_many", Some(Op::AgentSettle)),
        ("claim_pool_remainders", Some(Op::AgentSettle)),
        ("agent_claim_lp_fees", Some(Op::AgentSettle)),
        ("settle_market", Some(Op::PermissionlessSettle)),
        ("settle_market_on", Some(Op::PermissionlessSettle)),
        ("realize", Some(Op::PermissionlessSettle)),
        ("collect_market_fees", Some(Op::PermissionlessSettle)),
        ("recall_from_yield", Some(Op::YieldRecall)),
        ("migrate_markets", Some(Op::Migrate)),
        // ----- not gated -----
        ("__constructor", None),
        ("accept_admin", None),
        ("accept_market_core_role", None),
        ("accept_predecessor", None),
        ("acknowledge_drawdown", None),
        ("admin", None),
        ("agent_at", None),
        ("agent_count", None),
        ("agent_daily_usage", None),
        ("agent_halt", None),
        ("allowed", None),
        ("assets_of", None),
        ("audit_mark", None),
        ("available_capital", None),
        ("begin_migration", None),
        ("cancel_admin_transfer", None),
        ("cancel_agent", None),
        ("cancel_config", None),
        ("cancel_data_budget", None),
        ("cancel_deposit", None),
        ("cancel_liquidity_policy", None),
        ("cancel_max_mark_age", None),
        ("cancel_migration", None),
        ("cancel_op", None),
        ("cancel_price_policy", None),
        ("cancel_redeem", None),
        ("cancel_trace_policy", None),
        ("capital_breakdown", None),
        ("clear_impairment", None),
        ("close_epoch", None),
        ("config_delay", None),
        ("core_accounting_initialized", None),
        ("core_status", None),
        ("creation_usage", None),
        ("daily_headroom", None),
        ("daily_usage", None),
        ("daily_usage_detail", None),
        ("data_budget", None),
        ("data_spend_usage", None),
        ("declare_emergency", None),
        ("disable_yield", None),
        ("drawdown_status", None),
        ("enable_epoch_pricing", None),
        ("end_emergency", None),
        ("epoch", None),
        ("epoch_migration_status", None),
        ("estimated_unlock", None),
        ("execute_agent", None),
        ("execute_config", None),
        ("execute_data_budget", None),
        ("execute_liquidity_policy", None),
        ("execute_max_mark_age", None),
        ("execute_op", None),
        ("execute_price_policy", None),
        ("execute_trace_policy", None),
        ("exit_to_successor", None),
        ("get_agent", None),
        ("get_config", None),
        ("get_creation_policy", None),
        ("get_global", None),
        ("get_net_cap", None),
        ("get_price_policy", None),
        ("init_core_accounting", None),
        ("known_cores", None),
        ("liquid_capital", None),
        ("liquidity_policy", None),
        ("market_core", None),
        ("market_pnl", None),
        ("market_pnl_on", None),
        ("market_valuation", None),
        ("max_batch", None),
        ("max_mark_age_ledgers", None),
        ("migrate_epochs", None),
        ("migrate_idle", None),
        ("migrate_marks", None),
        ("migration_carried", None),
        ("migration_state", None),
        ("migration_version", None),
        ("mode", None),
        ("mode_state", None),
        ("nav", None),
        ("nav_detail", None),
        ("net_exposure", None),
        ("net_position", None),
        ("open_market_at", None),
        ("open_market_count", None),
        ("pause", None),
        ("pending_admin", None),
        ("pending_agent", None),
        ("pending_config", None),
        ("pending_deposit", None),
        ("pending_max_mark_age", None),
        ("pending_op", None),
        ("pending_price_policy", None),
        ("pending_redeem", None),
        ("predecessor", None),
        ("propose_admin", None),
        ("propose_config", None),
        ("propose_op", None),
        ("propose_trace_policy", None),
        ("protocol_windfall", None),
        ("queue_bounds", None),
        ("queue_page", None),
        ("queue_position", None),
        ("queue_reserved", None),
        ("realized", None),
        ("realized_on", None),
        ("rebalance_yield", None),
        ("receive_collateral", None),
        ("receive_migration", None),
        ("reclaim_agent_slot", None),
        ("refresh_mark", None),
        ("remove_agent", None),
        ("resume_agents", None),
        ("retire_core", None),
        ("set_agent", None),
        ("set_config_delay", None),
        ("set_creation_policy", None),
        ("set_data_budget", None),
        ("set_data_global_cap", None),
        ("set_liquidity_policy", None),
        ("set_max_mark_age", None),
        ("set_paused", None),
        ("set_price_policy", None),
        ("shares_of", None),
        ("sweep_closed_markets", None),
        ("sweep_retired", None),
        ("total_shares", None),
        ("trace_policy", None),
        ("trace_registry", None),
        ("transfer_shares", None),
        ("transfer_ticket", None),
        ("unattributed_net", None),
        ("unpause", None),
        ("venue_health", None),
        ("window_pnl", None),
        ("withdraw_ticket", None),
    ];

    const INTERFACE: &str = include_str!("../../../packages/bindings/treasury/interface.json");
    const SOURCE: &str = include_str!("lib.rs");

    /// Function names under the interface's top-level `"functions"` object.
    fn exported() -> BTreeSet<String> {
        let mut out = BTreeSet::new();
        let mut inside = false;
        for line in INTERFACE.lines() {
            if line == "  \"functions\": {" {
                inside = true;
            } else if inside && line.starts_with("  }") {
                break;
            } else if inside && line.starts_with("    \"") && line.ends_with("\": {") {
                out.insert(String::from(&line[5..line.len() - 4]));
            }
        }
        out
    }

    /// Body of `pub fn name(` in this file, up to its closing brace at four
    /// spaces of indentation.
    fn body(name: &str) -> &'static str {
        let head = format!("\n    pub fn {name}(");
        let start = SOURCE
            .find(head.as_str())
            .unwrap_or_else(|| panic!("no `pub fn {name}` in lib.rs"));
        let rest = &SOURCE[start + 1..];
        let end = rest.find("\n    }\n").expect("function end");
        &rest[..end]
    }

    #[test]
    fn every_exported_function_is_classified() {
        let exported = exported();
        assert!(exported.len() > 100, "interface.json parse found {}", exported.len());
        let classified: BTreeSet<String> =
            ENTRYPOINT_OPS.iter().map(|(n, _)| String::from(*n)).collect();
        assert_eq!(classified.len(), ENTRYPOINT_OPS.len(), "duplicate row");
        let missing: Vec<_> = exported.difference(&classified).collect();
        let extra: Vec<_> = classified.difference(&exported).collect();
        assert!(missing.is_empty(), "exported but unclassified: {missing:?}");
        assert!(extra.is_empty(), "classified but not exported: {extra:?}");
    }

    #[test]
    fn classification_matches_the_gates_in_the_code() {
        for (name, op) in ENTRYPOINT_OPS {
            if *name == "__constructor" {
                continue;
            }
            let b = body(name);
            match op {
                Some(op) => {
                    let direct = format!("gate(&env, Op::{op:?})");
                    let via = match op {
                        Op::AgentOpen => "Self::do_agent_buy(",
                        Op::AgentReduce => "Self::do_agent_sell(",
                        _ => "\u{0}",
                    };
                    assert!(
                        b.contains(direct.as_str()) || b.contains(via),
                        "{name} is classified {op:?} but does not gate on it"
                    );
                }
                None => assert!(
                    !b.contains("Self::gate("),
                    "{name} gates but is classified as ungated"
                ),
            }
        }
    }
}
