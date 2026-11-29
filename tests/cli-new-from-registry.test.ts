import { describe, expect, it, vi } from "vitest";
import { manifestFromAttestation, parseCorridorYaml } from "@corridor/manifest";
import { newCommand, parseNewArgs } from "../packages/cli/src/new";

const attestation = {
  domain: "anchor.example",
  seps: [1, 10, 31],
  probesRun: ["toml_fetch", "sep10_auth", "sep31_info"] as const,
  probesPassed: ["toml_fetch", "sep10_auth", "sep31_info"] as const,
  tomlHash: "ab".repeat(32),
  attestedLedger: 123,
  attester: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
  receiveAssets: ["USDC"],
};

describe("corridor new --from-registry (#670)", () => {
  it("takes the domain after the flag", () => {
    const parsed = parseNewArgs(["--from-registry", "anchor.example"]);
    expect(parsed.ok && parsed.value).toMatchObject({
      domain: "anchor.example",
      fromRegistry: true,
    });
  });

  it("fills only attested facts and leaves the rest as TODOs", () => {
    const draft = manifestFromAttestation(attestation);
    expect(draft).toContain("home_domain: anchor.example");
    expect(draft).toMatch(/source_jurisdiction: "TODO/);
    expect(draft).toMatch(/dest_jurisdiction: "TODO/);
    expect(draft).toContain("network: testnet");
    expect(draft).not.toMatch(/asset: USDC\n {2}protocol/);
  });

  it("uses the declared country when there is one", () => {
    const draft = manifestFromAttestation({ ...attestation, country: "NG" });
    expect(draft).toContain("dest_jurisdiction: NG");
  });

  it("writes a draft that fails validation until the TODOs are filled", () => {
    expect(parseCorridorYaml(manifestFromAttestation(attestation)).ok).toBe(false);
  });

  it("refuses an anchor that does not attest SEP-31", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const code = await newCommand(["--from-registry", "anchor.example"], {
      registry: {
        getAnchor: async () => ({
          ...attestation,
          seps: [1],
          staleness: 1,
          servesSep31: false,
        }),
      },
    });
    expect(code).toBe(1);
    error.mockRestore();
  });
});
