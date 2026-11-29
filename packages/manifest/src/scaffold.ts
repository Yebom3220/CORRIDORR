import { stringify as stringifyYaml } from "yaml";
import { tomlValue, sepBit, probeBit, type ProbeResult } from "@corridor/probe";

export interface ManifestFromProbeOptions {
  /** Source asset name/code. Default "USDC". */
  readonly sourceAsset?: string;
  /** Network: "public" | "testnet". Default "public". */
  readonly network?: "public" | "testnet";
  /** Allow scaffolding when SEP-31 is not advertised. */
  readonly allowNotRunnable?: boolean;
  /** Override today's date (YYYY-MM-DD) for deterministic testing. */
  readonly today?: string;
  /** Explicit receive assets list, overriding parsing from sep31_info outcome detail. */
  readonly receiveAssets?: readonly string[];
  /** Explicit dest asset, overriding heuristic. */
  readonly destAsset?: string;
}

export function manifestFromProbe(
  result: ProbeResult,
  toml: string,
  opts: ManifestFromProbeOptions = {},
): string {
  const sep31Advertised =
    (result.seps & sepBit(31)) !== 0 || tomlValue(toml, "DIRECT_PAYMENT_SERVER") !== undefined;
  if (!sep31Advertised && !opts.allowNotRunnable) {
    throw new Error(
      `anchor "${result.domain}" does not advertise SEP-31 (DIRECT_PAYMENT_SERVER). Consider SEP-6 or SEP-24 support, or re-run with --allow-not-runnable.`,
    );
  }

  const transfer_server_sep31 = tomlValue(toml, "DIRECT_PAYMENT_SERVER");
  const web_auth = tomlValue(toml, "WEB_AUTH_ENDPOINT");
  const kyc_server = tomlValue(toml, "KYC_SERVER");
  const quote_server = tomlValue(toml, "ANCHOR_QUOTE_SERVER");

  const tomlFetchPassed = (result.probesPassed & probeBit("toml_fetch")) !== 0;
  const sep31Passed = (result.probesPassed & probeBit("sep31_info")) !== 0;
  const sep38Passed = (result.probesPassed & probeBit("sep38_quote")) !== 0;

  const verified = tomlFetchPassed && sep31Passed;
  const today = opts.today ?? new Date().toISOString().slice(0, 10);

  let status_note: string | undefined;
  let endpoints_verified_at: string | undefined;

  if (verified) {
    endpoints_verified_at = today;
  } else {
    const failedProbes: string[] = [];
    for (const outcome of result.outcomes) {
      if (!outcome.passed) {
        failedProbes.push(outcome.probe);
      }
    }
    if (failedProbes.length === 0) {
      if (!tomlFetchPassed) failedProbes.push("toml_fetch");
      if (!sep31Passed) failedProbes.push("sep31_info");
    }
    status_note = `Unverified endpoints: failed probes: ${failedProbes.join(", ")}`;
  }

  // Determine receive assets
  let receiveAssets: readonly string[] | undefined =
    opts.receiveAssets ?? result.sep31ReceiveAssets ?? result.receiveAssets;
  if (!receiveAssets) {
    const sep31Outcome = result.outcomes.find((o) => o.probe === "sep31_info");
    if (sep31Outcome && sep31Outcome.detail.startsWith("receives ")) {
      receiveAssets = sep31Outcome.detail
        .replace(/^receives\s+/i, "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else {
      receiveAssets = [];
    }
  }

  let destAsset = opts.destAsset;
  if (!destAsset) {
    const iso = receiveAssets.find((a) => /^iso4217:/i.test(a));
    if (iso) {
      destAsset = iso;
    } else {
      destAsset = "TODO: specify destination asset (e.g. iso4217:EUR)";
    }
  }

  const sourceAsset = opts.sourceAsset ?? "USDC";
  const network = opts.network ?? "public";
  const quote_source = sep38Passed ? "sep38" : "external";

  let destCurrencyCode = "DEST";
  if (destAsset.startsWith("iso4217:")) {
    destCurrencyCode = destAsset.slice("iso4217:".length).toUpperCase();
  }

  const sourceCurrencyCode = sourceAsset === "USDC" ? "USD" : sourceAsset;
  const path = [sourceCurrencyCode, sourceAsset, destCurrencyCode];

  const asset_issuer =
    network === "testnet"
      ? "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5"
      : "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";

  const destJurisdiction =
    destCurrencyCode !== "DEST" ? destCurrencyCode.slice(0, 2).toUpperCase() : "US";

  const cleanId = result.domain
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

  const manifestObj: Record<string, unknown> = {
    id: cleanId,
    ...(status_note ? { status_note } : {}),
    source: {
      name: `${sourceCurrencyCode} Sending Anchor`,
      asset: sourceAsset,
      endpoints: {
        home_domain: "sending-anchor.example",
      },
    },
    dest: {
      name: `${result.domain} Receiving Anchor`,
      asset: destAsset,
      protocol: "sep31",
      endpoints: {
        home_domain: result.domain,
        ...(transfer_server_sep31 ? { transfer_server_sep31 } : {}),
        ...(web_auth ? { web_auth } : {}),
        ...(kyc_server ? { kyc_server } : {}),
        ...(quote_server ? { quote_server } : {}),
        ...(endpoints_verified_at ? { endpoints_verified_at } : {}),
      },
    },
    fx: {
      path,
      quote_source,
      who_holds_risk: "receiving_anchor",
      quote_ttl_seconds: 60,
    },
    compliance: {
      source_jurisdiction: "US",
      dest_jurisdiction: destJurisdiction,
      travel_rule_profile: "default",
    },
    settlement: {
      bridge_asset: "USDC",
      network,
      asset_issuer,
    },
    recovery: {
      max_retries: 3,
      timeout_seconds: 900,
      rollback: "refund_sender",
    },
  };

  return stringifyYaml(manifestObj);
}

/** The attested facts a draft is built from. `AnchorAttestation` satisfies it. */
export interface AttestedAnchorData {
  readonly domain: string;
  readonly seps: readonly number[];
  readonly probesPassed: readonly string[];
  readonly attestedLedger?: number;
  /** Asset codes the anchor's SEP-31 `/info` listed as receivable. */
  readonly receiveAssets?: readonly string[];
  /** Declared in the anchor's stellar.toml, not verified. */
  readonly country?: string;
}

export interface ManifestFromAttestationOptions {
  /** Source asset name/code. Default "USDC". */
  readonly sourceAsset?: string;
  /** Network: "public" | "testnet". Default "testnet". */
  readonly network?: "public" | "testnet";
  /** Allow scaffolding when SEP-31 is not attested. */
  readonly allowNotRunnable?: boolean;
}

/** True when the attestation says the anchor advertises SEP-31 and `/info` answered. */
export function attestsSep31(attestation: AttestedAnchorData): boolean {
  return attestation.seps.includes(31) && attestation.probesPassed.includes("sep31_info");
}

/**
 * A draft corridor manifest from an on-chain attestation (#670).
 *
 * Only what the registry holds is filled in. It records no endpoint URLs and no
 * payout currency, so those are `TODO` values that fail validation until a
 * person fills them from the anchor's own stellar.toml.
 */
export function manifestFromAttestation(
  attestation: AttestedAnchorData,
  opts: ManifestFromAttestationOptions = {},
): string {
  if (!attestsSep31(attestation) && !opts.allowNotRunnable) {
    throw new Error(
      `anchor "${attestation.domain}" does not attest serving SEP-31 (requires SEP-31 advertised and sep31_info probe passed). Re-run with --allow-not-runnable to scaffold anyway.`,
    );
  }

  const sourceAsset = opts.sourceAsset ?? "USDC";
  const network = opts.network ?? "testnet";
  const sourceCurrencyCode = sourceAsset === "USDC" ? "USD" : sourceAsset;
  const asset_issuer =
    network === "testnet"
      ? "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5"
      : "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
  const received = attestation.receiveAssets?.join(", ") || "none recorded";
  const destAsset = "TODO: payout asset, e.g. iso4217:EUR";

  return stringifyYaml({
    id: attestation.domain
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, ""),
    status_note: `Draft from the registry attestation of ${attestation.domain} at ledger ${attestation.attestedLedger ?? "unknown"}. Attested receive assets: ${received}. Fill every TODO before use.`,
    source: {
      name: `${sourceCurrencyCode} Sending Anchor`,
      asset: sourceAsset,
      endpoints: { home_domain: "TODO: sending anchor home domain" },
    },
    dest: {
      name: `${attestation.domain} Receiving Anchor`,
      asset: destAsset,
      protocol: "sep31",
      endpoints: {
        home_domain: attestation.domain,
        transfer_server_sep31: "[TODO: DIRECT_PAYMENT_SERVER from stellar.toml]",
        ...(attestation.probesPassed.includes("sep10_auth")
          ? { web_auth: "[TODO: WEB_AUTH_ENDPOINT from stellar.toml]" }
          : {}),
      },
    },
    fx: {
      path: [sourceCurrencyCode, sourceAsset, "TODO: payout currency"],
      quote_source: attestation.probesPassed.includes("sep38_quote") ? "sep38" : "external",
      who_holds_risk: "receiving_anchor",
      quote_ttl_seconds: 60,
    },
    compliance: {
      source_jurisdiction: "TODO: sender country",
      dest_jurisdiction: attestation.country ?? "TODO: payout country",
      travel_rule_profile: "default",
    },
    settlement: { bridge_asset: "USDC", network, asset_issuer },
    recovery: { max_retries: 3, timeout_seconds: 900, rollback: "refund_sender" },
  });
}
