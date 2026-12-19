/**
 * The market-maker's commit → persist → create → reveal sequence (ADR 0001,
 * "Agent flow and recovery"). Kept free of CLI wiring so the ordering
 * guarantees — above all "no create before the spec is durably stored" —
 * are unit-testable.
 */
import { NotSubmittedError, type AdapterResult } from "../stellar/adapter.js";
import {
  generateSpecSalt,
  toSpecV2Arg,
  validateCloseTime,
  validateSpec,
  validateSpecV2,
  type ResolutionSpecV2Arg,
  type SpecJson,
  type SpecV2Json,
} from "./spec.js";
import type { SpecHasher } from "./spec-hasher.js";
import { newStoredSpec, revealStored, type RecoveryChain, type SpecStore, type StoredSpec } from "./spec-store.js";

export interface CreateWithSpecArgs {
  spec: SpecJson;
  questionHash: Buffer;
  closeTime: bigint;
  /** Minimum gap past `now + dispute_window` for `closeTime`. */
  closeMarginSecs?: number;
  store: SpecStore;
  hasher: SpecHasher;
  chain: RecoveryChain;
  /** Submits agent_create_market with the given resolution_hash. */
  create: (resolutionHash: Buffer) => Promise<AdapterResult<bigint>>;
  now?: () => number;
  log?: (msg: string) => void;
}

export interface CreateWithSpecResult {
  commitment: string;
  entry: StoredSpec;
  create: AdapterResult<bigint>;
  /** Live only: whether the immediate reveal succeeded. When false the
   * entry stays `created` and recovery retries it. */
  revealed?: boolean;
}

export async function createMarketWithSpec(args: CreateWithSpecArgs): Promise<CreateWithSpecResult> {
  const now = args.now ?? Date.now;
  const log = args.log ?? ((m) => console.log(m));

  validateSpec(args.spec);
  validateCloseTime(args.closeTime, Math.floor(now() / 1000), args.spec, args.closeMarginSecs);
  const commitment = await args.hasher.hash(args.spec);

  let entry = newStoredSpec({
    commitment,
    spec: args.spec,
    questionHash: args.questionHash.toString("hex"),
    closeTime: args.closeTime,
    now: now(),
  });
  // Durability barrier: if this throws, no create is ever attempted.
  await args.store.put(entry);

  let create: AdapterResult<bigint>;
  try {
    create = await args.create(Buffer.from(commitment, "hex"));
  } catch (err) {
    if (err instanceof NotSubmittedError) {
      // Rejected before submission (e.g. TradeCapExceeded): no market exists.
      await args.store.put({ ...entry, state: "abandoned", lastError: err.message, updatedAt: now() });
    }
    // Otherwise the create may have landed; leave pending_create for recovery.
    throw err;
  }
  if (create.dryRun) return { commitment, entry, create };

  entry = { ...entry, state: "created", marketId: create.value.toString(), updatedAt: now() };
  await args.store.put(entry);

  try {
    entry = await revealStored(args.store, args.chain, entry, now());
    return { commitment, entry, create, revealed: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    entry = { ...entry, lastError: message, updatedAt: now() };
    await args.store.put(entry);
    log(`[market-maker] reveal for market ${entry.marketId} failed, recovery will retry: ${message}`);
    return { commitment, entry, create, revealed: false };
  }
}

export interface CreateAndRevealV2Args {
  rule: SpecJson;
  networkPassphrase: string;
  marketCore: string;
  salt?: string;
  questionHash: Buffer;
  closeTime: bigint;
  closeMarginSecs?: number;
  store: SpecStore;
  hashV2: (spec: SpecV2Json) => Promise<string>;
  createAndReveal: (specV2: ResolutionSpecV2Arg) => Promise<AdapterResult<bigint>>;
  readOnChainResolutionHash?: (marketId: bigint) => Promise<string>;
  now?: () => number;
}

/**
 * Atomic V2 market creation and reveal (#364): validates and persists the
 * salted V2 spec BEFORE submission, submits `agent_create_market_and_reveal`,
 * and verifies the on-chain `resolution_hash` matches the stored commitment.
 */
export async function createAndRevealV2(args: CreateAndRevealV2Args): Promise<CreateWithSpecResult> {
  const now = args.now ?? Date.now;
  const specV2: SpecV2Json = {
    version: 2,
    networkPassphrase: args.networkPassphrase,
    marketCore: args.marketCore,
    salt: args.salt ?? generateSpecSalt(),
    rule: args.rule,
  };

  validateSpecV2(specV2);
  validateCloseTime(args.closeTime, Math.floor(now() / 1000), args.rule, args.closeMarginSecs);
  const specArg = toSpecV2Arg(specV2);
  const commitment = await args.hashV2(specV2);

  let entry: StoredSpec = {
    ...newStoredSpec({
      commitment,
      spec: args.rule,
      questionHash: args.questionHash.toString("hex"),
      closeTime: args.closeTime,
      now: now(),
    }),
    version: 2,
    salt: specV2.salt,
    specV2,
  };
  // Durability barrier: salt and commitment are persisted before submission.
  await args.store.put(entry);

  entry = { ...entry, state: "submitted", updatedAt: now() };
  await args.store.put(entry);

  let create: AdapterResult<bigint>;
  try {
    create = await args.createAndReveal(specArg);
  } catch (err) {
    if (err instanceof NotSubmittedError) {
      await args.store.put({ ...entry, state: "abandoned", lastError: err.message, updatedAt: now() });
    }
    throw err;
  }
  if (create.dryRun) return { commitment, entry, create };

  if (args.readOnChainResolutionHash) {
    const onChain = await args.readOnChainResolutionHash(create.value);
    if (onChain !== commitment) {
      const msg = `on-chain resolution_hash ${onChain} != stored commitment ${commitment}`;
      await args.store.put({ ...entry, marketId: create.value.toString(), lastError: msg, updatedAt: now() });
      throw new Error(msg);
    }
  }

  entry = { ...entry, state: "revealed", marketId: create.value.toString(), updatedAt: now() };
  await args.store.put(entry);
  return { commitment, entry, create, revealed: true };
}
