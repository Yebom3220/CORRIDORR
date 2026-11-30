// Rate history: the daily summary per series (#595, RFC 0004 §3).
//
// For one UTC day, every series that has raw samples gets one row in
// `rate_daily_summaries`: min, P25, median, P75, max and the sample count.
// Flagged outliers are counted but not priced. Writing a day again replaces its
// rows, so the job can run after a late sample or a new outlier flag.
//
// The same rows are published as a JSON file, so anyone can check the numbers
// the router uses. It is the shape the web app reads (`RATE_SUMMARIES_URL`).

import { renameSync, writeFileSync } from "node:fs";
import { percentile } from "@corridor/router";
import { silentLogger, type Logger } from "./observability";
import type { CollectorStep, CollectorStepResult } from "./rate-collector-loop";
import { utcDayString } from "./rate-pruning";
import type {
  ListRateDailySummariesFilter,
  ListRateSamplesFilter,
  RateDailySummary,
  RateDailySummaryRecord,
  RateNetwork,
  RateSampleRecord,
} from "./rate-samples-pg";

const DAY_MS = 86_400_000;

/** Complete days the collector step recomputes, so a few days of downtime heal themselves. */
export const DEFAULT_SUMMARY_BACKFILL_DAYS = 7;

/** Days the published file covers, which is what the web chart shows. */
export const DEFAULT_SUMMARY_FILE_DAYS = 30;

/** The part of `PostgresRateHistoryStore` the job needs. */
export interface RateSummaryStore {
  list(filter: ListRateSamplesFilter): Promise<RateSampleRecord[]>;
  listDailySummaries(filter: ListRateDailySummariesFilter): Promise<RateDailySummaryRecord[]>;
  upsertDailySummary(summary: RateDailySummary): Promise<void>;
}

/** One entry of the published file. */
export interface PublishedRateSummary {
  /** Asset codes, `SELL/BUY`, e.g. `USDC/NGN`. */
  readonly pair: string;
  /** UTC day, `YYYY-MM-DD`. */
  readonly date: string;
  /** The source, qualified by anchor domain where it has one. */
  readonly source: string;
  readonly sampleCount: number;
  readonly min: string;
  readonly p25: string;
  readonly median: string;
  readonly p75: string;
  readonly max: string;
}

type Series = Pick<
  RateDailySummary,
  "network" | "sellAsset" | "buyAsset" | "source" | "anchorDomain"
>;

function seriesKey(s: Series): string {
  return JSON.stringify([
    s.network,
    s.sellAsset,
    s.buyAsset,
    s.source,
    s.anchorDomain ?? null,
  ]);
}

function dayStartMs(day: string): number {
  const ms = Date.parse(`${day}T00:00:00Z`);
  if (Number.isNaN(ms) || utcDayString(ms) !== day) {
    throw new RangeError(`day must be a calendar day as YYYY-MM-DD, got ${day}`);
  }
  return ms;
}

/** The statistics of one series' samples for one day. */
export function summariseSamples(
  series: Series,
  day: string,
  samples: readonly Pick<RateSampleRecord, "rate" | "outlier">[],
): RateDailySummary {
  const rates = samples.filter((s) => !s.outlier).map((s) => s.rate);
  const at = (p: number) => (rates.length > 0 ? percentile(rates, p) : null);
  return {
    network: series.network,
    sellAsset: series.sellAsset,
    buyAsset: series.buyAsset,
    source: series.source,
    anchorDomain: series.anchorDomain ?? null,
    day,
    sampleCount: rates.length,
    outlierCount: samples.length - rates.length,
    minRate: at(0),
    p25Rate: at(0.25),
    medianRate: at(0.5),
    p75Rate: at(0.75),
    maxRate: at(1),
  };
}

export interface SummariseDayResult {
  readonly day: string;
  /** Series whose row was written. */
  readonly written: number;
  /** Series left alone because their raw samples have since been pruned. */
  readonly kept: number;
}

/**
 * Summarise every series that has samples on `day` (UTC). A stored row built
 * from more samples than are left is kept: raw samples are pruned after the
 * retention period, and recomputing from a remnant would destroy the record.
 */
export async function summariseRateDay(
  store: RateSummaryStore,
  day: string,
): Promise<SummariseDayResult> {
  const start = dayStartMs(day);
  const samples = await store.list({ since: start, before: start + DAY_MS });
  const bySeries = new Map<string, RateSampleRecord[]>();
  for (const sample of samples) {
    const key = seriesKey(sample);
    bySeries.set(key, [...(bySeries.get(key) ?? []), sample]);
  }

  const stored = new Map(
    (await store.listDailySummaries({ fromDay: day, toDay: day })).map((s) => [
      seriesKey(s),
      s.sampleCount + (s.outlierCount ?? 0),
    ]),
  );

  let written = 0;
  let kept = 0;
  for (const [key, rows] of bySeries) {
    if ((stored.get(key) ?? 0) > rows.length) {
      kept++;
      continue;
    }
    await store.upsertDailySummary(summariseSamples(rows[0]!, day, rows));
    written++;
  }
  return { day, written, kept };
}

