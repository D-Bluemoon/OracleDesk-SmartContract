# Agent runtime (agentd)

`agents/runtime/` turns the one-shot maker, trader, and inventory CLIs into one
long-running, supervised process.

```bash
cd oracledesk-stellar/agents
npm run agentd                         # maker, trader, and inventory continuously
npm run agentd -- --once               # each task exactly once, then exit
npm run agentd -- --tasks trader       # a subset
npm run agentd -- --tasks availability # opt-in trace availability service (#325)
npm run agentd -- --config agentd.json # env-style overrides from a JSON object
npm run market-maker                   # unchanged: the maker task, once
npm run trader                         # unchanged: the trader task, once
```

## What it guarantees

| concern | mechanism |
|---|---|
| **Overlapping runs**, e.g. cron firing again before the previous run finished | Each task loops as *run, then sleep* (`intervalMs` ± `jitterMs`), so a slow tick delays the next one instead of stacking. |
| **Two copies on one key**, which race on the sequence number and double-spend the daily budget | A single-instance lease: `.agent-state/agent.lock` holds `{pid, host, startedAt, heartbeatAt}`. It is created exclusively and heartbeated every `LEASE_HEARTBEAT_MS`. A second instance exits with **75** (EX_TEMPFAIL). The lock is taken over only when it is **stale**: its heartbeat is older than `LEASE_TTL_MS` and its owner is gone (a dead PID on this host, a PID started before the last boot, or any host for a stale heartbeat from another machine). A holder that loses the lease stops with exit 1. |
| **Maker and trader sharing a source account** | Every adapter submission goes through `ctx.submit`, scheduled per source account (#479): submissions on the same account serialize on its sequence number, different accounts run concurrently. Queued work is ordered by priority (`protective` > `trade` > `normal` > `background`), then earliest deadline, then FIFO; a submission whose `deadlineMs` passed before reaching the lane head is dropped with `DeadlineMissedError` (logged `SUBMIT_DEADLINE_MISSED`, never counted as a task failure). Tasks default to the `"default"` lane; agentd sets `sourceAccount` to the agent address, so the watcher and the availability reporter get their own lanes. |
| **The trader buying into a market the maker hasn't revealed** | The maker marks the question *creating* before submitting the create, then the market *created* once the id is known, then *revealed* after its spec reveal. The trader skips our own markets (creator = our treasury) until they are *revealed*. It also takes a per-market advisory lock while it decides and trades. Other creators' markets follow the chain-state rules only. |
| **Killed mid-submission** | `SIGTERM`/`SIGINT` stop scheduling and wake sleeping loops. Abort reaches only pre-submit steps: a submission already handed to the adapter is never interrupted. The runtime waits up to `SHUTDOWN_GRACE_MS`, flushes state and releases the lease. If a submission is *still* in flight at the deadline, it logs `SHUTDOWN_WITH_INFLIGHT` with the pending intents, **keeps** the lease (so no replacement can double-submit before the TTL proves this process gone) and exits 1. A second `SIGINT` forces exit 130. |
| **Trade with no published trace** | Before every submission the state records an *intent*, and *done* after. Each trace is queued as *pending* before `publish_trace` and marked *published* after, and every tick retries pending traces first. Processed signals are deduplicated by `sha256(source, observedAt, question)`. |
| **Crash loops** | A failing task backs off exponentially (`BACKOFF_BASE_MS` × 2ⁿ, capped at `BACKOFF_MAX_MS`), and the backoff resets on success. The process circuit opens, logging `CIRCUIT_OPEN` and exiting 1 so the supervisor reacts, after `MAX_CONSECUTIVE_FAILURES` in a row from one task, or `MAX_FAILURES_IN_WINDOW` failures across tasks within `FAILURE_WINDOW_MS`. |
| **Misconfiguration** | `AGENT_MODE` must be exactly `dry-run` or `live` (unset means dry-run). Anything else exits **2**, where it used to fall through to the live path. Mixing modes in one process is rejected. |
| **Kill switch** | One persistent marker stops every task immediately, cancels unsent envelopes, blocks new submissions before and after taking the mutex, and makes a tripped daemon refuse to start. Contract-error, risk, operator and drawdown triggers all use the same path. The local stop never waits for RPC; the on-chain `agent_halt` retries independently with capped backoff. |

State lives in `AGENT_STATE_PATH` (default `./.agent-state/state.json`,
gitignored). It is versioned and keyed by treasury contract id, so a testnet
redeploy starts clean. Writes are atomic (temp file, fsync, rename), debounced,
and forced after every submission. Dry-run uses in-memory state: a rehearsal
never marks real work as done.

A create or trade that fails after its intent was recorded is left as
*intent*: it may or may not have landed, so it is never blindly retried. The
transaction journal or an operator reconciles it. Until the
commit/reveal flow is wired into the maker (`MakerDeps.reveal`), its markets
stay *created*, and the trader correctly leaves them alone.

Each task run logs one JSON line (`TASK_OK` / `TASK_FAILED` with the task
name and duration), plus decision and submission events.

Every live send must happen inside a `ctx.submit` call: agentd-built
adapters set `requireSubmitScope`, and the adapter throws `NotSubmittedError`
(wrapping `OutsideSubmitError`) if a send is attempted outside a submission —
for example a task calling an adapter method directly instead of scheduling
it. One-shot CLIs (`bin/trader.ts`, `bin/unwind.ts`, …) have no runtime and
leave the check off.

## Kill switch

```bash
npm run agentd -- kill --reason operator --detail "incident 123"
npm run agentd -- rearm --operator alice
```

`kill` writes an fsynced marker file (`AGENT_KILL_FILE`, default
`.agent-state/KILLED`) and signals the PID recorded in `.agent-state/agent.lock`
with `SIGUSR2`. The daemon also polls the marker every second. Valid reasons are
`operator`, `risk`, `errors`, `drawdown` and `external` (a Backend
`agent_controls` pause, see below). A killed daemon exits **3** and
will not start tasks again until an operator explicitly runs `rearm`.
`rearm` refuses while the external source still reports a pause.

The default task set includes a 30-second `guard` task that calls
`drawdown_status()` and trips on `tripped`. The trader calls
`evaluateAgentRisk` before each buy and trips on model violations. Repeated
contract errors trip with `errors`. Unsigned envelopes are never sent; the
transaction journal records a `cancelled` stage for envelopes stopped before
broadcast, while already submitted envelopes are polled to a terminal state.

Once the local halt completes, a live daemon schedules `agent_halt` outside the
task loops. It retries with exponential backoff capped at 60 seconds and keeps
its pending state in `AGENT_STATE_PATH`, so it resumes after a restart. It
finishes when `get_agent` shows no `ROLE_CREATE | ROLE_TRADE`. Dry-run writes
the marker and stops locally but never calls the chain. After the keeper has
settled remaining positions, an admin restores rights with `set_agent` followed
by `execute_agent` after `config_delay`.

## Exit codes

| code | meaning |
|---|---|
| 0 | clean stop, or `--once` succeeded |
| 1 | task failure (`--once`), circuit open, lease lost, or shutdown with submissions in flight |
| 2 | bad configuration (`AGENT_MODE`, arguments, env values) |
| 3 | killed; re-arm explicitly before restarting |
| 75 | lease held by another live instance; retry later |
| 130 | forced by a second `SIGINT` |

## systemd

```ini
# /etc/systemd/system/oracledesk-agentd.service
[Unit]
Description=OracleDesk agent daemon
After=network-online.target
Wants=network-online.target

[Service]
WorkingDirectory=/opt/oracledesk/oracledesk-stellar/agents
EnvironmentFile=/opt/oracledesk/oracledesk-stellar/.env
ExecStart=/usr/bin/npx tsx bin/agentd.ts
Restart=on-failure
RestartSec=30
# 75 means another instance holds the lease: retry, but don't count it as a crash.
RestartPreventExitStatus=2
SuccessExitStatus=0
KillSignal=SIGTERM
# Must exceed SHUTDOWN_GRACE_MS (default 30s), or systemd SIGKILLs mid-submission.
TimeoutStopSec=60
User=oracledesk

[Install]
WantedBy=multi-user.target
```

`RestartPreventExitStatus=2` stops systemd from restart-looping on a
configuration error. Exit 1, from the circuit breaker, is restarted after
`RestartSec`, which is the cool-down.

## Docker

```dockerfile
STOPSIGNAL SIGTERM
CMD ["npx", "tsx", "bin/agentd.ts"]
```

Run with `docker run --stop-timeout 60 ...` (or `stop_grace_period: 60s` in
Compose), which must be greater than `SHUTDOWN_GRACE_MS`. Mount
`.agent-state/` on a volume so state and the lease survive container
restarts. Use exec-form `CMD`, so the signal reaches node rather than a shell.

## Environment

| variable | default | meaning |
|---|---|---|
| `AGENT_MODE` | `dry-run` | `dry-run` or `live`; anything else exits 2 |
| `AGENT_STATE_PATH` | `./.agent-state/state.json` | state file; the lock defaults to `agent.lock` beside it |
| `AGENT_LEASE_PATH` | (beside the state) | lock file path |
| `AGENT_LEASE` | | `none` disables the lease; only use it when exclusivity is guaranteed elsewhere. `pg` keys the row `treasury-agent:<agent address>` (#487) |
| `AGENT_OWNERSHIP` | `exclusive` | `exclusive` refuses live startup as an address in `deployments.backend_agents`; `shared-db` coordinates through the shared Postgres (see [Ownership and external pause](#ownership-and-external-pause-487)) |
| `AGENT_CONTROLS_PG_URL` | | Backend database holding `agent_controls`; required by `shared-db`, optional pause channel otherwise |
| `AGENT_CONTROLS_POLL_MS` | 5000 | minimum interval between `agent_controls` reads |
| `LEASE_TTL_MS` / `LEASE_HEARTBEAT_MS` | 60000 / 10000 | staleness threshold / heartbeat period |
| `MAKER_INTERVAL_MS` / `MAKER_JITTER_MS` | 300000 / 15000 | maker schedule |
| `TRADER_INTERVAL_MS` / `TRADER_JITTER_MS` | 60000 / 5000 | trader schedule |
| `EXIT_ENABLED` | `0` | enables the trader's exit pass (see [Trader exits](#trader-exits)); off by default, see the simulation result |
| `EXIT_TAKE_PROFIT_BPS` / `EXIT_STOP_LOSS_BPS` | 2500 / 2000 | exit value vs cost basis that takes profit / stops out |
| `EXIT_REVERSAL_BPS` | 300 | edge reversal: held side's fair value + uncertainty this far below the price |
| `EXIT_PRECLOSE_SECS` / `EXIT_PRECLOSE_KEEP_BPS` | 1800 / 5000 | pre-close window and the fraction of the position kept through it |
| `EXIT_HYSTERESIS_BPS` | 200 | a stop-loss also needs the belief this far below the entry price |
| `EXIT_COOLDOWN_SECS` | 600 | no second exit, and no re-entry, in a market for this long |
| `EXIT_IMPACT_MARGIN_BPS` | 50 | exits move the price by at most the treasury `max_impact_bps` minus this |
| `EXIT_MIN_STROOPS` | 1000000 | an impact-clamped exit smaller than this waits for the next tick |
| `EXIT_LIMIT_TOLERANCE_BPS` | 200 | `limit_price_bps` = min(fair − this, the sale's average price) |
| `SHUTDOWN_GRACE_MS` | 30000 | how long shutdown waits for in-flight work |
| `BACKOFF_BASE_MS` / `BACKOFF_MAX_MS` | 1000 / 300000 | per-task failure backoff |
| `MAX_CONSECUTIVE_FAILURES` | 8 | consecutive failures of one task that open the circuit |
| `MAX_FAILURES_IN_WINDOW` / `FAILURE_WINDOW_MS` | 20 / 600000 | failures across tasks that open the circuit |
| `STATE_FLUSH_DEBOUNCE_MS` | 250 | state write debounce |
| `MARKET_CLOSE_IN_SECS` | 3600 | close time of markets the maker creates |
| `WATCHER_ENABLED` | `0` | enables the `watcher` task (see [Proposal watcher](#proposal-watcher)) |
| `WATCHER_SECRET_KEY` | | the watcher's own key. Never falls back to `AGENT_SECRET_KEY`, and a treasury agent's key is refused |
| `WATCHER_INTERVAL_MS` | 15000 | watcher schedule |
| `WATCHER_MIN_CONFIDENCE_BPS` | 9500 | dispute only at or above this confidence |
| `WATCHER_MIN_LEAD_SECS` | 60 | refuse to sign with less ledger time than this left in the window |
| `WATCHER_MAX_BOND_STROOPS` | 500000000 | largest bond escrowed in one dispute |
| `WATCHER_BUDGET_STROOPS` | 1000000000 | largest total bond at risk at once |
| `WATCHER_MAX_DISPUTES_PER_DAY` | 5 | disputes opened per UTC day |
| `WATCHER_VERDICTS_FILE` | `./watcher-verdicts.json` | operator verdicts for the manual source |
| `WATCHER_IPFS_GATEWAY` | | gateway used to fetch metadata and evidence traces (`local://` URIs need none) |
| `TRACE_STORE` | `local` dry-run / `ipfs` live | store selected by `createTraceStore`; live refuses `local` without the override below |
| `TRACE_CHAIN_MODE` | `legacy` | `legacy` or `chained`; see [Chained and signed traces](#chained-and-signed-traces-349). Switching an agent to `chained` cannot be undone |
| `TRACE_SIGNING_SECRET` | | dedicated `S...` key that signs trace attestations locally. Refused if it equals `AGENT_SECRET_KEY` |
| `TRACE_SIGNER_URL` / `TRACE_SIGNER_PUBKEY` | | remote trace signer and its public key (`G...` or hex); use instead of `TRACE_SIGNING_SECRET`, not with it |
| `TRACE_PUBLISH_BATCH` | 10 | most chained traces published per drain (1–100) |
| `ALLOW_LOCAL_TRACE_STORE` | `0` | set to `1` to deliberately publish `local://` CIDs in live mode |
| `IPFS_KUBO_API_URL` / `IPFS_KUBO_AUTH` | | raw-leaf `/api/v0/add` provider used for uploads and re-pins |
| `IPFS_PINNING_ENDPOINT` / `IPFS_PINNING_TOKEN` / `IPFS_PINNING_ORIGINS` | | optional Pinning Service API provider; needs a serving origin |
| `IPFS_MIN_PINS` / `IPFS_PIN_RETRIES` / `IPFS_PIN_TIMEOUT_MS` | 1 / 3 / 60000 | pin quorum and retry policy |
| `IPFS_GATEWAY_URL` / `TRACE_ARCHIVE_DIR` | `https://ipfs.io/ipfs` / `./.trace-archive` | verification gateway and local archive of verified bytes |
| `AVAIL_GATEWAYS` | `IPFS_GATEWAY_URL` | comma-separated gateways the availability task probes |
| `AVAIL_REPORTER_SECRET` | | dedicated `S...` key for `report_unavailable`; required in live mode, never a trading key |
| `AVAIL_BATCH` / `AVAIL_CONCURRENCY` | 25 / 4 | traces probed per tick and parallel probes |
| `AVAIL_FLAG_AFTER_SECS` / `AVAIL_FLAG_AFTER_PROBES` | 21600 / 3 | time and distinct-tick thresholds before flagging |
| `AVAIL_MIN_TOGGLE_SECS` | 86400 | minimum interval between reporter toggles (mirrors the registry) |
| `AVAIL_INTERVAL_MS` / `AVAIL_JITTER_MS` / `AVAIL_TIMEOUT_MS` / `AVAIL_MAX_BYTES` | 900000 / 5000 / 30000 / 1048576 | task schedule and probe limits |
| `RESTORE_MAX_FEE_STROOPS` | `100000000` | maximum restore rent charged to one action |
| `RESTORE_DAILY_BUDGET_STROOPS` | `300000000` | maximum restore rent per task per UTC day (persisted) |
| `RESTORE_MAX_RETRIES` | `2` | re-simulations after an entry archives between simulation and apply |
| `VOL_ESTIMATOR_ENABLED` | `0` | price-rule fair-value estimator (see [Fair value for price markets](#fair-value-for-price-markets)) |
| `VOL_LIVE_ENABLED` | `0` | allow the estimator in live mode; needs a passing calibration report |
| `VOL_ESTIMATOR` | `ewma` | `ewma` (λ = 0.94 per slot) or `garch` (GARCH(1,1)-lite) |
| `VOL_HISTORY_SLOTS` | 96 | feed records read for volatility |
| `VOL_HYBRID_FEED_FAILURE_BPS` | 200 | hybrid markets: probability the price leg fails and signers decide |
| `VOL_CALIBRATION_REPORT` / `VOL_CALIBRATION_REPORT_HASH` | | report from `bin/calibrate-volatility.ts` and its sha256 |

## Trader exits

Before #342 the trader bought and held every position to resolution. With
`EXIT_ENABLED=1` each trader tick first runs an exit pass
(`runtime/tasks/trader-exit.ts`) over every open market the treasury holds,
including markets inside the buy-side close window, and only then the buy
pass (which is skipped while `openingsAllowed` is false; exits are not).

- **Rules** (`core/exit.ts`, `evaluateExit`, pure): cooldown, then pre-close
  (reduce to `EXIT_PRECLOSE_KEEP_BPS` of the position), take-profit, stop-loss
  (needs both the PnL threshold *and* the belief below the entry price by
  `EXIT_HYSTERESIS_BPS`, so noise alone never stops out), and edge reversal
  (sized by `sizeSell`'s Kelly rebalancing). PnL uses the *exit value*, the
  collateral the curve actually returns for the shares, fee included, never
  the mid price.
- **Sizing** (`sizeExit`): the share count is binary-searched down until the
  sale moves the price by at most `max_impact_bps − EXIT_IMPACT_MARGIN_BPS`
  (read from the treasury's `get_price_policy`), never more than held;
  `max_shares_in` is the quote plus the policy slippage, capped at the shares
  held. An exit clamped below `EXIT_MIN_STROOPS` waits, which unwinds a large
  position over several ticks.
- **Cost basis** is kept per market in state (`positions`), updated on
  confirmed buys and sells. A position with no record (for example after a
  state reset) is reconciled from the TWAP or spot price and flagged
  `approx`.
- **Traces:** every exit publishes a `sell` trace (rule, PnL, exit value,
  limit) before `agent_sell_v2` is submitted, and stays pending until pinned,
  like buys.
- **Soft rejections:** `PriceOutOfBand`, `PriceImpactExceeded`,
  `SlippageExceeded`, `MarketCoreSlippageExceeded` and `Paused` log
  `TRADER_EXIT_REJECTED`, back the market off and do not fail the task;
  anything else propagates to the runtime's backoff.
- At most one exit per market per tick, and no buy in a market that exited
  this tick or is in its cooldown (`TRADER_SKIP_RECENT_EXIT`).

The exit policy is **off by default**: in the simulator it lowers PnL
variance but loses money on average against holding (see
[simulation.md, experiment D](simulation.md#d-trader-exit-policy-hold-vs-exit)).

## Fair value for price markets

Price-mode markets resolve mechanically from a committed Reflector feed, so
their fair value is computed, not guessed (#331, completing #112). The
trader asks its fair-value sources in order for every candidate market; a
market no source can price is **not traded**. There is no fallback to the
market's own price (zero edge by construction), and `FAIR_VALUE_BPS` is
accepted only in tests and dry-run.

The volatility estimator (`core/strategies/price-fair-value.ts`) handles any
market whose revealed resolver spec is `Price`, `PriceScaled`, `PriceTwap` or
`Hybrid` (price leg):

1. **Spec.** `StellarAdapter.revealedPriceRule` reads the four resolver
   entries with one `getLedgerEntries` call.
2. **Feed.** `core/reflector.ts` simulates `decimals()`, `resolution()`,
   `lastprice(asset)` and `price(asset, ts)` (never signs), with per-call
   timeouts and an LRU of historical records. Prices stay `bigint` in feed
   decimals, and `ScaledPriceConfig` thresholds use the resolver's
   `max(feed_decimals, threshold_decimals)` rule exactly.
3. **Grid.** `core/strategies/grid.ts` mirrors the resolver's
   `read_feed_on_grid` and `twap_outcome` as pure functions; shared vectors in
   `docs/vectors/price-grid-v1.json` pin the slot choice and floored TWAP.
4. **Volatility.** EWMA (default) or GARCH(1,1)-lite on per-slot log
   returns; steps longer than four slots are skipped and reported. Fewer
   than 20 returns, or a feed staler than the rule's `max_staleness`
   (`max_gap` for TWAP), gives no estimate. A flat series is clamped to a σ
   floor with wider uncertainty.
5. **Pricing.** A driftless lognormal digital on the grid: τ is the exact
   slot count from the latest record to the slot covering `close_time`, and
   `Above`/`AtOrAbove` differ by exactly one feed tick. TWAP rules weight the
   realised samples exactly as the resolver does and moment-match the future
   weighted sum (Turnbull–Wakeman/Levy), applying the resolver's floor before
   comparison. Hybrid markets are shrunk toward 50% by
   `VOL_HYBRID_FEED_FAILURE_BPS`.
6. **Uncertainty.** The delta method on σ's standard error plus a 100 bps
   floor becomes `Belief.uncertaintyBps`, so sizing shrinks automatically
   when σ is poorly estimated (it replaces the static `FAIR_UNCERTAINTY_BPS`
   for estimated markets).

**Traces.** Trader buy traces are schema v2 when pool and ledger data are
available, and `inputs.fairValue.model` records every input: feed, asset,
decimals, resolution, grid slot, spot, threshold, direction, σ and its
standard error, τ, realised TWAP samples and future slots, and every price
point read. `replayFairValue(trace)` (`core/fair-value-replay.ts`) recomputes the bps
from the model; the same `priceModel` function prices live estimates.

**Calibration gate.** Live use needs evidence that the model is calibrated:

```bash
cd agents
npx tsx bin/calibrate-volatility.ts --csv xlm-usd.csv --out ../docs/calibration/ --asset XLM-USD
# markets=… brier=… baseline=…
# VOL_CALIBRATION_REPORT_HASH=<sha256>
```

The input is a `ts,price` CSV exported from feed or exchange history
(Reflector keeps only a short window on chain). The tool builds synthetic
`AtOrAbove` markets at several thresholds and lead times, estimates each
using only earlier history, resolves them with the grid mirror, and writes
Brier score, log loss and a 10-bucket reliability table as JSON and
markdown. The baseline is a persistence forecast (is the spot already past
the threshold?), standing in for a market price that only tracks spot. With
`VOL_LIVE_ENABLED=1`, startup fails unless `VOL_CALIBRATION_REPORT` hashes to
`VOL_CALIBRATION_REPORT_HASH` and its Brier score beats the baseline.

## Proposal watcher

An optimistic oracle is only as safe as its challengers. For a
`SignersDisputable` market, a signer quorum *proposes* an outcome and anyone
may `dispute` it inside `dispute_window` by escrowing `dispute_bond`; if nobody
does, `finalize_signers` settles the market on the proposal. The `watcher` task
(`runtime/tasks/watcher.ts`) is the challenger:

```
npm run agentd -- --tasks watcher        # WATCHER_ENABLED=1, WATCHER_SECRET_KEY=S...
```

**What it does.**

1. A dedicated `EventSubscriber`/`Dispatcher` (own checkpoint directory, so it
   never shares a cursor with `trader --follow`) follows `ResolutionProposed`,
   `Disputed`, `DisputeSettled` and `ResolutionFinalized`.
2. For each proposal it reads the market's *committed* `DisputableSignerConfig`
   (window, bond, escalation timeout) from the resolver. Non-disputable markets
   are ignored.
3. It evaluates the proposal against the `OutcomeSource`s once as soon as it is
   seen and again at `deadline - 2 * WATCHER_MIN_LEAD_SECS`, and retries a tick
   after a source failure. Sources are combined only when they agree; any
   disagreement is an alert, never a dispute.
4. `core/dispute-policy.ts` decides (below). If it says dispute, the task
   re-reads `state()`, the proposal and the latest ledger close time, builds a
   reasoning trace (`action: "other:dispute"`, with the proposal, verdict,
   sources, exposure and bond), stores and publishes it, and only then submits
   `dispute` through `ctx.submit` under the market's lock.
5. It follows the dispute: `expire_dispute` once `opened_at +
   escalation_timeout` has passed, and `claim_dispute_bond` when the payee is
   the watcher.

**Sources** (`core/outcomes/`):

| source | covers | confidence |
|---|---|---|
| `PriceRuleSource` | markets whose metadata declares a `price_question` (`reflector`, `asset`, `threshold`, `direction`, `closeTime`, `maxStaleness`) | reads the same Reflector record as the resolver's `read_feed_on_grid` (close time rounded down to the oracle's resolution, walking back inside `max_staleness`, at most 12 records). Within one feed tick of the threshold the confidence is 0; it rises to 9900 bps at a 1 % margin. A missing close-time record (retention) is confidence 0 |
| `EvidenceTraceSource` | markets with attestation-linked evidence traces | verifies each trace against its on-chain hash; majority conclusion of the verified traces, confidence from the share that agree (capped at 9500; needs at least two) |
| `ManualSource` | anything else | `watcher-verdicts.json`, re-read on every call: `{ "<market id>": { "outcome": "No", "confidenceBps": 10000, "note": "..." } }` |

**Decision rule.** A correct dispute only *refunds* the bond (the resolver
pays no reward); a wrong one forfeits it to market-core's treasury. The watcher
therefore profits only by protecting positions the treasury already holds, and
disputes only when all of these hold:

```
verdict.outcome != proposal.outcome
verdict.confidenceBps >= WATCHER_MIN_CONFIDENCE_BPS
protected * p > bond * (1 - p)             p = confidenceBps / 10_000
bond <= budget available                   (per-dispute cap, total budget, wallet balance, daily count)
secondsLeft(ledger time) >= WATCHER_MIN_LEAD_SECS
```

`protected` is how much more the treasury is paid if the verdict settles than
if the proposal does (YES/NO shares held, or its cost basis for `Invalid`). It
is evaluated in integer stroops with a strict inequality, so ties and rounding
go toward not disputing.

**Timing.** The window is ledger time, but RPC event delivery lags. The task
never trusts an event's age: every tick re-reads `state()`, the proposal and
`getLatestLedger().closeTime`, so a cancelled proposal, a re-proposal or
another party's dispute is noticed even if no event arrives. Simulation runs at
the next ledger's timestamp, so `WATCHER_MIN_LEAD_SECS` (default 60) leaves
well over two ledgers plus inclusion time. `candidates` (markets the treasury
holds) lets a tick rediscover a pending proposal whose event was lost.

**Bonds.** `core/bond-budget.ts` keeps one record per disputed market in the
state store (`committed = at risk + refunded + forfeited`), so a restart never
forgets a locked bond. A submission that may have landed keeps its bond
committed and is reconciled against `Dispute(id)` on the next tick; one that
certainly did not is released. Another party disputing first (`DisputeActive`)
counts as success: nothing is spent and their dispute is followed.

**Prerequisites.** The watcher key needs collateral for bonds and must be
registered with the reasoning registry (`register_agent`), because the trace is
published before the dispute. It never acts as an escalation member and does
not change bond economics.

## Chained and signed traces (#349)

With `TRACE_CHAIN_MODE=chained`, the maker, trader, inventory, watcher and
arbitrage tasks publish every trace with `publish_chained_trace_signed`. Each
trace names the one before it and carries an Ed25519 attestation, so a reader
can detect a dropped, reordered or forged decision without trusting the
registry admin.

**Queue.** `recordPendingTrace` is the only way to enqueue a trace. It ignores a
trace hash that is already queued and stamps a monotonic `enqueuedAt`.
`publishChain` drains the publishing agent's own traces, oldest first. Agents
with different addresses have separate chains and separate state.

**Recovery.** The chain head is stored under `traceChain` by agent address and
flushed after every submission. If the process dies between a submission and
that flush, the next publish fails with `ChainHeadMismatch`. The publisher then
reads `agent_chain_head`. If the head hash is a pending trace's hash, that trace
already landed and is marked published. Otherwise the publisher adopts the
on-chain head and retries once.

**Failures.** A trace that fails registry validation (for example `EmptyCid`,
`CidTooLong` or `UnknownMarket`) is marked `rejected`. It used no sequence
number, so later traces continue. Any other error leaves the trace pending with
exponential backoff and stops the drain, which keeps the order. The trader does
not buy while its trace is unpublished.

**Signing key.** The trace key is separate from the transaction key. Both the
local and the remote signer refuse any message that is not a well-formed
`oracledesk-trace-v1` attestation. The remote signer receives
`POST {"message": "<hex>"}` and answers `{"signature": "<hex>"}`; the signature
is verified locally before use.

**Switching an agent over.**

1. Check that the deployed registry has `agent_chain_head`. An older deployment
   has to be upgraded first; until then it only works in `legacy` mode.
2. Bind the trace key to the agent with `add_signing_key`.
3. Set `TRACE_CHAIN_MODE=chained` and one of the two signer options.
4. Restart. `agentd` in live mode refuses to start if the key is not bound, and
   logs `TRACE_CHAIN_ENABLED` when it is.

After the first chained trace the registry refuses unchained ones from that
agent, so going back to `legacy` also stops `agentd` at startup. Dry-run never
signs or submits; it logs `TRACE_CHAIN_DRY_RUN` with the sequence number it
would have used.

**Decision traces.** The registry has no entrypoint that takes a decision hash,
chained or not. In chained mode the trader's buy traces are chained and signed
like any other, and the decision hash stays in local state.

## Pending-trace isolation (#482)

In `legacy` mode `publishPendingTraces` never lets one stuck trace block the
others: it returns a `{ published, failed, dead, deferred }` report instead of
throwing, and each trace is handled independently.

- **Terminal errors** (`TERMINAL_TRACE_ERRORS`: `UnknownMarket`,
  `MarketClosed`, `CidTooLong`, `AgentNotActive`, …) mark the trace
  `rejected`; it is never retried. `AgentNotRegistered`/`AgentNotActive` also
  log `TRACE_AGENT_INACTIVE` at error, since every trace will fail the same
  way until the agent is fixed on-chain.
- **Transient errors** increment `attempts`, set `nextAttemptAt` to
  `now + min(TRACE_BACKOFF_BASE_MS * 2^(attempts-1), TRACE_BACKOFF_MAX_MS)`
  (defaults 30 s / 1 h) and are skipped until then. `TRACE_MAX_ATTEMPTS`
  (default 8) transient failures move the trace to `dead` with `lastError`
  logged as `TRACE_DEAD` at error.
- **Ambiguous failures.** A failure that was not a `NotSubmittedError` may
  have reached the network; before re-sending, the publisher calls
  `findTraceByHash` and marks the trace published (recovering the `traceId`
  decision traces need) when the registry already holds it.
- **`only`.** The trader and watcher publish their own trace with
  `{ only: key }`, which bypasses backoff and publishes just that trace, so
  trace-before-trade stays strict for the action at hand while unrelated
  stuck traces wait for their backoff. In `chained` mode `only` is ignored:
  strict enqueue order is a chain invariant.
- **`agentd traces`.** Lists `dead` and `rejected` traces (key, action,
  attempts, lastError/rejection). `agentd traces --requeue <key>` resets one
  to `pending` with `attempts: 0`. The command reads the treasury scope from
  the deployment record, so it works while the daemon is down.

**Audit.** This walks an agent's chain from genesis and checks every link and
signature locally. It exits 1 if a link is broken, a signature is invalid or a
trace is unsigned:

```bash
npx tsx bin/audit.ts chain <agent-address>
```

## Trace availability (#325)

An audit trail is only useful while its bytes can be fetched. The `availability`
task is **off by default** and is enabled only with
`--tasks availability` (it can be combined with the other tasks):

```bash
npm run agentd -- --tasks availability          # dry-run: logs intended flags
AGENT_MODE=live AVAIL_REPORTER_SECRET=S... \
  npm run agentd -- --tasks maker,trader,availability
```

Every entrypoint now builds its trace store through
`core/trace-store-factory.ts`, so live mode publishes IPFS CIDs by default;
`ALLOW_LOCAL_TRACE_STORE=1` is the only way to publish a `local://` CID.
`IpfsTraceStore.put` archives the exact verified bytes under
`TRACE_ARCHIVE_DIR` after enough providers pin them and the gateway serves
bytes hashing to the recorded trace hash.

Each tick the task:

1. reads a persisted `availability/checkpoint` cursor and probes the next
   `AVAIL_BATCH` registry trace ids (bounded parallelism `AVAIL_CONCURRENCY`);
   the cursor is saved **only after** all results are recorded, so a crash
   re-probes rather than skips;
2. verifies every fetch: raw CIDv1/sha2-256 against the CID multihash, and
   legacy dag-pb against the on-chain `trace_hash` without decrypting the
   envelope. A gateway serving wrong bytes is reported as `mismatch`
   immediately, with the gateway named in the log;
3. re-pins from `TRACE_ARCHIVE_DIR` through the **same** `PinProvider`s that
   published the trace, then re-probes to confirm recovery. Archived registry
   entries (`get_trace` restore requirement) and `local://` CIDs are logged and
   never flagged;
4. raises `report_unavailable` only after a trace has failed for at least
   `AVAIL_FLAG_AFTER_SECS` and across `AVAIL_FLAG_AFTER_PROBES` distinct ticks.
   A later successful probe clears the flag with `clear_unavailable`. Both
   submissions go through `ctx.submit`, and dry-run never submits.

The reporter signs with `AVAIL_REPORTER_SECRET`, a dedicated key that must be
registered on reasoning-registry by the admin
(`set_availability_reporter(reporter, true)`). It is checked at startup against
the deployment's `agent`, `agents.maker` and `agents.trader` addresses, so an
operator cannot accidentally give the availability task a trading key.
`clear_unavailable` can only deactivate an `unavail` flag raised by that same
reporter; admin flags are untouched. x402 does **not** run a monitor: the old
`x402/trace-availability-monitor.ts` scanner was dead code with no integrity
check and no bytes to re-pin, and has been removed in favour of this task.

## RPC endpoints (#359)

`STELLAR_RPC_URLS` lists RPC endpoints in priority order, comma-separated
(http(s) only, duplicates dropped). It takes precedence over
`STELLAR_RPC_URL`, which still works for a single endpoint; `rpcUrl` in the
config is the first entry.

At startup every endpoint's network passphrase is checked. An endpoint
serving another network always stops a live start. An unreachable endpoint is
logged as a warning while at least one other endpoint answers, and stops a
live start only when none do. The contract-instance check runs on the first
endpoint that answered.

`stellar/rpc-pool.ts` provides the pool the adapter, state reader and event
subscriber will route through:

- **High-water mark.** The pool keeps the highest `latestLedger` it has
  accepted and refuses (`StaleResponseError`) any response more than
  `maxLagLedgers` (default 1) behind it. Persist it through a
  `HighWaterStore` so a restart onto a lagging provider cannot move decisions
  back in time.
- **Scoring.** `pick()` prefers endpoints that are up, then not lagging, then
  the lowest latency EWMA plus an error-rate penalty. A failed endpoint is
  skipped with exponential backoff and retried afterwards.
- **Sticky sessions.** `session()` pins one endpoint for a simulate-then-submit
  pair. On failure before signing, `failover()` moves to an untried endpoint
  and the caller re-simulates there; a simulation from another provider is
  never reused.

Wiring the pool into the adapter, submission polling, cross-checked reads and
the event subscriber follows separately.

## State archival

Soroban persistent entries can archive while a market's redemption window is
still open. Before every live submission the adapter now **prepares** the call:
it simulates, detects a restore requirement and prices it before signing.

- A Protocol 23 simulation carries an inline restore list in its transaction
  data. The rent estimate is the resource fee above the last non-restore
  simulation of the same method (or the whole fee when there is no baseline).
- If RPC returns a `restorePreamble`, the adapter journals a
  `RestoreFootprint` transaction as `${actionId}:restore` with `kind:
  "restore"`, submits it on the same source account, then **re-simulates** the
  action. The action record carries `dependsOn`; on restart,
  `TransactionJournal.resumableActions()` finds a confirmed (or hash-checkable)
  restore whose action was never confirmed and resumes it. A second restore is
  harmless on chain but is logged.
- `RESTORE_MAX_FEE_STROOPS` caps one action and `RESTORE_DAILY_BUDGET_STROOPS`
  caps one task per UTC day. Spend is persisted in the state store namespace
  `restore.spend`, so restarts cannot reset it. Over budget produces
  `NotSubmittedError("restore budget exceeded")` with the offending ledger keys
  in the log and in `onRestore` reports.
- A failure classified `archived_entry` (an entry archived between simulation
  and apply) is retried by fresh simulation up to `RESTORE_MAX_RETRIES`; the
  retry journal id carries `:retry-N`. Ambiguous submissions stay `uncertain`
  and are reconciled by hash at startup; unresolved entries block submission
  until resolved unless `AGENT_JOURNAL_FORCE=1`.
- Raw ledger reads check `liveUntilLedgerSeq` against the response's
  `latestLedger`. An archived entry is never returned as a live value: market
  reads surface a `market-archived` error, and `marketExposureState()` returns
  `{ archived: true }`.
- Read-only simulations report restores but never refuse a read; they surface
  archival to the caller. Temporary `Band(u64)` entries are not restorable and
  their absence is normal state. Restoring a whole contract instance is an
  operator job, not an agent budget item.

## Fees

In live mode the adapter reads `getFeeStats` before each submission and sets
the generated binding's `fee` / `timeoutInSeconds` from the configured
percentile for the action class (`trade`, `create`, `trace`, `maintenance`,
`protective`). `protective` covers deadline-critical calls that defend the
treasury — `dispute`, `expire_dispute`, `unwind_sell` — and any submission
queued with `priority: "protective"` (e.g. the watcher's dispute and its
trace).
The simulated Soroban resource fee is increased by `resourceMarginBps` before
signing. Per-transaction and persistent UTC-day caps are enforced; a JSON
`FEE_POLICY_FILE` can override any class, and `AGENT_FEE_PAYER_SECRET` names the
separate key that signs fee bumps.
Daily reservations are shared by all adapters in the process, flushed before
broadcast, and reconciled to the actual charged fee after confirmation.

Fee bumps keep the signed inner transaction and sequence number unchanged:
only the outer fee-bump envelope changes, so a bump has a new outer hash. The
transaction journal records both hashes plus the offered and charged fees;
`onFeeCharged` receives the same report for metrics. `txINSUFFICIENT_FEE`,
`txFEE_BUMP_INNER_FAILED` and `ResourceLimitExceeded` are classified as
retriable fee errors, while `txBAD_AUTH` and `txBAD_SEQ` remain terminal.

## Ownership and external pause (#487)

The Backend service can own treasury agent addresses listed in
`deployments.backend_agents`. Coordination has two modes
(`AGENT_OWNERSHIP`, see [ADR 0010](adr/0010-agent-runtime-ownership.md)):

- **`exclusive`** (default): live config refuses to start as a
  `backend_agents` address. Use dedicated agent keys.
- **`shared-db`**: agentd and the Backend share one Postgres. Requires
  `AGENT_LEASE=pg` and `AGENT_CONTROLS_PG_URL`. The lease row is keyed
  `treasury-agent:<agent address>`; agentd claims every address its tasks
  sign as in a `MultiLease` (sorted order, one `onLost`), and file leases use
  `agent-<address>.lock` beside the state file.

With `AGENT_CONTROLS_PG_URL` set, `BackendControlSource` polls the Backend
`agent_controls` table every `AGENT_CONTROLS_POLL_MS` and feeds pauses into
the kill switch before every send: maker answers `MARKET_MAKER`, the
trader family `TRADER`, the watcher `ALL`. An indefinite pause
(`pausedUntil` null) trips the switch persistently like an operator kill; a
timed pause or an unreadable table in live mode only refuses sends while
active (transient — no marker is written). Dry-run ignores an unreadable
table. `rearm` refuses while the Backend still reports a pause. The on-chain
halt uses an unguarded adapter so `agent_halt` still fires while paused.

`TraceKeyManager.registerNewKey` refuses to bind a signing key while the
agent has on-chain keys this process does not hold
(`SIGNING_KEY_FOREIGN`), and stops at the registry's
`MAX_AGENT_SIGNING_KEYS = 4` cap.

## Multi-host deployment

For multiple hosts, set `AGENT_LEASE=pg` and configure `AGENT_LEASE_PG_URL`.
The Postgres lease table is the authority for lease epochs; heartbeat expiry is
computed by the database clock, not by host clocks. `LEASE_TTL_MS` must exceed
the worst-case fence check to RPC `sendTransaction` gap.

Every newly acquired epoch first bumps the agent account sequence by
`LEASE_SEQ_WINDOW` (default 64) and waits for that transaction to confirm.
Old holders with envelopes signed in the consumed sequence range can no longer
apply. A stopped or paused holder is fenced again if it resumes after takeover.

Two runtimes contending for one lease — frozen at each submission stage, with
FileLease and PostgresLease variants — are pinned by the failover suite in
`agents/test/chaos/failover.chaos.test.ts`.

Channel accounts are not covered by this issue: each channel account must also
be bumped or re-keyed per epoch.

## Extending

A task is `{name, intervalMs, jitterMs?, mode?, run(ctx)}`. Its `ctx`
provides:
- `submit` for every transaction,
- `state` for cursors (write the intent before submitting),
- `locks` for market coordination,
- `signal`, to check between steps,
- `log` and `now`.

`Lease` is an interface: a shared backend for multiple hosts can replace
`FileLease` without touching the runtime. Event-driven wake-ups can later call
into the same loops instead of waiting out `intervalMs`.
## Inventory task

`inventory` scans open markets created by the treasury, verifies the local
inventory floor against `market_valuation`, publishes a trace, then submits a
bounded `agent_buy_v2` or `agent_sell_v2` under the market lock. It requires a
credential with `ROLE_TRADE` (normally the trader key); a maker-only key is
refused. Configure the exposure band and hedge budgets with
`MAKER_INVENTORY_MAX_DELTA_BPS`, `MAKER_INVENTORY_REBALANCE_BPS`,
`MAKER_HEDGE_MAX_STROOPS`, `MAKER_HEDGE_DAILY_STROOPS`, and
`MAKER_HEDGE_MIN_SECS_TO_CLOSE`.

## Arbitrage execution bounds (#368)

The cross-market arbitrage task (`runtime/tasks/arbitrage.ts`) submits every
leg and unwind through the treasury's bounded entrypoints —
`agent_buy_v2` / `agent_sell_v2` — never through legacy `agent_buy` /
`agent_sell`:

- **Limit prices.** Each leg's `limit_price_bps` is derived from the plan's
  own profit budget (`core/strategies/arb-limits.ts`, default
  `leg2-reserve` split: leg one keeps its quoted cost plus
  `ARB_MAX_LEG_LOSS`, leg two receives the remainder), computed against the
  leg's *minimum* share count so a fill at the minimum cannot trip
  `LimitPriceExceeded`, and capped by the treasury's on-chain price policy
  (`max_buy_price_bps`) read fresh each tick.
- **Deadlines.** Each submission recomputes `deadline = ledgerTime() +
  ARB_LEG_DEADLINE_SECS` (default 30 s) from the latest ledger close time,
  never from the planning snapshot. A `DeadlineExpired` or
  `LimitPriceExceeded` rejection is journaled as `leg1:expired` /
  `leg2:expired` and treated as a definitive non-fill — market-core checks
  both before any state change, so recovery performs no position
  reconciliation for them.
- **Re-sizing.** Leg two buys leg one's *actual* fill; its cost is
  recomputed exactly from fresh reserves (`leg2:resized`), and the re-sized
  plan must still clear `ARB_MIN_PROFIT_STROOPS` / `ARB_MIN_PROFIT_BPS` or
  leg one is unwound instead of hedged at a loss.
- **Bounded unwind.** The unwind never realizes below `ARB_UNWIND_FLOOR_BPS`
  of leg one's average cost; `ARB_UNWIND_ACCEPT_LOSS` relaxes that floor
  stepwise across `ARB_MAX_UNWIND_RETRIES` attempts. When even the largest
  partial sell cannot meet the floor, the executor journals
  `unwind:deferred` and leaves the position for the next tick rather than
  dumping into a thin pool; recovery resumes a deferred unwind with a fresh
  floor check.
- **Trace-before-action.** The plan trace (relation, graph hash, snapshots,
  plan, derived limits) is published and enqueued through the shared
  pending-trace queue before leg one; a result trace (action `sell` for
  unwinds) closes the plan afterwards.
- **Router preference.** With `ARB_USE_ROUTER=1` and a deployment that
  carries `contracts.router`, both legs are submitted atomically with
  per-leg limits and a single deadline; the two-leg path remains the
  fallback (`router:done` / `router:failed` journal steps).
- **agentd.** `npm run agentd -- --tasks arbitrage` runs the task; it is
  registered but off unless `ARB_ENABLED=1`.
