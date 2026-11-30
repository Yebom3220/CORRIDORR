import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assertRateDailySummary,
  createDailySummaryCollectorStep,
  summariseRateDay,
  toPublishedSummaries,
  writeRateSummaryFile,
  type ListRateDailySummariesFilter,
  type ListRateSamplesFilter,
  type RateDailySummary,
  type RateDailySummaryRecord,
  type RateSampleRecord,
  type RateSummaryStore,
} from "@corridor/engine";
import { latestRateSummaries } from "../web/lib/rate-summaries";

const ISSUER = `G${"A".repeat(55)}`;
const OTHER_ISSUER = `G${"B".repeat(55)}`;
const DAY = "2026-01-10";

let nextId = 0;
function sample(
  rate: string,
  at: string,
  extra: Partial<RateSampleRecord> = {},
): RateSampleRecord {
  return {
    id: String(++nextId),
    network: "testnet",
    sellAsset: `stellar:USDC:${ISSUER}`,
    buyAsset: "iso4217:NGN",
    source: "sep38_price",
    anchorDomain: "a.example",
    rate,
    sampledAt: Date.parse(at),
    runId: null,
    outlier: false,
    detail: null,
    ...extra,
  };
}

/** The store's filters and replace-on-rewrite, over arrays. */
function fakeStore(samples: RateSampleRecord[]) {
  const summaries = new Map<string, RateDailySummaryRecord>();
  const store: RateSummaryStore = {
    async list(f: ListRateSamplesFilter) {
      return samples.filter(
        (s) =>
          s.sampledAt >= new Date(f.since!).getTime() &&
          s.sampledAt < new Date(f.before!).getTime(),
      );
    },
    async listDailySummaries(f: ListRateDailySummariesFilter) {
      return [...summaries.values()].filter(
        (s) =>
          (!f.network || s.network === f.network) &&
          (!f.fromDay || s.day >= f.fromDay) &&
          (!f.toDay || s.day <= f.toDay),
      );
    },
    async upsertDailySummary(s: RateDailySummary) {
      assertRateDailySummary(s);
      const key = [s.network, s.sellAsset, s.buyAsset, s.source, s.anchorDomain, s.day].join();
      summaries.set(key, { ...s, computedAt: 0 } as RateDailySummaryRecord);
    },
  };
  return { store, samples, rows: () => [...summaries.values()] };
}

const fixed = () => [
  sample("5", `${DAY}T00:00:00Z`),
  sample("1", `${DAY}T01:00:00Z`),
  sample("4", `${DAY}T02:00:00Z`),
  sample("2", `${DAY}T03:00:00Z`),
  sample("3", `${DAY}T23:59:59.999Z`),
  sample("900", `${DAY}T04:00:00Z`, { outlier: true }),
  // The next midnight belongs to the next day.
  sample("7", "2026-01-11T00:00:00Z"),
];

