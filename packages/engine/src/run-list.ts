// Listing runs newest first, with keyset pagination (#267).
//
// The cursor is the position of the last run returned, `(created_at, key)`, not
// an offset: runs created while a caller pages cannot shift a later page, so
// nothing is skipped or shown twice. It is opaque to the caller, and carries no
// owner: scoping is re-applied from the credential on every request.

import type { CorridorState } from "./state";
import type { StoredRun } from "./idempotency";

export const MAX_RUN_PAGE = 100;

export interface ListQuery {
  /** Only runs whose owner is one of these. Unset lists every owner's runs. */
  readonly owners?: readonly string[];
  readonly state?: CorridorState;
  readonly corridorId?: string;
  /** Page size, clamped to 1..`MAX_RUN_PAGE`. */
  readonly limit: number;
  /** `nextCursor` of the previous page. */
  readonly cursor?: string;
}

export interface RunPage {
  readonly runs: StoredRun[];
  /** Absent on the last page. */
  readonly nextCursor?: string;
}

export interface RunCursor {
  /** UTC ISO timestamp, with up to microsecond precision. */
  readonly createdAt: string;
  readonly key: string;
}

const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{1,6}Z$/;

export function encodeRunCursor(cursor: RunCursor): string {
  return Buffer.from(JSON.stringify([cursor.createdAt, cursor.key])).toString("base64url");
}

/** `undefined` for anything `encodeRunCursor` did not produce. */
export function decodeRunCursor(cursor: string): RunCursor | undefined {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  if (!Array.isArray(value) || value.length !== 2) return undefined;
  const [createdAt, key] = value as unknown[];
  if (typeof createdAt !== "string" || typeof key !== "string") return undefined;
  // Postgres refuses a NUL in text, which would turn a bad cursor into a 500.
  if (key.includes(String.fromCharCode(0)) || !TIMESTAMP_RE.test(createdAt)) return undefined;
  // Rejects dates the database would refuse, such as 30 February.
  const ms = Date.parse(createdAt);
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 19) !== createdAt.slice(0, 19)) {
    return undefined;
  }
  return { createdAt, key };
}

export function cursorOrThrow(cursor: string): RunCursor {
  const decoded = decodeRunCursor(cursor);
  if (!decoded) throw new RangeError("not a run cursor");
  return decoded;
}

/** The page size a query asks for, within bounds. */
export function pageSize(limit: number): number {
  return Number.isFinite(limit)
    ? Math.max(1, Math.min(Math.trunc(limit), MAX_RUN_PAGE))
    : MAX_RUN_PAGE;
}
