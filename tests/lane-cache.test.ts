import { describe, expect, it } from "vitest";
import { LaneCheckCache, type LaneCheckResult, type LaneStatus } from "@corridor/router";

const HOUR = 60 * 60 * 1000;

function setup(statuses: (LaneStatus | Error)[]) {
  let now = 1_000_000;
  let calls = 0;
  const errors: unknown[] = [];
  const cache = new LaneCheckCache(
    async (key): Promise<LaneCheckResult> => {
      const next = statuses[calls++] ?? "open";
      if (next instanceof Error) throw next;
      return {
        lane: key,
        receiver: "r",
        homeDomain: "r.example",
        status: next,
        detail: `${calls}`,
      };
    },
    { clock: () => now, onBackgroundError: (_key, e) => errors.push(e) },
  );
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  return { cache, errors, settle, calls: () => calls, advance: (ms: number) => (now += ms) };
}

describe("LaneCheckCache (#633)", () => {
  it("serves a cached answer for 24 hours", async () => {
    const t = setup(["open"]);
    await t.cache.check("a");
    t.advance(23 * HOUR);
    expect((await t.cache.check("a")).detail).toBe("1");
    expect(t.calls()).toBe(1);
  });

  it("serves the stale answer while refreshing in the background", async () => {
    const t = setup(["open", "closed"]);
    await t.cache.check("a");
    t.advance(25 * HOUR);
    expect((await t.cache.check("a")).status).toBe("open");
    await t.settle();
    expect((await t.cache.check("a")).status).toBe("closed");
    expect(t.calls()).toBe(2);
  });

  it("never serves an answer older than the stale limit", async () => {
    const t = setup(["open", "closed"]);
    await t.cache.check("a");
    t.advance(49 * HOUR);
    expect((await t.cache.check("a")).status).toBe("closed");
  });

  it("shares one check between concurrent first callers", async () => {
    const t = setup(["open"]);
    const [x, y] = await Promise.all([t.cache.check("a"), t.cache.check("a")]);
    expect(x).toBe(y);
    expect(t.calls()).toBe(1);
  });

  it("does not cache an unknown result", async () => {
    const t = setup(["unknown", "open"]);
    expect((await t.cache.check("a")).status).toBe("unknown");
    expect((await t.cache.check("a")).status).toBe("open");
  });

  it("caches nothing when the first check throws", async () => {
    const t = setup([new Error("boom"), "open"]);
    await expect(t.cache.check("a")).rejects.toThrow("boom");
    expect((await t.cache.check("a")).status).toBe("open");
  });

  it("reports a failed background refresh and keeps the last answer", async () => {
    const t = setup(["open", new Error("down")]);
    await t.cache.check("a");
    t.advance(25 * HOUR);
    await t.cache.check("a");
    await t.settle();
    expect(t.errors).toHaveLength(1);
    expect((await t.cache.check("a")).status).toBe("open");
  });
});
