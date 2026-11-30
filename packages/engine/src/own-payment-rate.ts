// Rate history from our own completed payments (RFC 0004 §3, #594).
//
// Some anchors publish no price at all. What our own payments actually received,
// `amount_out / amount_in` from the anchor's final transaction status, is then
// the only data about them.
//
// One sample per run: the store keys `own_payment` samples on (network, run id),
// so recording the same run again after a crash stores nothing. Recording never
// fails a payment, since by now the money has moved.

import { sep38SellAsset, type TransactionStatus } from "@corridor/adapter-kit";
import type { Corridor } from "@corridor/manifest";
import { isValidAmount } from "@corridor/types";
import type { RateSampleRecorder } from "./rate-collector-sep38";
import type { RateSampleInput } from "./rate-samples-pg";
import type { Logger } from "./observability";

/** Decimal places kept in a rate. Rounded down, so an estimate never overstates. */
const RATE_SCALE = 12;

/** `out / in` as a plain decimal string, or undefined unless both are above zero. */
export function effectiveRate(amountOut: string, amountIn: string): string | undefined {
  const parse = (s: string) => {
    if (!isValidAmount(s) || s.startsWith("-")) return undefined;
    const [whole = "0", fraction = ""] = s.split(".");
    return { units: BigInt(whole + fraction), places: BigInt(fraction.length) };
  };
  const out = parse(amountOut);
  const sent = parse(amountIn);
  if (!out || !sent || out.units === 0n || sent.units === 0n) return undefined;
  const scaled =
    (out.units * 10n ** (BigInt(RATE_SCALE) + sent.places)) / (sent.units * 10n ** out.places);
  if (scaled === 0n) return undefined;
  const digits = scaled.toString().padStart(RATE_SCALE + 1, "0");
  const fraction = digits.slice(-RATE_SCALE).replace(/0+$/, "");
  return digits.slice(0, -RATE_SCALE) + (fraction ? `.${fraction}` : "");
}

/** The anchor may name an asset in full or by code alone. */
function isAsset(named: string, full: string): boolean {
  if (named === full) return true;
  const [scheme, code] = full.split(":");
  return named === (scheme === "stellar" && code === "native" ? "XLM" : code);
}

export interface OwnPayment {
  readonly corridor: Corridor;
  /** The run's idempotency key. */
  readonly runId: string;
  /** The receiving anchor the run was pinned to, when it differs from the manifest's. */
  readonly receivingDomain?: string;
  /** The anchor's final transaction status. */
  readonly status: Pick<TransactionStatus, "amountIn" | "amountOut">;
  readonly at: number;
}

/**
 * The sample a completed payment yields, or why it yields none: the anchor left
 * an amount out, or reported it in an asset this lane does not pay or deliver,
 * where dividing the two would record a rate between the wrong pair.
 */
export function ownPaymentSample(
  payment: OwnPayment,
): { sample: RateSampleInput } | { skipped: string } {
  const { corridor, status } = payment;
  const { amountIn, amountOut } = status;
  if (!amountIn || !amountOut)
    return { skipped: "anchor reported no amount_in or amount_out" };
  const sellAsset = sep38SellAsset(corridor);
  const buyAsset = corridor.dest.asset;
  if (!isAsset(amountIn.asset, sellAsset)) {
    return { skipped: `amount_in is in ${amountIn.asset}, not ${sellAsset}` };
  }
  if (!isAsset(amountOut.asset, buyAsset)) {
    return { skipped: `amount_out is in ${amountOut.asset}, not ${buyAsset}` };
  }
  const rate = effectiveRate(amountOut.amount, amountIn.amount);
  if (!rate) return { skipped: "amounts do not make a positive rate" };
  return {
    sample: {
      network: corridor.settlement.network,
      sellAsset,
      buyAsset,
      source: "own_payment",
      anchorDomain: (
        payment.receivingDomain ?? corridor.dest.endpoints.home_domain
      ).toLowerCase(),
      rate,
      sampledAt: payment.at,
      runId: payment.runId,
    },
  };
}

/** Record the sample, logging rather than failing on anything that goes wrong. */
export async function recordOwnPaymentRate(
  recorder: RateSampleRecorder,
  payment: OwnPayment,
  logger: Logger,
): Promise<void> {
  const fields = { idempotencyKey: payment.runId, corridor: payment.corridor.id };
  try {
    const result = ownPaymentSample(payment);
    if ("skipped" in result) {
      logger.log("info", "corridor.rate_history.own_payment_skipped", {
        ...fields,
        reason: result.skipped,
      });
      return;
    }
    await recorder.record(result.sample);
  } catch (error) {
    logger.log("warn", "corridor.rate_history.own_payment_failed", {
      ...fields,
      reason: error instanceof Error ? error.message : String(error),
    });
  }
}
