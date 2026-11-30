// Idempotency — the guarantee that the same idempotencyKey never settles twice.
//
// The `version` field is what reconciliation keys on: each state transition bumps
// it, so an external observer (or a resumed run) can tell which step a payment
// reached without re-deriving it.
//
// InMemoryIdempotencyStore is for tests/examples. In production back this with
// Postgres (a row per idempotencyKey, optimistic concurrency on `version`).

import type { Money, SettlementRef } from "@corridor/types";
import type { CorridorState } from "./state";
import {
  cursorOrThrow,
  encodeRunCursor,
  pageSize,
  type ListQuery,
  type RunPage,
} from "./run-list";

export interface StoredRun {
  readonly idempotencyKey: string;
  readonly corridorId: string;
  /**
   * SHA-256 hash of the validated corridor manifest under which the run started.
   * On crash resume, the engine compares this to the current manifest hash:
   * if changed before settlement, it fails closed with MANIFEST_CHANGED;
   * if changed after settlement, it reconciles only and logs a warning.
   * Undefined on legacy runs created before this field existed (which are
   * permitted to resume under legacy behavior).
   */
  manifestHash?: string;
  state: CorridorState;
  version: number;
  transactionId?: string;
  /** Source-anchor deposit transaction opened to fund the operator account. */
  sourceTransactionId?: string;
  quoteId?: string;
  quoteExpiresAt?: number;
  quoteFirm?: boolean;
  /** Pinned receiving anchor home domain chosen for this run (#624). */
  receivingDomain?: string;
  /** Pinned destination protocol (`sep31`, `sep6`, `wallet`, `custom:<id>`) chosen for this run (#624). */
  routeProtocol?: string;
  /** Price firmness label (`locked`, `indicative`, or `estimated`) pinned for this run (#624). */
  priceLabel?: "locked" | "indicative" | "estimated";
  settlementAmount?: string;
  stellarTxHash?: string;
  settlementKind?: "stellar" | "adapter";
  settlementRef?: SettlementRef;
  depositAddress?: string;
  memo?: string;
  memoType?: "text" | "hash" | "id";
  /**
   * Identifier of a refund already requested for this run — the refund leg's
   * own reference, not the settlement's.
   *
   * Without it a run knows whether the payment went out but not whether a
   * refund did, which is the same class of bug the idempotency gate exists to
   * prevent: a process that crashes after requesting a refund and resumes with
   * no record of having done so requests a *second* one. Not settling twice,
   * but money moving twice all the same.
   *
   * Set once, when a refund is first successfully requested, and treated as
   * immutable thereafter — the refund request path reads it and refuses to
   * issue another.
   */
  refundId?: string;
  /**
   * What the settle leg was asked to pay, recorded before the run reaches
   * `settled`. A resumed run has no other way to know the deposit address, memo
   * or amount, so without it the on-chain verifier could not be re-run after a
   * crash. Absent on runs written before this field existed.
   */
  settlement?: {
    readonly to: string;
    readonly memo?: string;
    readonly memoType?: "text" | "hash" | "id";
    readonly amount: Money;
  };
  lastError?: string;
  /**
   * Difference between guaranteed/shown payout amount and actual anchor payout amount (RFC 0004 D4).
   * Recorded when guaranteeEstimates is enabled.
   */
  estimateGap?: string;
  /**
   * Opaque tenant id that owns this run, so a read can be scoped to its creator.
   * Set by the caller from an already-VALIDATED credential — never from a
   * request body. Undefined when the deployment runs without auth, in which case
   * no scoping is possible and every run is readable by anyone who can reach the
   * service.
   */
  readonly owner?: string;
}

export type ResolutionOutcome = "refunded-offchain" | "paid-out-manually" | "written-off";

export interface OutOfBandResolution {
  readonly idempotencyKey: string;
  readonly outcome: ResolutionOutcome;
  readonly note: string;
  readonly resolvedBy: string;
  readonly resolvedAt: number;
}

export interface ListRunsOptions {
  readonly limit?: number;
  readonly corridorId?: string;
}

/**
 * True when a refund has already been requested for this run.
 *
 * The one question the refund request path must ask before issuing another,
 * and the reason `refundId` is persisted at all: a process that crashes after
 * requesting a refund and resumes without this evidence sends the money back
 * twice.
 *
 * A predicate rather than an inline `!run.refundId` so the rule has a name and
 * a test of its own — this is the gate, not a null check.
 */
export function hasRequestedRefund(run: Pick<StoredRun, "refundId">): boolean {
  return run.refundId !== undefined && run.refundId !== "";
}

/**
 * True when the run has recorded a settlement reference (on-chain or off-chain).
 */
export function hasSettlementRef(
  run: Pick<StoredRun, "settlementRef" | "stellarTxHash">,
): boolean {
  return (
    run.settlementRef !== undefined ||
    (run.stellarTxHash !== undefined && run.stellarTxHash !== "")
  );
}