let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "rate-summary-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("daily rate summary (#595)", () => {
  it("computes min, P25, median, P75, max and count for one UTC day", async () => {
    const { store, rows } = fakeStore(fixed());
    expect(await summariseRateDay(store, DAY)).toEqual({ day: DAY, written: 1, kept: 0 });
    expect(rows()).toMatchObject([
      {
        day: DAY,
        sampleCount: 5,
        outlierCount: 1,
        minRate: "1",
        p25Rate: "2",
        medianRate: "3",
        p75Rate: "4",
        maxRate: "5",
      },
    ]);
  });

  it("replaces the day's rows when run again, never duplicating", async () => {
    const { store, samples, rows } = fakeStore(fixed());
    await summariseRateDay(store, DAY);
    samples.push(sample("0.5", `${DAY}T05:00:00Z`));
    await summariseRateDay(store, DAY);
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ sampleCount: 6, minRate: "0.5" });
  });

  it("keeps a stored row once its raw samples have been pruned", async () => {
    const { store, samples, rows } = fakeStore(fixed());
    await summariseRateDay(store, DAY);
    samples.splice(1, 5);
    expect(await summariseRateDay(store, DAY)).toMatchObject({ written: 0, kept: 1 });
    expect(rows()[0]).toMatchObject({ sampleCount: 5 });
  });

  it("keeps series apart: network, source and anchor", async () => {
    const at = `${DAY}T01:00:00Z`;
    const { store, rows } = fakeStore([
      sample("1", at),
      sample("2", at, { network: "public" }),
      sample("3", at, { anchorDomain: "b.example" }),
      sample("4", at, { source: "dex_trade", anchorDomain: null }),
      sample("5", at, { outlier: true, anchorDomain: "c.example" }),
    ]);
    expect(await summariseRateDay(store, DAY)).toMatchObject({ written: 5 });
    expect(rows().map((r) => r.sampleCount)).toEqual([1, 1, 1, 1, 0]);
  });

  it("refuses a day that is not a calendar day", async () => {
    await expect(summariseRateDay(fakeStore([]).store, "2026-02-30")).rejects.toThrow(
      RangeError,
    );
  });

  it("publishes one network, in the shape the web app reads", async () => {
    const at = `${DAY}T01:00:00Z`;
    const { store } = fakeStore([
      sample("1500", at),
      sample("9999", at, { network: "public" }),
      sample("5", at, { outlier: true, anchorDomain: "c.example" }),
    ]);
    await summariseRateDay(store, DAY);
    const path = join(dir, "rates.json");
    expect(await writeRateSummaryFile(store, { path, network: "testnet", toDay: DAY })).toBe(
      1,
    );
    const published = JSON.parse(readFileSync(path, "utf8"));
    expect(published).toEqual([
      {
        pair: "USDC/NGN",
        date: DAY,
        source: "sep38_price:a.example",
        sampleCount: 1,
        min: "1500",
        p25: "1500",
        median: "1500",
        p75: "1500",
        max: "1500",
      },
    ]);
    expect(latestRateSummaries(published)).toHaveLength(1);
    expect(readdirSync(dir)).toEqual(["rates.json"]);
  });

  it("tells apart two issuers of the same code", () => {
    const row = (issuer: string): RateDailySummary => ({
      network: "testnet",
      sellAsset: `stellar:USDC:${issuer}`,
      buyAsset: "stellar:native",
      source: "dex_trade",
      anchorDomain: null,
      day: DAY,
      sampleCount: 1,
      minRate: "1",
      p25Rate: "1",
      medianRate: "1",
      p75Rate: "1",
      maxRate: "1",
    });
    const out = toPublishedSummaries([row(ISSUER), row(OTHER_ISSUER)]);
    expect(out.map((s) => s.pair)).toEqual(["USDC/XLM", "USDC/XLM"]);
    expect(new Set(out.map((s) => s.source)).size).toBe(2);
  });

  it("runs once per UTC day in the collector, healing earlier days, and retries a failure", async () => {
    let clock = Date.parse("2026-01-11T00:05:00Z");
    const { store, rows } = fakeStore([...fixed(), sample("8", "2026-01-05T01:00:00Z")]);
    let fail = true;
    const flaky: RateSummaryStore = {
      ...store,
      list: (f) => {
        if (fail) return Promise.reject(new Error("db down"));
        return store.list(f);
      },
    };
    const path = join(dir, "rates.json");
    const step = createDailySummaryCollectorStep(flaky, {
      network: "testnet",
      path,
      now: () => clock,
    });
    await expect(Promise.resolve(step.run())).rejects.toThrow("db down");
    fail = false;
    expect(await step.run()).toMatchObject({ collected: 2 });
    expect(rows().map((r) => r.day)).toEqual(["2026-01-05", DAY]);
    clock += 900_000;
    expect(await step.run()).toMatchObject({ skipped: true });
    clock += 86_400_000;
    expect(await step.run()).toMatchObject({ collected: 3 });
    expect(JSON.parse(readFileSync(path, "utf8"))).toHaveLength(3);
  });
});