function assetCode(asset: string): string {
  const [scheme, code] = asset.split(":");
  return scheme === "stellar" && code === "native" ? "XLM" : (code ?? asset);
}

/**
 * Rows as the published entries. Days with no usable sample are left out: the
 * reader requires every statistic. Two series that would share a name (the same
 * code from two issuers) have the issuers added, so neither hides the other.
 */
export function toPublishedSummaries(
  summaries: readonly RateDailySummary[],
): PublishedRateSummary[] {
  const named = summaries
    .filter((s) => s.sampleCount > 0)
    .map((s) => ({
      row: s,
      pair: `${assetCode(s.sellAsset)}/${assetCode(s.buyAsset)}`,
      source: s.anchorDomain ? `${s.source}:${s.anchorDomain}` : s.source,
    }));
  const seen = new Map<string, number>();
  const nameOf = (n: (typeof named)[number]) => `${n.pair} ${n.source} ${n.row.day}`;
  for (const n of named) seen.set(nameOf(n), (seen.get(nameOf(n)) ?? 0) + 1);

  return named
    .map((n) => ({
      pair: n.pair,
      date: n.row.day,
      source:
        seen.get(nameOf(n))! > 1
          ? `${n.source}@${n.row.sellAsset}>${n.row.buyAsset}`
          : n.source,
      sampleCount: n.row.sampleCount,
      min: n.row.minRate!,
      p25: n.row.p25Rate!,
      median: n.row.medianRate!,
      p75: n.row.p75Rate!,
      max: n.row.maxRate!,
    }))
    .sort(
      (a, b) =>
        a.date.localeCompare(b.date) ||
        a.pair.localeCompare(b.pair) ||
        a.source.localeCompare(b.source),
    );
}

export interface RateSummaryFileOptions {
  readonly path: string;
  /** One network per file, so testnet and mainnet prices never appear together. */
  readonly network: RateNetwork;
  /** The newest day to include. */
  readonly toDay: string;
  /** How many days to include, ending at `toDay`. Default 30. */
  readonly days?: number;
}

/** Replace the published file. Written aside and renamed, so a reader never sees half of it. */
export async function writeRateSummaryFile(
  store: RateSummaryStore,
  options: RateSummaryFileOptions,
): Promise<number> {
  const days = options.days ?? DEFAULT_SUMMARY_FILE_DAYS;
  const summaries = toPublishedSummaries(
    await store.listDailySummaries({
      network: options.network,
      fromDay: utcDayString(dayStartMs(options.toDay) - (days - 1) * DAY_MS),
      toDay: options.toDay,
    }),
  );
  const temporary = `${options.path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(summaries, null, 2)}\n`);
  renameSync(temporary, options.path);
  return summaries.length;
}

export interface RateSummaryStepOptions {
  readonly network: RateNetwork;
  /** Where to publish. Unset writes only the table. */
  readonly path?: string;
  /** Default 7. */
  readonly backfillDays?: number;
  readonly now?: () => number;
  readonly logger?: Logger;
}

/**
 * A `RateCollectorLoop` step that, on the first tick of each UTC day, summarises
 * the last complete days and rewrites the file. A failed run is tried again on
 * the next tick. It belongs after the collectors, so yesterday's last samples
 * are in, and before pruning, which only deletes summarised days.
 */
export function createDailySummaryCollectorStep(
  store: RateSummaryStore,
  options: RateSummaryStepOptions,
): CollectorStep {
  const backfill = options.backfillDays ?? DEFAULT_SUMMARY_BACKFILL_DAYS;
  const now = options.now ?? Date.now;
  const logger = options.logger ?? silentLogger;
  let doneFor: string | null = null;

  return {
    name: "rate_daily_summary",
    run: async (): Promise<CollectorStepResult> => {
      const at = now();
      const today = utcDayString(at);
      if (doneFor === today) {
        return { skipped: true, message: `already summarised on ${today}` };
      }
      const yesterday = utcDayString(at - DAY_MS);
      let written = 0;
      for (let back = backfill; back >= 1; back--) {
        written += (await summariseRateDay(store, utcDayString(at - back * DAY_MS))).written;
      }
      const published = options.path
        ? await writeRateSummaryFile(store, {
            path: options.path,
            network: options.network,
            toDay: yesterday,
          })
        : undefined;
      doneFor = today;
      logger.log("info", "corridor.rate_summary.completed", {
        toDay: yesterday,
        written,
        ...(published !== undefined ? { published, path: options.path } : {}),
      });
      return { collected: written, message: `wrote ${written} daily summaries` };
    },
  };
}
