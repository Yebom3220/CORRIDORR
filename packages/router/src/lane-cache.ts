// Lane check caching with a 24-hour expiry and background refresh (#633).
//
// A lane check logs in to the anchor, so running one before every payment adds
// latency and load. This cache keeps each answer for 24 hours. After that it
// still answers from the cache while one refresh runs in the background, but
// only up to `maxStaleMs`: an answer older than that is never served, the
// caller waits for a fresh check instead.
//
// An `unknown` result (anchor unreachable, server error) is returned to the
// caller and not stored, so an outage cannot hold a lane unanswered for a day or
// overwrite the last real answer.

import type { LaneCheckResult } from "./lane-check";

export const DEFAULT_LANE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export interface LaneCheckCacheOptions {
  /** How long an answer is fresh. Default 24 hours. */
  readonly ttlMs?: number;
  /** How long past `ttlMs` a stale answer may still be served. Default 24 hours. */
  readonly maxStaleMs?: number;
  /** Current time in epoch milliseconds. Default `Date.now`. */
  readonly clock?: () => number;
  /** Told when a background refresh throws. */
  readonly onBackgroundError?: (key: string, error: unknown) => void;
}

/**
 * Caches lane check results by a caller-chosen key. The result of a check
 * depends on the corridor and on the business's signer, so the key must tell
 * apart whatever the `check` function does (for one signer, the corridor id).
 */
export class LaneCheckCache {
  private readonly entries = new Map<string, { result: LaneCheckResult; cachedAt: number }>();
  private readonly inFlight = new Map<string, Promise<LaneCheckResult>>();
  private readonly ttlMs: number;
  private readonly maxStaleMs: number;
  private readonly clock: () => number;

  constructor(
    private readonly checker: (key: string) => Promise<LaneCheckResult>,
    private readonly options: LaneCheckCacheOptions = {},
  ) {
    this.ttlMs = options.ttlMs ?? DEFAULT_LANE_CACHE_TTL_MS;
    this.maxStaleMs = options.maxStaleMs ?? DEFAULT_LANE_CACHE_TTL_MS;
    this.clock = options.clock ?? Date.now;
  }

  async check(key: string): Promise<LaneCheckResult> {
    const entry = this.entries.get(key);
    if (!entry) return this.refresh(key);
    const age = this.clock() - entry.cachedAt;
    if (age < this.ttlMs) return entry.result;
    if (age >= this.ttlMs + this.maxStaleMs) return this.refresh(key);
    void this.refresh(key).catch((error: unknown) =>
      this.options.onBackgroundError?.(key, error),
    );
    return entry.result;
  }

  /** Checks now. Callers that arrive while a check is running share it. */
  refresh(key: string): Promise<LaneCheckResult> {
    const running = this.inFlight.get(key);
    if (running) return running;
    const next = (async () => {
      try {
        const result = await this.checker(key);
        if (result.status !== "unknown") {
          this.entries.set(key, { result, cachedAt: this.clock() });
        }
        return result;
      } finally {
        this.inFlight.delete(key);
      }
    })();
    this.inFlight.set(key, next);
    return next;
  }

  clear(): void {
    this.entries.clear();
  }
}
