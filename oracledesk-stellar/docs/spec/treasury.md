# OracleDesk Protocol Specification — treasury Contract

This document specifies the treasury contract, which manages agent risk limits and delegated market creation.

## Constants

| Constant | Value | Notes |
|----------|-------|-------|
| `DAY_SECONDS` | 86400 | Rolling window for daily usage cap. |
| `DAY_IN_LEDGERS` | 17280 | Approximately 24 hours / 5-second slot. |
| `BUMP_EXPOSURE_ENTRY` | 2592000 | TTL bump for exposure ledger (30 days). |
| `OP_EXPIRY_SECS` | 604800 | A pending admin op lapses this long after `executable_at` (#500). |

## Instance Storage

| Key | Type | Notes |
|-----|------|-------|
| `I[Admin]` | `Address` | Admin address. |
| `I[Collateral]` | `Address` | The SEP-41 token (usually USDC). |
| `I[MarketCore]` | `Address` | The market-core contract. |
| `I[Resolver]` | `Address` | The resolver contract. |
| `I[TreasuryBalance]` | `i128` | Current balance in collateral. |
| `I[CurrentEpoch]` | `u64` | Epoch `close_epoch` closes next. |
| `I[EpochMigrationCursor]` | `u64` | Next epoch id that may still live in instance storage; removed once the migration finishes. |
| `I[EpochsMigrated]` | `bool` | Set when every `Epoch(n)` record has been moved to persistent storage. |
| `I[PendingOp(kind)]` | `PendingAdminOp` | At most one pending delayed admin op per `AdminOp::kind` (0..=4) (#500). |
| `I[OpNonce]` | `u64` | Last nonce handed out by `propose_op`. |
| `I[PendingOpVenue]` | `Address` | Yield pool a pending `AllocateToYield` is bound to. |

---

## Persistent Storage (Risk Config per Agent)

| Key | Type | Notes |
|-----|------|-------|
| `P[RiskConfig(agent)]` | `RiskConfig` | Agent's caps and state. |
| `P[Exposure(agent, market_id)]` | `i128` | Cumulative exposure for this agent in this market. |
| `P[DailyUsageTimestamp(agent)]` | `u64` | Ledger timestamp of last daily reset. |
| `P[DailyUsageAmount(agent)]` | `i128` | Current daily usage sum. |
| `P[Epoch(id)]` | `Epoch` | Per-epoch NAV/supply snapshot (`id`, `starts_at`, `nav`, `supply`, `closed`). Written by `close_epoch`, read by `epoch(id)` and the settlement readers; extended while it still has pending claims. |

**RiskConfig struct:**

```rust
pub struct RiskConfig {
    pub max_daily: i128,      // Max capital deployed in 24-hour window
    pub max_market: i128,     // Max exposure per market
    pub max_trade: i128,      // Largest single buy/trade cap
}
```

---

## Entrypoints

### `deposit`

Deposits collateral into the treasury.

**TR-DEPOSIT-AUTH-1** `auth(depositor)`.

**TR-DEPOSIT-PRE-1** `amount > 0` else `InvalidAmount(1)`.

**TR-DEPOSIT-POST-1** `collateral.transfer(depositor, treasury, amount)` executed.
**TR-DEPOSIT-POST-2** `I[TreasuryBalance]` += `amount`.

**TR-DEPOSIT-EVT-1** `Deposited { depositor, amount }`.

**NOTES** Since #489 (`enable_epoch_pricing`), `deposit` returns
`EpochPricingActive(118)` before any other check; the epoch path below is the
replacement.

---

### `request_deposit` (New, Issue #489)

Queues collateral for an epoch-priced mint (ADR 0005). The tokens move in
now; shares are minted later at the closing snapshot of the target epoch.

**TR-REQUEST_DEPOSIT-AUTH-1** `auth(from)`.

**TR-REQUEST_DEPOSIT-PRE-1** Migration not in progress; not paused
(`Paused(10)`).

**TR-REQUEST_DEPOSIT-PRE-2** `amount > 0` else `InvalidAmount(1)`;
`amount >= MIN_DEPOSIT` else `DepositTooSmall(20)`.

**TR-REQUEST_DEPOSIT-PRE-3** No existing `P[PendingDeposit(from)]` with
`amount > 0` targeting another epoch, else `PendingNotSettled(117)` (settle
or cancel it first).

**TR-REQUEST_DEPOSIT-POST-1** `collateral.transfer(from, treasury, amount)`
executed.

**TR-REQUEST_DEPOSIT-POST-2** `P[PendingDeposit(from)]` merged (or created)
for epoch `I[CurrentEpoch] + 1` — the next `close_epoch` that opens it plus
its own close, i.e. at least one full epoch away.

**TR-REQUEST_DEPOSIT-POST-3** `I[PendingDepositTotal]` += `amount`;
`compute_nav` subtracts it until settlement, so the escrow never moves NAV.

**TR-REQUEST_DEPOSIT-POST-4** Returns the target epoch.

**TR-REQUEST_DEPOSIT-EVT-1** `DepositRequested { owner, amount, epoch }`.

---

### `request_redeem` (New, Issue #489)

Moves shares into escrow for an epoch-priced payout.

**TR-REQUEST_REDEEM-AUTH-1** `auth(owner)`.

**TR-REQUEST_REDEEM-PRE-1** `shares > 0` else `InvalidAmount(1)`.

**TR-REQUEST_REDEEM-PRE-2** Holding period: `P[LastMintEpoch(owner)]`, when
present, stores the minting epoch plus one; the request fails with
`HoldingPeriod(104)` while `I[CurrentEpoch] <= stored` — i.e. in the minting
epoch and the one immediately after it (minted in epoch `E`, redeemable from
`E + 2`). `transfer_shares` writes `max(from, to)` to the recipient, so the
period survives transfers; pre-#489 entries stored the raw epoch and read one
epoch more lenient.

**TR-REQUEST_REDEEM-PRE-3** `P[Shares(owner)] >= shares` else
`InsufficientShares(21)`.

**TR-REQUEST_REDEEM-PRE-4** No existing `P[PendingRedeem(owner)]` with
`shares > 0` targeting another epoch, else `PendingNotSettled(117)`.

**TR-REQUEST_REDEEM-POST-1** `P[Shares(owner)]` -= `shares`;
`I[TotalShares]` unchanged (the snapshot must price the escrow with everyone
else).

**TR-REQUEST_REDEEM-POST-2** `P[PendingRedeem(owner)]` merged for epoch
`I[CurrentEpoch] + 1`. Returns the target epoch.

**TR-REQUEST_REDEEM-EVT-1** `RedeemRequested { owner, shares, epoch }`.

---

### `settle_deposit` (Changed, Issue #489)

Mints a pending deposit at its epoch's closing snapshot. Permissionless.

**TR-SETTLE_DEPOSIT-PRE-1** `P[PendingDeposit(owner)]` exists else
`EpochNotClosed(106)`.

**TR-SETTLE_DEPOSIT-PRE-2** `I[Epoch(p.epoch)]` exists and `closed`, else
`EpochNotClosed(106)`.

**TR-SETTLE_DEPOSIT-POST-1** Mints `shares_for_deposit(p.amount,
epoch.nav, epoch.supply)` — the snapshot pair, so every deposit queued for
that epoch gets the same price regardless of settlement order — and credits
it to `owner` (the first-ever mint withholds `VIRTUAL_SHARES` dead shares).

**TR-SETTLE_DEPOSIT-POST-2** `P[LastMintEpoch(owner)]` =
`I[CurrentEpoch] + 1`; pending record removed;
`I[PendingDepositTotal]` -= `p.amount`.

**TR-SETTLE_DEPOSIT-POST-3** Returns the shares credited.

**TR-SETTLE_DEPOSIT-EVT-1** `DepositSettled { owner, amount, shares, nav,
epoch }`.

---

### `settle_redeem` (Changed, Issue #489)

Pays a pending redeem at its epoch's closing snapshot. Permissionless.

**TR-SETTLE_REDEEM-PRE-1** `P[PendingRedeem(owner)]` exists else
`EpochNotClosed(106)`.

**TR-SETTLE_REDEEM-PRE-2** `I[Epoch(p.epoch)]` exists and `closed`, else
`EpochNotClosed(106)`.

**TR-SETTLE_REDEEM-POST-1** `assets = assets_for_shares(p.shares,
epoch.nav, epoch.supply)` at the snapshot pair.

**TR-SETTLE_REDEEM-POST-2** The escrowed shares leave `I[TotalShares]`
(they are already out of `P[Shares(owner)]`; they are never burned twice).

**TR-SETTLE_REDEEM-POST-3** Pays `min(assets, idle - I[QueueReserved])` now;
any remainder becomes a normal `WithdrawTicket` and raises
`I[QueueReserved]` (shared `pay_or_queue` with `request_withdraw`).

**TR-SETTLE_REDEEM-POST-4** Returns `paid_now`.

**TR-SETTLE_REDEEM-EVT-1** `RedeemSettled { owner, shares, assets, paid_now,
ticket_id, epoch }` (`ticket_id = 0` when nothing was queued).

---

### `cancel_deposit` (New, Issue #489)

Refunds a pending deposit before it became shares.

**TR-CANCEL_DEPOSIT-AUTH-1** `auth(owner)`.

**TR-CANCEL_DEPOSIT-PRE-1** `P[PendingDeposit(owner)]` exists and
`I[Epoch(p.epoch)]` exists, else `EpochNotClosed(106)` (the target epoch's
record is created by the first `close_epoch`).

**TR-CANCEL_DEPOSIT-PRE-2** `I[Epoch(p.epoch)].closed` implies paused, else
`EpochNotClosed(106)` — a priced deposit is refundable only as an emergency
exit.

**TR-CANCEL_DEPOSIT-POST-1** Pending record removed;
`I[PendingDepositTotal]` -= `p.amount`;
`collateral.transfer(treasury, owner, p.amount)` executed. Returns the
refunded amount.

**TR-CANCEL_DEPOSIT-EVT-1** `DepositCancelled { owner, amount, epoch }`.

---

### `cancel_redeem` (New, Issue #489)

Returns a pending redeem's escrowed shares to the owner.

**TR-CANCEL_REDEEM-AUTH-1** `auth(owner)`.

**TR-CANCEL_REDEEM-PRE-1** The vault is paused (emergency is a sub-state of
paused), else `NotPaused(28)`.

**TR-CANCEL_REDEEM-PRE-2** `P[PendingRedeem(owner)]` exists else
`EpochNotClosed(106)`.

**TR-CANCEL_REDEEM-POST-1** Pending record removed; `p.shares` credited back
to `P[Shares(owner)]`; `I[TotalShares]` unchanged. Returns the shares.

**TR-CANCEL_REDEEM-EVT-1** `RedeemCancelled { owner, shares, epoch }`.

---

### `enable_epoch_pricing` (New, Issue #489)

Retires the spot-priced `deposit` / `request_withdraw` paths.

**TR-ENABLE_EPOCH_PRICING-AUTH-1** `auth(admin)`.

**TR-ENABLE_EPOCH_PRICING-POST-1** `I[EpochPricing] = true`. Irreversible —
the flag only ever removes a capability.

**TR-ENABLE_EPOCH_PRICING-POST-2** While set, `deposit` and
`request_withdraw` return `EpochPricingActive(118)` as their first check;
only `request_deposit` / `request_redeem` and their epoch settlement move
value.

---

### `close_epoch` (Changed, Issue #489)

Permissionless epoch boundary: snapshots NAV once for the batch.

**TR-CLOSE_EPOCH-PRE-1** `I[Epoch(I[CurrentEpoch])]` exists else
`EpochNotReady(105)`; if it is already closed the call returns its id
unchanged.

**TR-CLOSE_EPOCH-PRE-2** `now >= epoch.starts_at + EPOCH_SECS` else
`EpochNotReady(105)`.

**TR-CLOSE_EPOCH-PRE-3** LP marks fresh (`StaleMarks(75)` otherwise): a
stale mark must not price the whole batch.

**TR-CLOSE_EPOCH-POST-1** `epoch.nav = compute_nav`, `epoch.supply =
I[TotalShares]`, `epoch.closed = true`.

**TR-CLOSE_EPOCH-POST-2** `I[CurrentEpoch]` += 1; a fresh open
`I[Epoch(next)]` is written with `starts_at = now`. Returns the closed id.

---

### `compute_nav` (View, Changed, Issue #489)

**TR-COMPUTE_NAV-POST-1** `nav = idle + holdings + carried + yield -
QueueReserved - PendingDepositTotal`, floored at 0. Pending deposits sit in
`idle` but are excluded until they settle, so a request can never move the
price others transact at.

---

### `withdraw` (Removed, Issue #500)

There is no admin withdraw. No entrypoint transfers collateral to an
admin-chosen address; `set_yield_venue`, `allocate_to_yield`,
`set_drawdown_config` and `reset_pnl_window` are removed too and replaced by
the delayed `AdminOp`s below.

---

### `propose_op(op: AdminOp) -> u64` (New, Issue #500)

`AdminOp` is one of `SetYieldVenue(Address, i128)` (kind 0),
`AllocateToYield(i128)` (1), `SetDrawdownConfig(i128, u32)` (2),
`ResetPnlWindow` (3), `RaiseDataGlobalCap(i128)` (4).

**TR-PROPOSE_OP-AUTH-1** `auth(admin)`.

**TR-PROPOSE_OP-PRE-1** Static checks: venue `max > 0` and allocation `amount > 0` else `InvalidAmount`; drawdown config valid else `InvalidDrawdownConfig`; data cap `>= 0` else `InvalidConfig`.
**TR-PROPOSE_OP-PRE-2** No op of the same kind pending else `ProposalPending`.
**TR-PROPOSE_OP-PRE-3** `AllocateToYield`: a yield venue is configured else `YieldDisabled`; its pool is recorded in `I[PendingOpVenue]`.

**TR-PROPOSE_OP-POST-1** `I[PendingOp(kind)] = { op, proposed_at: now, executable_at: now + config_delay(), expires_at: executable_at + OP_EXPIRY_SECS }`.
**TR-PROPOSE_OP-POST-2** Returns `I[OpNonce] + 1` and stores it.

**TR-PROPOSE_OP-EVT-1** `AdminOpProposed { kind (topic), nonce, op, executable_at }`.

### `execute_op(kind: u32)` (New, Issue #500)

**TR-EXECUTE_OP-AUTH-1** None (permissionless): the admin's authority was exercised at proposal.

**TR-EXECUTE_OP-PRE-1** An op is pending for `kind` else `NoPendingOp`.
**TR-EXECUTE_OP-PRE-2** `now >= executable_at` else `OpNotReady`.

**TR-EXECUTE_OP-POST-1** If `now > expires_at`: the op is cleared, `AdminOpExpired { kind, op }` is published and the call returns `Ok(())` without applying it.
**TR-EXECUTE_OP-POST-2** Otherwise the op is re-validated and applied (see ADR 0005, "Delayed admin ops"): `SetYieldVenue` needs zero yield principal (`VenueHasPrincipal`); `AllocateToYield` needs the recorded venue (`VenueChanged`), `gate(Op::YieldAllocate)` (#501: refused in `Paused`, `Emergency`, `Unwinding`), and `idle - amount >= QueueReserved` (`CapitalReserved`) on top of the usual venue, cap and idle-floor checks; `ResetPnlWindow` is refused while tripped (`DrawdownTripped`); `SetDrawdownConfig` keeps the newest days and any trip; `RaiseDataGlobalCap(0)` removes the ceiling.
**TR-EXECUTE_OP-POST-3** A failed application reverts and leaves the op pending.

**TR-EXECUTE_OP-EVT-1** `AdminOpExecuted { kind (topic), op }`.

### `cancel_op(kind: u32)` (New, Issue #500)

**TR-CANCEL_OP-AUTH-1** `auth(admin)`.
**TR-CANCEL_OP-PRE-1** An op is pending for `kind` else `NoPendingOp`.
**TR-CANCEL_OP-EVT-1** `AdminOpCancelled { kind (topic), op }`.

### `pending_op(kind: u32) -> Option<PendingAdminOp>` (View, New, Issue #500)

### `set_data_global_cap(cap)` (Changed, Issue #500)

**TR-SET_DATA_GLOBAL_CAP-AUTH-1** `auth(admin)`.
**TR-SET_DATA_GLOBAL_CAP-PRE-1** `cap >= 0` else `InvalidConfig`; `cap > 0` and below the current ceiling (any positive cap when none is set) else `PolicyLoosening`. Raising or removing the ceiling is `AdminOp::RaiseDataGlobalCap`.

---

### Operating modes (New, Issue #501)

`ModeState { drawdown_halt, admin_pause_at, admin_pause_reason, emergency_at,
emergency_reason, unwinding_at }` (instance `ModeState`) is the only source of
pause state. The effective `Mode` is derived, never stored, with priority
`Emergency > Paused > AgentsHalted > Unwinding > Normal`. Every state-changing
entrypoint calls `gate(Op)` first, against the table in `mode::allowed` (ADR 0005,
"Operating modes and the gate table"). A refusal maps to `EmergencyMode` (2099) in
`Emergency`, `Paused` (2010) in `Paused`, `DrawdownTripped` (2046) in `AgentsHalted`,
`NotPaused` (2028) for `emergency_withdraw` in `Normal`, and `Paused` otherwise.
`Unwinding` is not reachable yet (#150).

**TR-MODE-MIGRATE-1** An instance without `ModeState` derives it lazily from the
legacy flags: `DrawdownTripped` gives `drawdown_halt`; `AdminPaused`, or `Paused`
without a trip, gives an admin pause with reason `legacy`. Every write starts
from this derived state, so no reason is lost on the first write.

**TR-MODE-MIRROR-1** Every write keeps the legacy mirrors: `Paused` = mode is
`Paused` or `Emergency`; `DrawdownTripped` = `drawdown_halt.is_some()`
(`drawdown_status().tripped` reads it); `AdminPaused`.

**TR-MODE-EVT-1** `ModeChanged { from, to, reason, at }` on every change of the
effective mode, and only then (a repeated `pause` emits nothing).

| Entrypoint | Auth | Effect / preconditions |
|---|---|---|
| `pause(reason: Symbol)` | admin | Sets the admin pause (idempotent). |
| `unpause()` | admin | `EmergencyMode` while an emergency is declared; otherwise clears the admin pause only (a drawdown halt stays). |
| `declare_emergency(reason: Symbol)` | admin | Only while admin-paused, else `NotPaused`. Opens `emergency_withdraw`. |
| `end_emergency()` | admin | Clears the emergency; the admin pause stays. |
| `resume_agents()` | admin | Requires `window_pnl >= -max_drawdown`, else `NotRecovered` (2100). Clears `drawdown_halt`. |
| `set_paused(bool)` | admin | Wrapper: `pause("admin")` / `unpause()`. No longer returns `NotAcknowledged`. |
| `acknowledge_drawdown()` | admin | No-op kept for ABI compatibility; recovery is `resume_agents`. |
| `mode() -> Mode`, `mode_state() -> ModeState`, `allowed(op) -> bool` | none | Views. |

`check_drawdown` sets `drawdown_halt` (reason `drawdown`) and never touches the
admin pause, so a drawdown trip halts agent openings only and never opens
`emergency_withdraw`. Behaviour change: `cancel_withdraw` is gated as
`RequestWithdraw`, so it now works while `Paused` or `AgentsHalted` and is
refused in `Emergency`.

### `trace_registry() -> Option<Address>` (View, New, Issue #503)

The reasoning registry traced trades are consumed against (`I[Registry]`, set by
`propose_trace_policy`). The router requires it to equal its own registry before
a trace-first agent trade (`RegistryMismatch`).

### `agent_create_market`

Agent creates a market (without bounty).

**TR-AGENT_CREATE_MARKET-AUTH-1** `auth(agent)`.

**TR-AGENT_CREATE_MARKET-PRE-1** `P[RiskConfig(agent)]` exists else `AgentNotRegistered(3)`.
**TR-AGENT_CREATE_MARKET-PRE-2** `seed_amount <= P[RiskConfig(agent)].max_trade` else `CapExceeded(4)`.
**TR-AGENT_CREATE_MARKET-PRE-3** `P[Exposure(agent, next_market_id)] + seed_amount <= P[RiskConfig(agent)].max_market` else `MarketCapExceeded(5)`.
**TR-AGENT_CREATE_MARKET-PRE-4** Daily usage cap not exceeded (checked).
**TR-AGENT_CREATE_MARKET-PRE-5** Treasury has sufficient balance: `I[TreasuryBalance] >= seed_amount`.

**TR-AGENT_CREATE_MARKET-POST-1** Pre-authorizes `transfer(treasury, market_core, seed_amount)` via `authorize_as_current_contract`.
**TR-AGENT_CREATE_MARKET-POST-2** Calls `market_core.create_market(...)`.
**TR-AGENT_CREATE_MARKET-POST-3** `P[Exposure(agent, market_id)]` = `seed_amount`.
**TR-AGENT_CREATE_MARKET-POST-4** `P[DailyUsageAmount(agent)]` += `seed_amount` (rolling cap).
**TR-AGENT_CREATE_MARKET-POST-5** `I[TreasuryBalance]` -= `seed_amount`.

**TR-AGENT_CREATE_MARKET-EVT-1** `MarketCreatedByAgent { agent, market_id, seed_amount }`.

---

### `agent_create_market_with_bounty` (New, Issue #149)

Agent creates a market with a resolution bounty.

**TR-AGENT_CREATE_MARKET_WITH_BOUNTY-AUTH-1** `auth(agent)`.

**TR-AGENT_CREATE_MARKET_WITH_BOUNTY-PRE-1** `P[RiskConfig(agent)]` exists.
**TR-AGENT_CREATE_MARKET_WITH_BOUNTY-PRE-2** `seed_amount + bounty_amount <= P[RiskConfig(agent)].max_trade` else `CapExceeded(4)`.
**TR-AGENT_CREATE_MARKET_WITH_BOUNTY-PRE-3** Exposure cap: `P[Exposure(agent, market_id)] + seed_amount + bounty_amount <= P[RiskConfig(agent)].max_market`.
**TR-AGENT_CREATE_MARKET_WITH_BOUNTY-PRE-4** Daily usage cap: `P[DailyUsageAmount(agent)] + seed_amount + bounty_amount <= P[RiskConfig(agent)].max_daily`.
**TR-AGENT_CREATE_MARKET_WITH_BOUNTY-PRE-5** Treasury balance sufficient.

**TR-AGENT_CREATE_MARKET_WITH_BOUNTY-POST-1** Pre-authorizes two transfers in one `authorize_as_current_contract` vector:
  - `transfer(treasury, market_core, seed_amount)`.
  - `transfer(treasury, resolver, bounty_amount)`.
**TR-AGENT_CREATE_MARKET_WITH_BOUNTY-POST-2** Calls `market_core.create_market(...)` with seed_amount.
**TR-AGENT_CREATE_MARKET_WITH_BOUNTY-POST-3** Calls `resolver.fund_bounty(treasury, market_id, bounty_amount)`.
**TR-AGENT_CREATE_MARKET_WITH_BOUNTY-POST-4** `P[Exposure(agent, market_id)]` = `seed_amount + bounty_amount`.
**TR-AGENT_CREATE_MARKET_WITH_BOUNTY-POST-5** `P[DailyUsageAmount(agent)]` += `seed_amount + bounty_amount`.
**TR-AGENT_CREATE_MARKET_WITH_BOUNTY-POST-6** `I[TreasuryBalance]` -= `seed_amount + bounty_amount`.

**TR-AGENT_CREATE_MARKET_WITH_BOUNTY-EVT-1** `MarketCreatedByAgentWithBounty { agent, market_id, seed_amount, bounty_amount }`.

**TR-AGENT_CREATE_MARKET_WITH_BOUNTY-ERR-1** `CapExceeded(4)` if total exceeds max_trade.
**TR-AGENT_CREATE_MARKET_WITH_BOUNTY-ERR-2** `MarketCapExceeded(5)` if market exposure exceeds max_market.

---

### `agent_buy`

Agent buys shares in a market.

**TR-AGENT_BUY-AUTH-1** `auth(agent)`.

**TR-AGENT_BUY-PRE-1** `P[RiskConfig(agent)]` exists.
**TR-AGENT_BUY-PRE-2** `collateral_in <= P[RiskConfig(agent)].max_trade` else `CapExceeded(4)`.
**TR-AGENT_BUY-PRE-3** New exposure: `P[Exposure(agent, market_id)] + collateral_in <= P[RiskConfig(agent)].max_market`.
**TR-AGENT_BUY-PRE-4** Daily usage cap not exceeded.
**TR-AGENT_BUY-PRE-5** Treasury balance sufficient.

**TR-AGENT_BUY-POST-1** Pre-authorizes `transfer(treasury, market_core, collateral_in)`.
**TR-AGENT_BUY-POST-2** Calls `market_core.buy(agent, market_id, outcome, collateral_in, min_shares_out)`.
**TR-AGENT_BUY-POST-3** `P[Exposure(agent, market_id)]` += `collateral_in`.
**TR-AGENT_BUY-POST-4** `P[DailyUsageAmount(agent)]` += `collateral_in`.
**TR-AGENT_BUY-POST-5** `I[TreasuryBalance]` -= `collateral_in`.

**TR-AGENT_BUY-EVT-1** `AgentBought { agent, market_id, outcome, collateral_in }`.

---

### `fund_data_spend` (Issue #478)

Moves `amount` of collateral to an active `DataBudget`'s fixed `account` to pay for a data signal identified by `purpose_hash` (x402 purchases). "Daily" windows are sliding 25-bucket hourly windows (~24-25 hours), not calendar days.

**TR-FUND_DATA_SPEND-AUTH-1** `auth(agent)` with `ROLE_TRADE`; the budget `account` does not sign.

**TR-FUND_DATA_SPEND-PRE-1** `amount > 0` else `InvalidAmount`.
**TR-FUND_DATA_SPEND-PRE-2** Treasury not paused and not drawdown-tripped else `Paused` / `DrawdownTripped`.
**TR-FUND_DATA_SPEND-PRE-3** `DataBudget(agent)` exists and `active` else `Unauthorized`.
**TR-FUND_DATA_SPEND-PRE-4** Per-agent window: `DataBudgetWindow(agent)` sum + `amount <= budget.max_daily` else `AgentDailyCapExceeded`.
**TR-FUND_DATA_SPEND-PRE-5** Global window: `DataGlobalWindow` sum + `amount <= DataGlobalCap` (when set; unset means unbounded) else `DataGlobalCapExceeded`.
**TR-FUND_DATA_SPEND-PRE-6** Spendable capital: idle collateral covers `amount` after any yield recall and stays at or above `QueueReserved` else `InsufficientBalance` / `CapitalReserved`.

**TR-FUND_DATA_SPEND-POST-1** `DataBudgetWindow(agent)` and `DataGlobalWindow` are persisted only after both cap checks pass (a failure on either consumes neither).
**TR-FUND_DATA_SPEND-POST-2** `collateral.transfer(treasury, budget.account, amount)` executed.
**TR-FUND_DATA_SPEND-POST-3** `add_daily_pnl(-amount)` books the outflow as a realized loss, then `check_drawdown` may trip the breaker; the crossing spend itself still succeeds.

**TR-FUND_DATA_SPEND-EVT-1** `DataSpendFunded { agent, account, amount, purpose_hash, agent_window_used, global_window_used }`.

**TR-FUND_DATA_SPEND-ERR-1** `DataGlobalCapExceeded` when the aggregate window would exceed `DataGlobalCap`.
**TR-FUND_DATA_SPEND-ERR-2** `AgentDailyCapExceeded` when the per-agent window would exceed `budget.max_daily`.

---

### `close_trade`

Closes an agent's position in a market (bookkeeping; exposure not freed).

**TR-CLOSE_TRADE-AUTH-1** `auth(admin)` or design choice TBD.

**TR-CLOSE_TRADE-PRE-1** `P[Exposure(agent, market_id)]` > `0` else `NoExposure(6)`.

**TR-CLOSE_TRADE-POST-1** `P[Exposure(agent, market_id)]` remains unchanged (design choice: not freed).

**TR-CLOSE_TRADE-EVT-1** `TradeClosed { agent, market_id }`.

**NOTES** Exposure is never freed; it counts against caps until `close_trade` is called (design choice for conservative risk model).

---

### `redeem`

Agent redeems a finalized market position.

**TR-REDEEM-AUTH-1** `auth(agent)` or admin.

**TR-REDEEM-PRE-1** Market status == `Finalized`.

**TR-REDEEM-POST-1** Calls `market_core.redeem(agent, market_id)`.

**TR-REDEEM-EVT-1** `Redeemed { agent, market_id, payout }`.

---

### `claim_pool_remainder`

Agent claims LP fees and pool remainder for a finalized market.

**TR-CLAIM_POOL_REMAINDER-AUTH-1** `auth(agent)` or admin.

**TR-CLAIM_POOL_REMAINDER-PRE-1** Market status == `Finalized`.

**TR-CLAIM_POOL_REMAINDER-POST-1** Calls `market_core.claim_pool_remainder(agent, market_id)`.

**TR-CLAIM_POOL_REMAINDER-EVT-1** `PoolRemainderClaimed { agent, market_id, amount }`.

---

### `collect_market_fees`

Sweeps protocol fees from a market to the treasury.

**TR-COLLECT_MARKET_FEES-AUTH-1** `auth(admin)` or permissionless (design choice).

**TR-COLLECT_MARKET_FEES-PRE-1** Market exists and has accrued fees.

**TR-COLLECT_MARKET_FEES-POST-1** Calls `market_core.sweep_fees(market_id)`.
**TR-COLLECT_MARKET_FEES-POST-2** Treasury receives fees; balance updated.

**TR-COLLECT_MARKET_FEES-EVT-1** `FeesCollected { market_id, amount }`.

---

### `daily_usage`

View: returns the current daily usage for an agent.

**TR-DAILY_USAGE-PRE-1** No preconditions.

**TR-DAILY_USAGE-POST-1** Returns `{used: amount, max: P[RiskConfig(agent)].max_daily, remaining}` or zero if no config.

**NOTES** Rolls over after `DAY_SECONDS` from the last reset timestamp.

---

## Error Codes (Treasury)

| Code | Name | Trigger |
|------|------|---------|
| 1 | `InvalidAmount` | Deposit/withdraw amount <= 0. |
| 2 | `InsufficientBalance` | Treasury balance < amount. |
| 3 | `AgentNotRegistered` | Agent not in risk config. |
| 4 | `CapExceeded` | Trade size > max_trade. |
| 5 | `MarketCapExceeded` | Exposure for market > max_market. |
| 6 | `DailyCapExceeded` | Daily usage would exceed max_daily. |
| 7 | `NoExposure` | No exposure to close. |
| 20 | `DepositTooSmall` | Deposit below `MIN_DEPOSIT` (10 USDC). |
| 21 | `InsufficientShares` | Share balance < requested amount. |
| 28 | `NotPaused` | `cancel_redeem` while the vault is running. |
| 75 | `StaleMarks` | `close_epoch` with an LP mark past `max_mark_age_ledgers`. |
| 104 | `HoldingPeriod` | Redeem request in the minting epoch or the next one. |
| 105 | `EpochNotReady` | `close_epoch` before `starts_at + EPOCH_SECS`. |
| 106 | `EpochNotClosed` | Settle/cancel before the target epoch closed (or a priced, unpaused deposit cancel). |
| 117 | `PendingNotSettled` | New `request_*` while an earlier pending one targets another epoch. |
| 118 | `EpochPricingActive` | Spot `deposit`/`request_withdraw` after `enable_epoch_pricing`. |
| 2093 | `OpNotReady` | `execute_op` before `executable_at`. |
| 2095 | `NoPendingOp` | `execute_op`/`cancel_op` with nothing pending for that kind. |
| 2134 | `VenueChanged` | A pending `AllocateToYield` executes against a different venue than it was proposed for. |

---

## `reclaim_agent_slot(env, agent)`

Admin-only entrypoint that frees an inactive agent's `AgentAt` enumeration slot (via swap-remove) once it has no pending `PendingAgent` / `PendingDataBudget` proposals and zero live usage in `AgentWindow` and `DataBudgetWindow`. Keeps the inactive `Agent` record for auditability, updates `AgentSlot`, decrements `AgentCount`, and emits `AgentSlotReclaimed { agent, slot, moved }`. Reclaiming slot `0` updates `get_config().agent` to the swapped tail agent.

---

## Invariants

- `SYS-INV-7`: Treasury exposure monotone per market (only increases or resets).
- Exposure counts seed + bounty (new).
- Daily usage rolling window enforced at `agent_create_market` and `agent_buy`.
- `SYS-INV-489-1` (new): over all owners, `Shares(owner) +
  PendingRedeem(owner).shares == TotalShares - VIRTUAL_SHARES` — every share
  is either held, escrowed for a pending redeem, or the first mint's dead
  shares; no path removes escrowed shares without paying or queueing them.
- `SYS-INV-489-2` (new): collateral backing pending deposits is held in the
  treasury balance and equals `PendingDepositTotal` on top of the spendable
  vault; `compute_nav` subtracts it, so `Σ balances` changes only through
  real flows (deposit/withdraw/settlement/cancellation).

## See Also

- `contracts/treasury/src/lib.rs` — implementation.
- `docs/spec/system.md` — Sequence 1 (agent market creation with bounty).
