/**
 * Backend `agent_controls` pause channel (#487). The Backend runtime owns
 * agent addresses listed in `deployments.backend_agents`; when
 * `AGENT_OWNERSHIP=shared-db` this runtime polls the shared Postgres
 * `agent_controls` table and feeds pauses into the KillSwitch as an
 * external source:
 *
 *   - a row for the task's scope or `ALL` with `paused` and no (or a past)
 *     `pausedUntil` trips the switch persistently, like an operator pause;
 *   - a timed pause (`pausedUntil` in the future) or an unreadable table in
 *     live mode only refuses sends while active (`transient`), leaving no
 *     persistent marker;
 *   - in dry-run an unreadable table is ignored (nothing real is at stake).
 *
 * The query is cached for `AGENT_CONTROLS_POLL_MS` so a send burst costs at
 * most one round-trip per interval.
 */
import { Pool } from "pg";
import type { ExternalControlSource, KillReason } from "./kill-switch.js";
import type { Logger } from "./log.js";

/** Backend AgentControlScope ids (agents/backend agent-controls). */
export type AgentControlScope = "ALL" | "MARKET_MAKER" | "TRADER";

export interface BackendControlSourceOptions {
  /** Postgres connection string for the Backend database (AGENT_CONTROLS_PG_URL). */
  pgUrl: string;
  /** Minimum milliseconds between table reads (AGENT_CONTROLS_POLL_MS). */
  pollMs: number;
  /** Scopes this runtime answers for; effective = own row OR ALL. */
  scopes: AgentControlScope[];
  /** Live mode fails closed when the table cannot be read. */
  failClosed: boolean;
  now?: () => number;
  log?: Logger;
  /** Test hook: replaces the pg round-trip. */
  query?: (sql: string, params: unknown[]) => Promise<{ rows: ControlRow[] }>;
}

export interface ControlRow {
  scope: string;
  paused: boolean;
  paused_until: Date | string | null;
}

const CONTROL_SQL = `
  SELECT scope::text AS scope, paused, "pausedUntil" AS paused_until
  FROM agent_controls
  WHERE scope = ANY($1::"AgentControlScope"[])
    AND paused
    AND ("pausedUntil" IS NULL OR "pausedUntil" > now())
  ORDER BY version DESC
`;

export class BackendControlSource implements ExternalControlSource {
  private readonly pool: Pool | undefined;
  private cached: { at: number; reason: KillReason | undefined } | undefined;
  private inflight: Promise<KillReason | undefined> | undefined;

  constructor(private readonly o: BackendControlSourceOptions) {
    this.pool = o.query ? undefined : new Pool({ connectionString: o.pgUrl, max: 1 });
  }

  async check(): Promise<KillReason | undefined> {
    const now = (this.o.now ?? Date.now)();
    if (this.cached && now - this.cached.at < this.o.pollMs) return this.cached.reason;
    this.inflight ??= this.query(now).finally(() => (this.inflight = undefined));
    return this.inflight;
  }

  private async query(now: number): Promise<KillReason | undefined> {
    let rows: ControlRow[];
    try {
      const res = this.o.query
        ? await this.o.query(CONTROL_SQL, [[...new Set(this.o.scopes)]])
        : await this.pool!.query(CONTROL_SQL, [[...new Set(this.o.scopes)]]);
      rows = res.rows as ControlRow[];
    } catch (err) {
      this.o.log?.error("AGENT_CONTROLS_UNAVAILABLE", { err });
      const reason: KillReason = {
        code: "external",
        detail: "agent_controls unavailable",
        at: now,
        transient: true,
      };
      this.cached = { at: now, reason: this.o.failClosed ? reason : undefined };
      return this.cached.reason;
    }
    // Rows arrive version-DESC, so the first hit is the newest paused scope.
    const reason = this.reasonFor(rows, now);
    this.cached = { at: now, reason };
    return reason;
  }

  private reasonFor(rows: ControlRow[], now: number): KillReason | undefined {
    // Latest paused row wins; rows arrive version-DESC so the first hit is newest.
    const row = rows[0];
    if (!row) return undefined;
    const until = row.paused_until ? new Date(row.paused_until).getTime() : null;
    // SQL already filters expired timed pauses; belt-and-braces for fakes.
    if (until !== null && until <= now) return undefined;
    const timed = until !== null;
    return {
      code: "external",
      detail: `backend paused ${row.scope}${timed ? ` until ${new Date(until!).toISOString()}` : ""}`,
      at: now,
      ...(timed ? { transient: true } : {}),
    };
  }

  async close(): Promise<void> {
    await this.pool?.end().catch(() => {});
  }
}

/**
 * Builds the external source when `AGENT_CONTROLS_PG_URL` is set. `scopes`
 * come from the tasks this runtime runs (maker → MARKET_MAKER,
 * trader/inventory → TRADER, watcher → ALL).
 */
export function externalControlSource(
  env: NodeJS.ProcessEnv,
  opts: { scopes: AgentControlScope[]; failClosed: boolean; log?: Logger; now?: () => number },
): BackendControlSource | undefined {
  const url = env.AGENT_CONTROLS_PG_URL;
  if (!url) return undefined;
  const pollMs = Number(env.AGENT_CONTROLS_POLL_MS ?? 5_000);
  return new BackendControlSource({
    pgUrl: url,
    pollMs: Number.isFinite(pollMs) && pollMs > 0 ? pollMs : 5_000,
    scopes: opts.scopes,
    failClosed: opts.failClosed,
    log: opts.log,
    now: opts.now,
  });
}
