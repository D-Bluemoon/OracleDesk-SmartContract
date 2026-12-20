# Testnet migration: generation 1 to generation 2

This runbook migrates the 97b144a-era live contracts to the develop contract suite without redeploying over generation 1.

## Preconditions

- A dry run has been completed against local Stellar/Soroban state.
- The old and new WASM are built and their hashes are recorded.
- `deployments/testnet-migration-plan.json` explicitly lists every market as `resolve`, `void`, or `leave`.
- `MOVE_CAPITAL_AMOUNT` has been reconciled from the snapshot and old treasury balance.
- Real-world operators hold and review the deployer, proposer, canceller, executor, emergency, and agent identities.

## Phases

1. **Freeze and snapshot**: pause the legacy treasury and write `snapshots/gen1-<ledger>.json`.
2. **Settle legacy markets**: use only legacy entrypoints and the reviewed plan. Do not infer resolution or void actions.
3. **Deploy generation 2**: preserve legacy contract IDs under `legacy`, set `schema: 2`, and skip treasury bootstrap funding.
4. **Move capital**: reconcile the legacy treasury, withdraw to the deployer, then deposit into generation 2.
5. **Register agents**: register the agent, maker, and trader identities in the new reasoning registry.
6. **Governance handover**: deploy or reuse the timelock, run `scripts/wire-timelock.sh`, then execute pending admin transfers after the timelock delay.
7. **Publish**: record WASM hashes, source commit, generation, and legacy retirement time in `deployments/testnet.json`.

After upgrading a deployed treasury, call `migrate_epochs(64)` until it
returns `0`: each call moves up to 64 `Epoch(n)` records from instance storage
into persistent storage and is permissionless, so any keeper can run it.
`epoch_migration_status()` returns `(cursor, current_epoch)` and reports a
cursor past the end once the migration is complete; new deployments start
already migrated.

The migration journal is `deployments/testnet-migration.json`. Completed steps are skipped on rerun. A step is successful only after its postcondition check passes.

## Custody-migration checks

When a treasury hands its book to a successor vault (`begin_migration` →
`migrate_markets` → `migrate_idle`):

- Read `migration_carried()` after every step. `reported` must be greater than
  or equal to `basis` before any withdrawals are encouraged; a lower value
  means the successor holds less than this vault sent it, and a higher one is
  capped away by NAV.
- A `MigrationCarriedCapped { reported, basis }` event means the successor is
  over-reporting. Stop, investigate the successor, and do not price burns at
  the inflated NAV until the report matches reality.
- `basis` is zero until assets actually move, and `cancel_migration` only
  works in that `Announced` phase.

## Rollback

- Before generation 2 deployment: unpause the legacy treasury and stop using the reviewed settlement plan if no state-changing step has committed.
- After legacy settlement: generation 1 remains redeemable for third-party positions; do not delete or overwrite its record.
- After generation 2 deployment: keep the legacy IDs under `legacy` and do not route new agents to generation 2 until capital reconciliation passes.
- After timelock handover: retain CLI/admin identities until every two-step transfer is verified with `admin()`.

Never edit the migration journal by hand while a migration is in progress; it is the source of truth for resumability.

## Declarative deployer: spec-checked deploys and timelock handover (#477)

`scripts/deployer` (`npm run plan|apply|verify`) deploys every contract in
`deployments/testnet.manifest.json` — timelock, market-core, resolver,
treasury, reasoning-registry, signer-stake, router and test-oracle — in
dependency order derived from `${contracts.*}` constructor references
(`src/graph.ts`). `outcome_token_factory` is supported but not in the
manifest: its `token_wasm_hash` constructor arg needs the outcome-token
wasm's sha256, which only exists once that artifact is built and pinned —
add the entry (with `"optional": true` if it must not block the core set)
once the hash is known.

Constructor args are validated against each contract's spec loaded from the
local wasm (`src/spec.ts`) **before any on-chain step is planned**: a missing,
unknown or mistyped arg produces a `blocked-args-<contract>` step and exit
code 1. i128/u64 values are decimal strings; structs such as treasury's
`creation_policy` and test-oracle's `base` enum are plain JSON.

### Admin handover runbook

With `"admin": { "handover": true, "to": "${contracts.timelock}" }` in the
manifest, `apply` moves `market_core`, `resolver` and `reasoning_registry`
administration to the timelock through scheduled timelock operations, and
persists progress in `deployments/testnet.json` under `handover`:

1. `schedule-accept-<name>` — the deployer (timelock proposer) schedules
   `accept_admin` on the timelock; the op id and eta are recorded.
2. `propose-admin-<name>` — `propose_admin(timelock)` on the target contract.
3. `execute-accept-<name>` — emitted only once `now >= eta`; before that the
   plan prints a `manual` wait step and exits 2. Re-run `apply` after the
   delay; if the proposal expired (`PendingAdminExpired`), the plan
   re-proposes and retries the same op id.

market-core wiring (`propose_resolver`/`accept_resolver`,
`propose_treasury`/`accept_treasury`) follows the same schedule/execute
pipeline once its admin is the timelock, tracked under
`handover["wiring:<fn>"]`. The treasury has no admin handover entrypoint on
this build and always appears as `manual-handover-treasury`; signer-stake's
admin must be the timelock at construction (enforced by the manifest parser).

`verify` additionally checks per-contract wasm hashes, the recorded
`constructor_args_sha256` (absent in older records = unknown, not drift) and
`admin() == timelock` once the handover has executed.
