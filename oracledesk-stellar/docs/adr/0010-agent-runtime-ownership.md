# ADR 0010: Agent runtime ownership coordination

## Status

Accepted (#487).

## Context

Two runtimes can act as the same treasury agent: this agentd process and the
Backend service (`agents/backend`) may both hold `MAKER_SECRET_KEY` /
`TRADER_SECRET_KEY` identities during a migration, and nothing stopped them
from running at once. Consequences:

- Both sign with the same source account → sequence-number races, failed
  transactions and double-spent daily budgets.
- Both call `add_signing_key` on the reasoning registry; the registry caps an
  agent at `MAX_AGENT_SIGNING_KEYS = 4`, so two owners exhaust the cap and can
  retire each other's keys.
- The Backend has an `agent_controls` pause table
  (`ALL` / `MARKET_MAKER` / `TRADER`, `paused`, `pausedUntil`, `version`) that
  this runtime never consulted, so a Backend-side pause did not stop agentd.

## Decision

### Ownership modes (`AGENT_OWNERSHIP`)

- `exclusive` (default): in live mode, `loadAgentConfig` refuses to start when
  the signing address appears in `deployments.backend_agents`. Dry-run is
  unaffected.
- `shared-db`: for deployments where agentd and the Backend share one
  Postgres. Requires `AGENT_LEASE=pg` (the `agent_leases` row keyed
  `treasury-agent:<address>` is the only exclusivity fence) and
  `AGENT_CONTROLS_PG_URL` (the `agent_controls` table is the only pause
  channel). File leases cannot coordinate across hosts/databases.

### Per-address leases

`createLease(env, agentAddress)` keys the lease by agent address:
`treasury-agent:<address>` for Postgres, `agent-<address>.lock` for the file
lease. agentd claims every address its tasks sign as (maker → maker address,
trader/inventory/arbitrage/guard/availability → trader address, watcher →
watcher address) and holds them in a `MultiLease` acquired in sorted order
with a single `onLost` that aborts the runtime. `agentd kill` finds the PID by
scanning `agent-*.lock` files when no explicit `AGENT_LEASE_PATH` is set.

### External control source

`BackendControlSource` (`runtime/external-controls.ts`) polls `agent_controls`
through `AGENT_CONTROLS_PG_URL`, cached for `AGENT_CONTROLS_POLL_MS`
(default 5s), and implements `ExternalControlSource` consumed by
`KillSwitch.check()` before every send:

- Effective pause = newest `paused` row among the runtime's scopes and `ALL`
  whose `pausedUntil` is null or in the future.
- A timed pause (`pausedUntil` in the future) or an unreadable table in live
  mode returns a **transient** `external` reason: sends are refused while it
  is active but no marker or state is written, so the runtime resumes when
  the pause expires or the table is readable again.
- An indefinite pause (null `pausedUntil`) or — in live mode — an unreadable
  table trips the switch **persistently**: marker written, `onTrip` fires,
  exactly like an operator pause, so it survives a lost database connection.
- Dry-run never fails closed: an unreadable table is ignored.
- `agentd rearm` consults the source and refuses while the Backend still
  reports a pause.
- Scopes: maker → `MARKET_MAKER`, trader-family → `TRADER`, watcher → `ALL`,
  guard → none (it only reads drawdown state).
- New kill code `external` maps to on-chain halt reason `1` (operator); the
  treasury has no dedicated external-pause code.

### Halt must bypass the pause

`KillSwitch.check()` is also the adapter `beforeSend` guard, so a paused
switch would block `agent_halt` itself. agentd therefore keeps an unguarded
"halt adapter" (`real.haltAdapter`) used only by `startOnchainHalt`, so the
on-chain halt fires even while sends are paused or the switch is already
tripped.

### Signing-key ownership

`TraceKeyManager.registerNewKey` refuses (`SIGNING_KEY_FOREIGN`) when the
agent already has on-chain signing keys absent from local state, and refuses
at the `MAX_AGENT_SIGNING_KEYS = 4` cap before generating a new key.

## Consequences

- `exclusive` deployments need no Backend database; a stray Backend-owned
  address fails fast at config time.
- `shared-db` deployments get exactly-once execution per agent address and a
  single pause channel, at the cost of a hard dependency on the shared
  Postgres for liveness (fail-closed in live mode).
- Transient pauses never leave a persistent kill marker; operators rearm only
  after the Backend pause is lifted.
