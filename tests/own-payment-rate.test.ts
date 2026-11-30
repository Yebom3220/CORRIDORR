import { describe, expect, it } from "vitest";
import { parseCorridor, type Corridor } from "@corridor/manifest";
import { createMockAdapter, type AnchorAdapter } from "@corridor/adapter-kit";
import { StaticRouteResolver } from "@corridor/router";
import {
  InMemoryIdempotencyStore,
  assertRateSample,
  createMockSubmitter,
  execute,
  type EngineDeps,
  type Logger,
  type RateSampleInput,
  type StoredRun,
} from "@corridor/engine";
import type { PaymentIntent } from "@corridor/types";
import { effectiveRate, ownPaymentSample } from "../packages/engine/src/own-payment-rate";

const ISSUER = `G${"A".repeat(55)}`;

function corridor(): Corridor {
  const r = parseCorridor({
    id: "test",
    source: { name: "S", asset: "USDC", endpoints: { home_domain: "s.example" } },
    dest: {
      name: "D",
      asset: "iso4217:ARS",
      endpoints: {
        home_domain: "d.example",
        transfer_server_sep31: "https://d.example/sep31",
        endpoints_verified_at: "1970-01-01",
      },
    },
    fx: { path: ["ARS", "USDC", "ARS"], who_holds_risk: "receiving_anchor" },
    compliance: { source_jurisdiction: "AR", dest_jurisdiction: "AR" },
    settlement: { network: "testnet", asset_issuer: ISSUER },
    recovery: {},
    proof: {
      canary_completed_at: "1970-01-01T00:00:00Z",
      stellar_tx_hash: "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90",
      anchor_transaction_id: "canary-test",
      amount: "1",
      max_age_days: 50000,
    },
  });
  if (!r.ok) throw new Error(`fixture invalid: ${r.error.message}`);
  return r.value;
}

const intent: PaymentIntent = {
  idempotencyKey: "run-1",
  corridorId: "test",
  sender: { id: "s" },
  recipient: { id: "r" },
  sourceAmount: { asset: "USDC", amount: "100.00" },
};

/** Keeps one sample per (network, run id), as `rate_samples_run_key` does. */
function recorder() {
  const stored = new Map<string, RateSampleInput>();
  let calls = 0;
  return {
    stored,
    calls: () => calls,
    async record(sample: RateSampleInput) {
      calls++;
      assertRateSample(sample);
      const key = `${sample.network}/${sample.runId}`;
      if (stored.has(key)) return false;
      stored.set(key, sample);
      return true;
    },
  };
}

function setup(adapter: AnchorAdapter, over: Partial<EngineDeps> = {}) {
  const rates = recorder();
  const events: string[] = [];
  const logger: Logger = { log: (_level, event) => void events.push(event) };
  const deps: EngineDeps = {
    resolver: new StaticRouteResolver(() => adapter, {
      trustManifestWithoutAttestation: true,
    }),
    submitter: createMockSubmitter(),
    idempotency: new InMemoryIdempotencyStore(),
    sleep: async () => {},
    now: () => Date.parse("2026-01-02T03:04:05Z"),
    trustManifestWithoutAttestation: true,
    unsafeSkipPreSettleGate: true,
    rateHistory: rates,
    logger,
    ...over,
  };
  return { rates, events, deps, pay: () => execute(intent, corridor(), deps) };
}

const paying = () =>
  createMockAdapter({ amountOut: { asset: "iso4217:ARS", amount: "98500.50" } });

describe("rate samples from our own payments (#594)", () => {
  it("records amount_out / amount_in once, and not again on replay", async () => {
    const { rates, pay } = setup(paying());
    expect((await pay()).ok).toBe(true);
    expect((await pay()).ok).toBe(true);
    expect(rates.calls()).toBe(1);
    expect([...rates.stored.values()]).toEqual([
      {
        network: "testnet",
        sellAsset: `stellar:USDC:${ISSUER}`,
        buyAsset: "iso4217:ARS",
        source: "own_payment",
        anchorDomain: "d.example",
        rate: "985.005",
        sampledAt: Date.parse("2026-01-02T03:04:05Z"),
        runId: "run-1",
      },
    ]);
  });

  it("keeps exactly one sample when the run crashes after recording and resumes", async () => {
    class CrashingStore extends InMemoryIdempotencyStore {
      crashed = false;
      override async put(run: StoredRun) {
        if (run.state === "reconciled" && !this.crashed) {
          this.crashed = true;
          throw new Error("process died");
        }
        await super.put(run);
      }
    }
    const store = new CrashingStore();
    const { rates, pay } = setup(paying(), { idempotency: store });
    await expect(pay()).rejects.toThrow("process died");
    expect((await store.get("run-1"))!.state).toBe("settled");

    const resumed = await pay();
    expect(resumed.ok && resumed.value.state).toBe("completed");
    expect(rates.calls()).toBe(2);
    expect(rates.stored.size).toBe(1);
  });

  it("records nothing for a run that does not complete", async () => {
    const { rates, pay } = setup(createMockAdapter({ kyc: "rejected" }));
    expect((await pay()).ok).toBe(false);
    expect(rates.calls()).toBe(0);
  });

  it("completes the payment when the anchor reports no amount_out", async () => {
    const { rates, events, pay } = setup(createMockAdapter({}));
    expect((await pay()).ok).toBe(true);
    expect(rates.calls()).toBe(0);
    expect(events).toContain("corridor.rate_history.own_payment_skipped");
  });

  it("completes the payment when the write fails, and says so", async () => {
    const { events, pay } = setup(paying(), {
      rateHistory: { record: () => Promise.reject(new Error("db down")) },
    });
    const r = await pay();
    expect(r.ok && r.value.state).toBe("completed");
    expect(events).toContain("corridor.rate_history.own_payment_failed");
  });

  it("refuses amounts named in an asset the lane does not pay or deliver", () => {
    const sample = (inAsset: string, outAsset: string) =>
      ownPaymentSample({
        corridor: corridor(),
        runId: "r",
        at: 0,
        status: {
          amountIn: { asset: inAsset, amount: "10" },
          amountOut: { asset: outAsset, amount: "20" },
        },
      });
    expect(sample("USDC", "ARS")).toHaveProperty("sample.rate", "2");
    expect(sample(`stellar:USDC:${ISSUER}`, "iso4217:ARS")).toHaveProperty("sample");
    expect(sample("EURC", "ARS")).toHaveProperty("skipped");
    expect(sample("USDC", "iso4217:USD")).toHaveProperty("skipped");
  });

  it.each([
    ["98500.50", "100.00", "985.005"],
    ["1", "3", "0.333333333333"],
    ["2", "3", "0.666666666666"],
    ["0.0000001", "1000", "0.0000000001"],
    ["90071992547409.93", "1", "90071992547409.93"],
  ])("divides %s by %s without floating point", (out, sent, rate) => {
    expect(effectiveRate(out, sent)).toBe(rate);
  });

  it.each([
    ["0", "1"],
    ["1", "0"],
    ["-1", "1"],
    ["1e3", "1"],
    ["0.0000000000001", "1000000"],
  ])("has no rate for %s over %s", (out, sent) => {
    expect(effectiveRate(out, sent)).toBeUndefined();
  });
});
