# ADR 0005: Share-based treasury vault with a conservative NAV

## Status

Accepted.

Amended by #489: epoch-priced entry and exit is implemented
(`request_deposit`/`request_redeem`, snapshot settlement, cancellation and the
`EpochPricing` switch — see "Epoch-priced entry and exit" below). Bounded
entry/exit fees remain future work.

## Context

`Treasury::deposit(from, amount)` used to accept collateral from anyone and
record nothing: no shares, no receipt, no way back out. Only the admin could
move funds out, through `withdraw(to, amount)` (removed in #500, see "Delayed
admin ops" below). A deposit from anyone other
than the operator was a donation to the admin key, so outside funders could
not back an agent and share in its results.

Turning the treasury into a vault needs a net asset value (NAV) to price
shares. The treasury holds positions across many markets, and the obvious
valuation, the FPMM spot price, can be moved by anyone who trades. If NAV
followed spot, a depositor could push prices up, withdraw at the inflated
NAV, and leave the loss with everyone else. Vaults also have a well-known
first-depositor attack: deposit 1 unit, donate a large amount straight to the
contract, and round the next depositor's shares down to almost nothing.

## Decision

### Valuation: settled-plus-floor

```
nav = idle
    + Σ over the open-market index of
        open market:  min(pos.yes, pos.no)                      complete sets
                    + min(reserve_yes, reserve_no) if LP role    unclaimed LP
        final market: settle_value(position) + settle_value(LP reserves)
    - queue_reserved
    - pending_deposit_total
```

- `idle` is the treasury's collateral balance.
- Complete sets redeem 1:1 whatever the outcome, so `min(yes, no)` is value
  the treasury gets back for certain.
- For an LP role that has not been claimed, `min(reserve_yes, reserve_no)` is
  the least the pool remainder can pay out.
- A final market counts exactly what market-core's `settle_value` pays
  (`Yes → yes`, `No → no`, `Void → (yes + no) / 2`).
- `queue_reserved` is collateral already owed to burned shares (see
  "Withdrawals"). Subtracting it stops that collateral being counted twice.
- `pending_deposit_total` is collateral escrowed by `request_deposit` that
  has not minted shares yet (#489). It sits in `idle`, but belongs to nobody
  until it settles; without the subtraction it would inflate NAV for every
  other holder (and could be used to price others' redeems worse).

The directional part of a position (`|yes - no|`) is valued at **zero**. Spot
and TWAP valuations were rejected: spot can be manipulated within a single
transaction, and no TWAP exists yet.

**Trade-off, worked example.** The treasury holds 1,000 USDC idle and 150 YES
/ 40 NO shares in an open market where YES trades at 70%. Mark-to-market
would value the position at about 150 × 0.7 + 40 × 0.3 = 117. The floor is
`min(150, 40) = 40`, so NAV is 1,040, not 1,117. While the position is open,
a new depositor's shares are slightly cheap and a withdrawing shareholder's
are slightly expensive. Once the market resolves YES, the position is worth
exactly 150, NAV rises to 1,150, and every shareholder gains pro rata. The
bias always favours the shareholders who stay in the vault over those
entering or leaving. Under-valuation is the price of a NAV that third-party
trades cannot push up.

### Open-market index

NAV needs the list of markets where the treasury holds capital, and nothing
on-chain gave that list. The treasury keeps an index:
`OpenMarketAt(0..count) -> { core, market_id }` plus a reverse
`OpenMarketSlot(core, id)` for swap-and-pop removal.

- A market joins the index on its first buy or creation.
- It leaves once the treasury holds nothing in it: no shares and no unclaimed
  LP role. This is checked after `redeem`, `claim_pool_remainder` and their
  `legacy_*` variants. `migrate_markets` also removes it.
- Each entry records its market-core, so positions left in a market-core the
  treasury has since switched away from (see "Timelocked configuration" in
  `docs/architecture.md`) keep counting.

Once marks are migrated, `compute_nav` reads only `idle`, `NavHoldings` and
`QueueReserved`: no per-market cross-contract calls. Each indexed market keeps a
`MarkRecord` whose `contribution` is the same floor the legacy walk computed.
Treasury-originated position changes update that record in `save_net`; LP floors
change with other users' trades, so `refresh_mark` recomputes them in bounded
batches. `deposit`, `request_withdraw` and (since #489) `close_epoch` refuse
LP marks older than `max_mark_age_ledgers`, so a stale mark can neither price
a spot entry/exit nor snapshot a whole epoch batch. Batch settlement paths
(`redeem_many` and
`claim_pool_remainders`) now refresh marks and update net accounting for every
reported item, so they cannot silently drift NAV.

Resolution can only raise the true floor above the stored open-market value
(`settle_value(y, n) >= min(y, n)`, including void), so an unrefreshed
contribution remains conservative. A market closed by `finalize_market` is
different: see "Finalized markets" below.

The index is capped at `MAX_OPEN_MARKETS = 128`. Position-only markets have no
read cost in NAV once migrated; LP marks are bounded separately by what one
`refresh_mark` batch can read inside the staleness window.

| Open markets | Call | Old walk | Incremental path |
| ---: | --- | ---: | --- |
| 32 | `nav()` alone | ~81 MB | O(1) storage reads |
| 16 | `deposit` | ~40.4 MB | O(1) storage reads |
| 128 | `deposit` / `request_withdraw` | over the 40 MiB limit | budget scenario to be regenerated with fresh bindings |

### Finalized markets

`market-core.finalize_market` is permissionless after the redemption deadline
and pays a market's whole remaining balance out, partly or wholly to this
treasury. From that moment the money is in idle, so a closed market is worth
zero as a holding (#351):

- `holdings_value` returns zero once `settle_state(id).closed`.
- Cached marks do not know about an outside call, so `compute_nav` subtracts
  the contributions of closed markets. That needs a walk, but only once a
  market can have been closed: `NextClosable` holds the earliest
  `finalized_at + horizon_secs` over the index (for an open market, now plus
  its horizon). Before it, the check is one instance read; after it, one
  `close_deadlines` call per market-core covers the whole index.
  `sweep_closed_markets` moves it forward again. Treasuries upgraded in place
  start without it and walk until the first complete sweep.

NAV therefore moves at finalization only by the **windfall**: what arrived
beyond the treasury's own share (other holders' forfeits, void dust, protocol
and LP fees). That jump is public and predictable, so a deposit right before
it can capture part of it; epoch pricing is the answer to that, not this rule.

`settle_market`, `realize`, the batch calls and the permissionless
`sweep_closed_markets` (up to `MAX_SWEEP_BATCH = 5` per call) all settle a
closed market the same way:

- The amounts come from market-core's `finalize_receipt`. Each leg counts only
  if its recipient is this treasury, so a sweep paid to another treasury books
  nothing.
- The own share is `settle_value` of the holdings in the market's mark, plus
  the LP remainder if the treasury was the LP. It is booked as proceeds, so
  PnL and the drawdown window see the market's true result. The mark is used
  because market-core reports closed positions as zero and lets anyone purge
  them.
- The rest goes to the `protocol_windfall` counter and
  `FinalizeWindfallBooked`, outside PnL and drawdown. A market that was fully
  settled *before* it was finalized is not revisited: its sweep raises NAV but
  not this counter.
- Markets closed before receipts existed cannot be split. They are closed with
  no proceeds, i.e. at a loss of their remaining cost.

`redeem` and `claim_pool_remainder` on a closed market fail with
`MarketClosedOut`.

### Shares

Shares are internal balances (`Shares(owner)`, `TotalShares`), not a SEP-41
token. A transferable share token can wrap them later. Keeping them internal
avoids a second contract, a cross-contract call per transfer, and the
question of what a share transfer means for the withdrawal queue while the
economics are still settling.

```
shares_for_deposit(amount) = amount × (supply + 1_000) / (nav + 1)     floor
assets_for_shares(shares)  = shares × (nav + 1) / (supply + 1_000)     floor
```

Both directions round down, in favour of the vault. A deposit followed
immediately by a withdrawal never returns more than was put in. This is
checked by a randomized property test (1,000 cases) and end to end.

**Inflation protection.** The virtual offset (1,000 virtual shares, 1
virtual stroop; the ERC-4626 mitigation) is what defeats the donation
attack. The attacker's donation is shared with the virtual shares, so
inflating the price enough to round a victim's deposit to zero costs the
attacker about 1,000 times what it takes from the victim. Two further
measures support it:

- The first mint withholds 1,000 dead shares that no one owns.
- Deposits must be at least `MIN_DEPOSIT = 10 USDC`.

`donation_attack_does_not_steal_from_second_depositor` shows a victim losing
at most rounding dust after a 1,000 USDC donation.

NAV is computed before the deposit's own transfer, so a deposit never prices
itself.

### Withdrawals

`request_withdraw(owner, shares)`:

1. Computes `assets` at the current NAV and burns the shares immediately,
   which locks in the price.
2. Pays `min(assets, idle - queue_reserved)` now.
3. Records any remainder as a FIFO `WithdrawTicket { owner, remaining,
   created_at }` and adds it to `queue_reserved`.

Agents can never spend reserved collateral. `agent_buy` and
`agent_create_market` fail with `CapitalReserved` unless
`idle - amount >= queue_reserved`.

Tickets are paid automatically (#277). `WithdrawTicket` keeps its layout; a
new `TicketMeta { shares_burned, assets_at_request }` is written next to every
new ticket. Tickets from before the upgrade have no meta: they drain and can be
transferred but not cancelled (`TicketNotCancellable`).

**Drain.** Every entrypoint that brings collateral in drains the queue in the
same transaction, after its own state writes: `settle_market`, `redeem`,
`claim_pool_remainder`, the `legacy_*` variants, `redeem_many`,
`claim_pool_remainders`, `agent_sell` / `agent_sell_v2` (and traced variants),
`recall_from_yield` and `deposit`. A deposit is priced before the drain, and
NAV already excludes the reservation, so the drain moves no value between
shareholders. Settlement never fails because of the queue: an overflow stops
the drain and emits `QueueDrainSkipped`.

`available = min(idle, queue_reserved)`. The drain takes a window of
`QUEUE_WINDOW = 8` ticket ids from the head (holes left by paid or cancelled
tickets are skipped but count as steps), and reads at most
`MAX_QUEUE_STEPS = 8` ids per call. If `available` covers the window it is paid
in full and the head moves past it; otherwise each ticket gets
`floor(available * remaining_i / window_owed)`, the rounding dust goes to the
oldest ticket only (never above what it is owed) and the drain stops. No ticket
outside the window is paid while one inside it is owed, the floors never exceed
`available`, and `queue_reserved` never underflows when `idle < reserved`. Every
ticket read has its TTL bumped. `claim_withdraw(ticket_id)` stays
permissionless: it runs the same drain and returns the total paid
(`NothingToPay` if it made no progress). Measured worst cases
(contracts/budget-tests, `make budget`) stay under 7% of the network
instruction, read and write limits, so the constants have large headroom.

**Cancel.** `cancel_withdraw(owner, ticket_id)` needs the owner's auth, an
unpaused treasury and `now >= created_at + MIN_CANCEL_DELAY` (1 day). It
releases the ticket's reservation *before* reading NAV (NAV subtracts the
reservation, so reading first would subtract it twice), then re-mints
`min(shares_for_deposit(remaining, nav, supply), floor(shares_burned *
remaining / assets_at_request))` shares. The cap stops a holder who requested
before a loss from cancelling afterwards for more shares than they burned;
after a gain the holder gets fewer shares at the higher NAV. If epoch pricing
(#256) lands, cancellation is priced at the next epoch boundary and the cap
still applies. `transfer_ticket(from, to, ticket_id)` moves the ticket and its
cancellation right.

**Views.** `queue_page(start, limit <= 25)`; `queue_position(ticket_id)` ->
`QueuePosition { index, owed_ahead, in_window, truncated }`, walking at most 200
ids; `estimated_unlock(ticket_id)`, which accumulates the open markets' floor
values (at most `MAX_OPEN_MARKETS`) in close-time order on top of
`min(idle, reserved)` and returns the close time of the market that first
covers `owed_ahead + remaining`, or `None`. It is an estimate only.

UIs can also read `queue_reserved()`, `queue_bounds()` and
`withdraw_ticket(id)`.

### Operating modes and the gate table (#272)

Before #272 the treasury tracked four booleans (`Paused`, `AdminPaused`,
`DrawdownTripped`, `DrawdownAcknowledged`) and each entrypoint read a different
combination of them. The most serious result: a drawdown trip (the agents lost
money) set `Paused`, and `emergency_withdraw` checked only `Paused`, so an
ordinary risk event opened the exit meant for "market-core is broken". Whoever
left first took their share of idle collateral and forfeited their share of open
positions to the stayers, so a trip started a run.

The treasury now stores each *reason* it is not running normally on its own
(`ModeState`), and derives one effective `Mode` with the priority
`Emergency > Paused > AgentsHalted > Unwinding > Normal` (`Unwinding`, from
#150, is the admin's orderly wind-down: `set_mode(Unwinding)`; it is a reason like
the others, cleared by `set_mode(Normal)`. As of #501 no entrypoint sets it yet:
`unwinding_at` stays `None` and the `Unwinding` column is unreachable until #150
lands):

| Reason | Set by | Cleared by | Auth |
|---|---|---|---|
| unwinding | `set_mode(Unwinding)` | `set_mode(Normal)` | admin |
| drawdown halt | `check_drawdown` (internal, on realized loss) | `resume_agents()` | admin, and only once the window PnL is back above `-max_drawdown` (or after `reset_pnl_window`) |
| admin pause | `set_paused(true)` / `pause(reason)` | `set_paused(false)` / `unpause()` | admin (the timelock's emergency path calls `set_paused(true)`, ADR 0008) |
| emergency | `declare_emergency(reason)`, only from `Paused` | `end_emergency()` | admin (production: route through `timelock.schedule`) |

Because the reasons are independent, clearing one never clears another:
unpausing during a drawdown leaves the agents halted, and resuming the agents
leaves an admin pause standing. `unpause` is refused while an emergency is
declared. Every change emits `ModeChanged { from, to, reason, at }`, so off-chain
monitors can tell *why* the treasury stopped. `acknowledge_drawdown` is a
deprecated no-op (the error code `NotAcknowledged` stays allocated).

Every state-changing entrypoint asks one function, `gate(Op)`, which is the
exhaustive `mode::allowed(mode, op)` below (a new `Op` does not compile until it
has a cell for every mode). A denied call returns `DrawdownTripped` (agents
halted), `Paused` (admin pause) or `EmergencyMode`; `emergency_withdraw` outside
an emergency returns `NotPaused` when running normally.

| Op (entrypoints) | Normal | AgentsHalted | Paused | Emergency | Unwinding |
|---|---|---|---|---|---|
| `Deposit` (`deposit`, `request_deposit`) | yes | no | no | no | yes |
| `RequestWithdraw` (`request_withdraw`, `cancel_withdraw`, `request_redeem`) | yes | yes | yes | no | yes |
| `ClaimWithdraw` (`claim_withdraw`, `settle_deposit`, `settle_redeem`) | yes | yes | yes | yes | yes |
| `EmergencyWithdraw` (`emergency_withdraw`) | no | no | no | yes | no |
| `AgentOpen` (`agent_create_market`, `agent_create_market_and_reveal`, `agent_create_market_reveal_v2`, `agent_buy`, `agent_buy_v2`, `agent_buy_traced`, `fund_data_spend`) | yes | no | no | no | no |
| `AgentReduce` (`agent_sell`, `agent_sell_v2`, `close_trade`) | yes | yes | no | no | yes |
| `AgentSettle` (`redeem`, `claim_pool_remainder`, `legacy_*`, `redeem_many`, `claim_pool_remainders`, `agent_claim_lp_fees`) | yes | yes | yes | yes | yes |
| `PermissionlessSettle` (`settle_market`, `settle_market_on`, `realize`, `collect_market_fees`) | yes | yes | yes | yes | yes |
| `YieldAllocate` (`execute_op(AllocateToYield)` and the supply leg of `rebalance_yield`, checked when collateral would move) | yes | no | no | no | yes |
| `YieldRecall` (`recall_from_yield`) | yes | yes | yes | yes | yes |
| `Migrate` (`migrate_markets`) | yes | no | no | yes | yes |

`exit_to_successor` is deliberately ungated: it only burns a holder's shares
for successor shares the successor already minted, so blocking it in any mode
would strand holders mid-migration without protecting anyone.
`cancel_withdraw` is a `RequestWithdraw` since #501: before, it was refused
while paused; it now stays open in `Paused` and `AgentsHalted` and closes only
in `Emergency`.

Depositor exit rights, mode by mode:

- **Normal.** Everything runs. A depositor exits through `request_withdraw` (paid
  at NAV, the remainder queued FIFO) and `claim_withdraw`.
- **AgentsHalted** (drawdown). Only *openings* stop: agents cannot create markets
  or buy, and the yield venue takes no new allocation, because a halt means the
  agents lost money and NAV is in doubt. Reductions (`agent_sell`, `close_trade`)
  and every settlement stay open, so positions can be unwound. Deposits close
  (a new depositor would buy in at a NAV nobody trusts yet). The depositor's
  exit is unchanged, and `emergency_withdraw` stays closed: opening the forfeiting
  exit on a risk event is the bug this section fixes, and it would hand the first
  leavers a larger share at the stayers' expense.
- **Paused.** Deposits and all agent trading close (including reductions:
  an admin pause is a "stop touching things" lever). Settlement, recalls from the
  yield venue and queued withdrawals (`request_withdraw`, `claim_withdraw`) stay
  open, because they only bring collateral home or honour what was already
  priced. `emergency_withdraw` is still closed.
- **Emergency.** Entered only from `Paused`, so one admin call cannot flip
  straight into the forfeiting exit (with the timelock as admin the extra step is
  delayed too). `emergency_withdraw` opens: the owner is paid their share of free
  idle collateral (`idle - queue_reserved`, as before, so tickets that already
  exist stay covered) and forfeits their share of open positions. New
  `request_withdraw` closes, because a new request is priced at a NAV that
  `emergency_withdraw` makes meaningless; tickets that already exist stay
  claimable. `migrate_markets` is open so positions can be moved to a successor.
- **Unwinding.** The admin's orderly wind-down (#150): openings close like
  `AgentsHalted`, but deposits, queued withdrawals, reductions, yield and
  migration keep running, and `unwind_sell` (agent or the designated unwinder,
  subject to per-market exit floors) is available. It is the lowest-priority
  reason, so a drawdown halt or an admin pause outranks it.
- **Settlement is open in every mode.** `settle_market`, `realize`, `redeem`,
  `claim_pool_remainder` and `collect_market_fees` only bring collateral home. In
  particular a drawdown can trip *inside* `settle_market`/`realize`; the halt is
  recorded and the call that tripped it still succeeds.

`mode()`, `mode_state()` and `allowed(op)` are views for agents and frontends to
pre-check (the agent runtime reads `mode()` once per tick and skips open-position
tasks unless it is `Normal`). The pre-#272 flags are read as a fallback when
`ModeState` is absent (`DrawdownTripped` becomes a halt; `Paused`, or a bare
`Paused` from a pre-#46 deployment, becomes an admin pause with reason `legacy`).
Every write goes through one helper that persists `ModeState` derived from that
read, so the first write after an upgrade keeps every reason. The flags are kept
as mirrors rather than deleted: `Paused` is true in `Paused`/`Emergency`,
`DrawdownTripped` follows the halt (it backs `drawdown_status().tripped`), so
existing off-chain readers stay correct.

### Resolvability policy (#273)

The caps bound how much the agents can spend; nothing used to bound *where*.
Two holes: `agent_create_market_and_reveal` took the resolver from the caller, so
a compromised or buggy agent key could name a contract that accepts
`register_spec_v2` and does nothing, leaving a seeded market whose real resolver
never heard of its spec (it could then only end by expiry voiding, 30 days after
close); and `agent_buy` never asked whether a market could be resolved at all
(spec never revealed, `Disputed`, minutes from `close_time`).

- **The reveal is bound to market-core's resolver.** The treasury reads
  `market_core.get_config().resolver` and reveals there. The new
  `agent_create_market_reveal_v2` has no resolver argument; the older
  `agent_create_market_and_reveal` is kept but fails with `InvalidResolution` if
  given any other. After the reveal the rule kind is read back from the resolver
  (`rule_kind`) and compared with the spec, so a resolver that silently no-ops
  reverts the whole creation. (This part of #273 landed with the #150/#250 work;
  the resolvability policy below is what #273 adds on top.)
- **`resolver.spec_kind` / `trade_status`.** `state()` cannot tell "revealed" from
  "not revealed" (a revealed price or signer market still reads `Unconfigured`),
  so the resolver now reports which spec entry exists, and `trade_status` returns
  kind, state, `close_time`, deadline (`close_time + 30 days`) and whether a
  proposal is pending in one call.
- **`ResolvabilityPolicy`**, checked in `agent_buy`/`agent_buy_v2` after the cheap
  local checks and before any other market-core call: `require_revealed`,
  `block_when_disputed`, `block_with_open_proposal` (off by default: opening a
  proposal needs a signer), `min_secs_to_close` (buys only, so seed-and-reveal
  creation far from close is unaffected) and `allowed_specs` (a bitmask over
  `SpecKind`). The deadline is always enforced. The default is fully permissive and
  makes no cross-contract call at all, so an upgraded deployment behaves as before
  until the admin tightens it. Tightening is immediate; loosening any knob waits
  `config_delay` (`set/execute/cancel_resolvability_policy`, with events).
- **Sells, redemptions and settlement are never gated** by it: the treasury must
  always be able to exit or settle.
- **The resolver is read on every buy, not cached.** An admin resolver swap in
  market-core changes it for all markets; a cached address would consult the old
  resolver's view.
- **Griefing.** `block_when_disputed` freezes new buys in one market only, never
  exits. A dispute needs an open proposal and a bond (`dispute`, then
  `claim_dispute_bond`), forfeited if wrong, so freezing buys is not free.
- **Legacy cores** are not consulted: positions in a `LegacyCore` are only
  redeemable and no buy path reaches them; the check uses `global.market_core`.
- **Archived entries.** `trade_status` never panics on a missing entry (an
  archived `State` reads as the default), but a transaction whose footprint needs
  an archived entry fails; agents must restore before trading.

### Custody migration

- The constructor mints any balance the treasury already holds to `admin` as
  shares.
- A stored pre-vault config is migrated lazily and does the same with the
  balance it finds.
- Admin `withdraw` is removed. The admin is an ordinary shareholder.
- `emergency_withdraw(owner, shares)` works only in `Mode::Emergency` (above).
  It pays the owner their pro-rata part of free idle collateral without reading
  market-core, for the case where market-core is what broke. The owner forfeits
  their part of open positions, which stays with the remaining shareholders.

The treasury has no upgrade path, so Existing deployments move through the authenticated migration protocol:

1. Deploy the successor with the same configuration and call
   `accept_predecessor`.
2. The old admin calls `begin_migration`, opening the seven-day (or configured
   timelock, whichever is longer) exit window. Deposits and agent trading are
   disabled while withdrawals and settlement remain available.
3. After the window, call `migrate_markets` in bounded batches, then
   `migrate_idle`. Each packet transfers positions and the LP role, imports net
   cost, lifetime exposure and PnL, and mints successor shares for the old
   vault at the conservative floor value. Idle collateral is transferred last.
4. Old depositors call `exit_to_successor` to receive their pro-rata successor
   shares. Queued withdrawals remain reserved in the old vault.

The successor indexes received markets immediately, so their carried positions
and cost basis are valued from the first ledger. Packets are versioned,
authenticated by the predecessor, and idempotent.

#### NAV during migration

`compute_nav` adds a *carried* term for whatever the successor reports as this
vault's balance (`assets_of`). The successor is chosen by an admin call, so
that term is bounded by `MigrationCarriedBasis`: the floor value of every
packet `migrate_markets` sent plus the idle collateral `migrate_idle` sent.
The carried value is `min(successor_reported, basis)`, and the read goes
through `try_assets_of`, so a trapping, malformed or negative report
contributes zero instead of bricking withdrawals and settlement. Over-reporting
emits `MigrationCarriedCapped { reported, basis }` from `request_withdraw`,
`migrate_markets` and `migrate_idle`; `migration_carried()` exposes
`(basis, reported, carried_used)` for operators.

Using the packet's own floor as the basis means NAV cannot jump at the moment
of migration in either direction. The asymmetry is deliberate: if migrated
positions later resolve in the vault's favour the successor's honest report
exceeds the basis and the old vault under-reports, but remaining holders
realise that gain through `exit_to_successor`, which is share-based and
ignores NAV.


### Core switches and retirement (#320)

A market-core moves through three states in a treasury: **current** (the
`GlobalConfig.market_core`), **legacy** (switched away from by the timelocked
`execute_config`; `LegacyCore(core) = true`) and **retired** (closed out by
`retire_core`; irreversible).

- Exposure, net, realized-settlement and PnL keys are namespaced per core for
  every core except the deployment-time `OriginalCore` (`MarketV2`, `NetV2`,
  `RealizedV2`, `PnlV2`), so the same market id on two cores never shares
  state. `Realized(id)`/`Pnl(id)` entries a non-original core wrote before
  this change cannot be told apart from the original core's; they are not
  migrated, and `settle_market_on` recomputes settlement from the core's
  live position and market state.
- `CoreState(core) -> CoreAccounting { open_index, open_exposures, net,
  retired }` is maintained on every index, exposure and net write.
  `KnownCores` lists the live cores (at most 4; retired cores leave it).
  New treasuries start initialized; one deployed earlier runs the
  permissionless one-shot `init_core_accounting`, which rebuilds the
  counters from the open-market index and puts any part of `NetTotal` not
  attributable to an indexed market into `UnattributedNet` (still counted in
  the caps, never released by a retirement).
- `settle_market_on(caller, core, market_id)` is `settle_market` for the
  current core or any legacy core. A market market-core already finalized
  (`RedemptionClosed`) has nothing left to collect; the share its sweep paid
  is booked as described under "Finalized markets".
- `retire_core(core)` is permissionless and succeeds only for a legacy,
  non-current, not yet retired core with no index entries and no open
  exposures. It subtracts the core's `net` from `NetTotal` (so leftover cost
  basis of losing positions stops consuming the caps), clears `LegacyCore` so
  the `legacy_*` entrypoints refuse it, and drops it from `KnownCores`.
  `execute_config` refuses to switch back to a retired core (`CoreRetired`),
  so its namespaced keys can never be revived. While the treasury is paused,
  `retire_core` first drops index entries whose core can no longer be read
  (a broken wasm that would otherwise fail `nav()` forever), each with an
  `IndexEntryDropped` event.
- Stray positions that reach the treasury on a retired core later (through
  market-core's `transfer_position`/`transfer_lp`) are never indexed
  (`index_add` refuses retired cores), which understates NAV conservatively.
  The permissionless `sweep_retired(core, market_id)` redeems one straight
  into idle without index, net or PnL bookkeeping (`RetiredSweep`).
- `redeem_many`/`claim_pool_remainders` record returns and proceeds per paid
  item and, once a market is empty, remove it from the index, mark it settled
  and close its exposure, so the per-core counters stay exact.

## Epoch-priced entry and exit (#489)

Deposits and withdrawal requests are queued for the first epoch boundary at
least one full epoch after submission. The boundary snapshots NAV once and
applies it to the entire batch. Shares minted in an epoch cannot be requested
for withdrawal during the same epoch or the immediately following epoch,
preventing same-ledger and same-epoch round trips.

Implemented as a request/settle/cancel lifecycle around the hourly,
permissionless `close_epoch`:

- **`request_deposit(from, amount)`** transfers the collateral in now but
  mints nothing: it merges into `PendingDeposit(from)` targeting
  `CurrentEpoch + 1` and raises `PendingDepositTotal` (which NAV subtracts,
  so the escrow never moves the price for anyone). Repeated requests in the
  same epoch merge; a request that would straddle an already-priced epoch
  fails with `PendingNotSettled` — settle or cancel the old one first. The
  target is "the next close that opens it plus its own close", not a
  wall-clock time: settlement waits for `close_epoch` regardless of who
  calls it.
- **`request_redeem(owner, shares)`** runs the holding check, then moves the
  shares out of `Shares(owner)` into `PendingRedeem` escrow. TotalShares is
  unchanged, so the closing snapshot prices escrowed shares with everyone
  else; they can no longer be transferred or spot-withdrawn.
- **`settle_deposit(owner)`** requires `Epoch(pending.epoch).closed` (else
  `EpochNotClosed`) and mints through `mint_at` at the snapshot pair
  `(epoch.nav, epoch.supply)` — every deposit in the batch gets the same
  price regardless of settlement order — then decrements
  `PendingDepositTotal`.
- **`settle_redeem(owner)`** prices at the same snapshot, removes the
  escrowed shares from `TotalShares` (they were already out of the owner's
  balance, so nothing is burned twice), pays `min(assets, idle −
  queue_reserved)` immediately and queues any remainder as a normal
  `WithdrawTicket` through the shared `pay_or_queue` path. No path burns
  escrowed shares without paying or queueing their value.
- **`cancel_deposit(owner)`** refunds the collateral any time before the
  target epoch was priced, and while paused even after (an emergency exit
  for capital that never became shares). **`cancel_redeem(owner)`** returns
  the escrowed shares only while the vault is paused — an emergency can only
  be declared from `Paused`, so the paused check covers it; otherwise
  `NotPaused` and the shares settle at their epoch's snapshot instead.
- **Holding period.** `LastMintEpoch` is stored as the minting epoch plus
  one (`put_persistent`, so the TTL is extended on every write) and checked
  without the old epoch-0 exemption: shares minted in epoch `E` may not be
  requested for redemption until epoch `E + 2`. `transfer_shares` writes
  `max(from, to)` to the recipient, so the period survives transfers to a
  fresh address. Entries written before #489 stored the raw epoch; they read
  one epoch *more* lenient, never stricter.
- **Retiring the spot paths.** `enable_epoch_pricing()` (admin-only,
  irreversible — it only removes a capability) sets `EpochPricing`; from
  then on `deposit` and `request_withdraw` return `EpochPricingActive`
  before doing anything else, and only the epoch path moves value.
- **`close_epoch` snapshots only fresh marks** (`assert_marks_fresh`
  before `compute_nav`), so a stale LP mark cannot price the whole batch.

Bounded entry and exit fees (maximum 100 bps), which would reduce residual
intra-epoch drift, are not part of #489 and remain a follow-up; fees would
remain in the vault and accrue to remaining holders. Pending deposits are
excluded from NAV and refundable while paused. Pending redeems are released
back to the owner for emergency handling. The FIFO ticket queue, the
virtual-share inflation guard, and queue reservation remain unchanged.

Epoch records (`Epoch(id)`: `starts_at`, `nav`, `supply`, `closed`) live in
persistent storage, not in the shared instance entry, so an hourly
`close_epoch` cannot grow the instance toward the entry-size limit. Legacy
deployments move their existing instance records with the permissionless
`migrate_epochs(max)` until it returns 0 (`epoch_migration_status` reports the
cursor); closed epochs archive naturally once no settlement extends their TTL.

### Delayed admin ops (#500)

Depositor collateral has no admin exit: `withdraw` is gone, and the powers
that could move collateral or weaken the drawdown breaker are queued
`AdminOp`s rather than entrypoints.

| `AdminOp` (kind) | Checked again at execution |
|---|---|
| `SetYieldVenue(pool, max)` (0) | `max > 0`; no outstanding yield principal (`VenueHasPrincipal`). Resets venue health. |
| `AllocateToYield(amount)` (1) | The venue still is the pool recorded at proposal (`VenueChanged`); not paused; `idle - amount >= QueueReserved` (`CapitalReserved`); venue enabled and not impaired; allocation cap; `idle - amount >= max(max_daily, min_idle)`. |
| `SetDrawdownConfig(max, days)` (2) | `validate_drawdown_config`. The PnL ring is rebuilt for the new length keeping the newest `min(old, new)` days, walking back from `head_idx`; `DrawdownTripped` is never cleared. |
| `ResetPnlWindow` (3) | Refused with `DrawdownTripped` while a trip is active. |
| `RaiseDataGlobalCap(cap)` (4) | `cap >= 0`; `0` removes the ceiling. |

`propose_op(op)` (admin) runs the static checks, refuses a second pending op
of the same kind (`ProposalPending`), stores `PendingAdminOp { op,
proposed_at, executable_at = now + config_delay(), expires_at = executable_at
+ OP_EXPIRY_SECS }` under `PendingOp(kind)` and returns a monotonic nonce
(`OpNonce`), published in `AdminOpProposed`. `execute_op(kind)` is
permissionless from `executable_at`; past `expires_at` it clears the op,
publishes `AdminOpExpired` and returns `Ok(())` so the removal persists,
without applying it. A failed execution reverts and leaves the op pending.
`cancel_op(kind)` (admin) publishes `AdminOpCancelled`. The op slots are their
own key space, separate from `PendingConfig`, `PendingPrice`, `PendingAgent`
and `PendingDataBudget`.

Instant, because they only reduce risk: `recall_from_yield`, `disable_yield`,
pausing, `set_data_global_cap` (only below the current ceiling, else
`PolicyLoosening`) and tightening through `propose_config`.

## Consequences

- Outside funders can back an agent. Their claim is enforced on-chain, and
  no trade against a pool can raise the price of their exit.
- Remaining risks, documented rather than solved:
  - **LP floor moved by rebalancing.** `min(reserve_yes, reserve_no)` rises
    when a trade pushes a skewed pool back toward 50/50. An attacker could
    rebalance, withdraw, then trade back. The gain is bounded by the LP
    floor's movement times the attacker's share of the vault, and it costs
    two trading fees plus slippage. It is not free, but it is not zero.
  - **Fee sweeps.** `collect_market_fees` (admin) raises NAV for every
    shareholder at the moment fees arrive. A depositor who knows a sweep is
    imminent gets a slightly better entry. Sweep often.
  - **Migration timing.** The admin controls when the announced migration is
    executed after the depositor exit window; successor shares compensate the
    old vault for every migrated floor value.

  - **Unindexed positions** (pre-migration, or received from a predecessor)
    are valued at zero until redeemed.
- Agent activity is capped at 12 markets with open capital at once.

## Queue servicing from Blend (#366)

Queued withdrawal tickets are no longer hostage to whatever idle collateral
happens to be outside Blend. A permissionless keeper entrypoint
(`treasury.rebalance_yield`) recalls idle up to the liquidity policy's target
whenever `QueueReserved > 0` or idle is below the low watermark — partially,
when the pool is thin — and then serves the queue head-first through the same
FIFO window drain that deposits and settlements use. Every spend path
(`agent_buy(_v2)`, `agent_create_market*`, admin `withdraw`) runs one
spendability check that recalls `amount + QueueReserved − idle` before
refusing, so an agent trade cannot strand a ticket behind a
`CapitalReserved` failure that a recall would have cured. See
[ADR 0006](0006-blend-integration.md) for the policy bands, partial recalls
and venue impairment.