export interface IdempotencyStore {
  get(key: string): Promise<StoredRun | undefined>;
  put(run: StoredRun): Promise<void>;
  /**
   * Atomically claim a key for a brand-new run. Returns `true` if THIS caller
   * inserted the row, `false` if a row for the key already existed. This is the
   * gate that stops two concurrent callers from both passing a `get()`-then-act
   * check and each settling the same payment. `put()`'s version guard only stops
   * the stored row from going backwards; it does not stop two in-flight runs —
   * `create()` does.
   */
  create(run: StoredRun): Promise<boolean>;
  listByState(state: CorridorState, options?: ListRunsOptions): Promise<StoredRun[]>;
  getResolution(key: string): Promise<OutOfBandResolution | undefined>;
  recordResolution(resolution: OutOfBandResolution): Promise<boolean>;
  /**
   * Move every run owned by one of `from` to `to`, returning how many moved. An
   * operator's migration (e.g. from API-key secrets to tenant ids), never part
   * of a payment: `put()` cannot change an owner. Optional, so a store written
   * before it existed still satisfies this port.
   */
  reassignOwner?(from: readonly string[], to: string): Promise<number>;
  /**
   * Runs newest first, a page at a time. Throws `RangeError` on a cursor that
   * `decodeRunCursor` rejects, so validate a caller's cursor first. Optional:
   * a store without it simply cannot be listed.
   */
  list?(query: ListQuery): Promise<RunPage>;
}

export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly map = new Map<string, StoredRun>();
  private readonly resolutions = new Map<string, OutOfBandResolution>();
  private readonly createdAt = new Map<string, string>();

  constructor(private readonly now: () => number = Date.now) {}

  private stamp(key: string): void {
    if (!this.createdAt.has(key)) {
      this.createdAt.set(key, new Date(this.now()).toISOString());
    }
  }

  async get(key: string): Promise<StoredRun | undefined> {
    const r = this.map.get(key);
    return r ? { ...r } : undefined;
  }

  async put(run: StoredRun): Promise<void> {
    const existing = this.map.get(run.idempotencyKey);
    this.stamp(run.idempotencyKey);
    this.map.set(run.idempotencyKey, {
      ...run,
      // Set once by create(), as in the Postgres store.
      owner: existing ? existing.owner : run.owner,
      // Once a source deposit reference is written, an older or incomplete
      // run snapshot must never erase it and permit a second deposit on resume.
      sourceTransactionId: existing?.sourceTransactionId ?? run.sourceTransactionId,
      receivingDomain: existing?.receivingDomain ?? run.receivingDomain,
      routeProtocol: existing?.routeProtocol ?? run.routeProtocol,
      priceLabel: existing?.priceLabel ?? run.priceLabel,
    });
  }

  // Single-threaded JS: the has/set pair has no await between them, so this is
  // an atomic test-and-set — the in-memory analogue of INSERT … ON CONFLICT.
  async create(run: StoredRun): Promise<boolean> {
    if (this.map.has(run.idempotencyKey)) return false;
    this.stamp(run.idempotencyKey);
    this.map.set(run.idempotencyKey, { ...run });
    return true;
  }

  async listByState(
    state: CorridorState,
    options: ListRunsOptions = {},
  ): Promise<StoredRun[]> {
    const limit = Math.max(1, Math.min(options.limit ?? 100, 1000));
    return [...this.map.values()]
      .filter(
        (run) =>
          run.state === state &&
          (!options.corridorId || run.corridorId === options.corridorId),
      )
      .sort((a, b) => a.idempotencyKey.localeCompare(b.idempotencyKey))
      .slice(0, limit)
      .map((run) => ({ ...run }));
  }

  async list(query: ListQuery): Promise<RunPage> {
    const after = query.cursor === undefined ? undefined : cursorOrThrow(query.cursor);
    const limit = pageSize(query.limit);
    const at = (run: StoredRun) => this.createdAt.get(run.idempotencyKey)!;
    // Newest first; the key breaks ties.
    const order = (aAt: string, aKey: string, bAt: string, bKey: string) =>
      aAt !== bAt ? (aAt > bAt ? -1 : 1) : aKey < bKey ? -1 : aKey > bKey ? 1 : 0;
    const matches = [...this.map.values()]
      .filter(
        (run) =>
          (!query.owners || (run.owner !== undefined && query.owners.includes(run.owner))) &&
          (!query.state || run.state === query.state) &&
          (!query.corridorId || run.corridorId === query.corridorId) &&
          (!after || order(at(run), run.idempotencyKey, after.createdAt, after.key) > 0),
      )
      .sort((a, b) => order(at(a), a.idempotencyKey, at(b), b.idempotencyKey));
    const runs = matches.slice(0, limit).map((run) => ({ ...run }));
    const last = runs[runs.length - 1];
    return {
      runs,
      ...(matches.length > limit && last
        ? { nextCursor: encodeRunCursor({ createdAt: at(last), key: last.idempotencyKey }) }
        : {}),
    };
  }

  async reassignOwner(from: readonly string[], to: string): Promise<number> {
    let moved = 0;
    for (const [key, run] of this.map) {
      if (run.owner === undefined || run.owner === to || !from.includes(run.owner)) continue;
      this.map.set(key, { ...run, owner: to });
      moved++;
    }
    return moved;
  }

  async getResolution(key: string): Promise<OutOfBandResolution | undefined> {
    const resolution = this.resolutions.get(key);
    return resolution ? { ...resolution } : undefined;
  }

  async recordResolution(resolution: OutOfBandResolution): Promise<boolean> {
    if (
      this.resolutions.has(resolution.idempotencyKey) ||
      this.map.get(resolution.idempotencyKey)?.state !== "held"
    )
      return false;
    this.resolutions.set(resolution.idempotencyKey, { ...resolution });
    return true;
  }
}
