import { describe, expect, it } from "vitest";
import { Networks } from "@stellar/stellar-sdk";
import {
  blockedBy,
  contractIdFor,
  deploymentSalt,
  parseDeployArgs,
  remainingSteps,
  type DeployState,
} from "../scripts/deploy-registry";

const ADMIN = "GBARGD7TRR5SNIRPQ3HHHF3DJYM4LCUHIKO5N35IEQIKFGCBLPWNHHPN";
const nothing: DeployState = {
  registryWasm: false,
  attesterWasm: false,
  registry: false,
  attester: false,
};

describe("deploy:registry (#696)", () => {
  it("predicts the ids the testnet rehearsal deployed (docs/deploy-rehearsal.md)", () => {
    const id = (c: "registry" | "attester") =>
      contractIdFor(Networks.TESTNET, ADMIN, deploymentSalt("rehearsal-696", c));
    expect(id("registry")).toBe("CD3YYGRTGD5DEWOLOTSOIBKKGQ2XAXLTIT36UIEVBIU6YYYIADWYVXAV");
    expect(id("attester")).toBe("CCF3VGPL7DISC7BAQUG2GACKFCOR7RHARUBWMHJA3ZR56KPK2WGJ4RTG");
    expect(
      contractIdFor(Networks.PUBLIC, ADMIN, deploymentSalt("rehearsal-696", "registry")),
    ).not.toBe(id("registry"));
  });

  it("deploys in order, registry first, set_attester after both", () => {
    expect(remainingSteps(nothing, "CATT", ADMIN)).toEqual([
      "upload-registry",
      "upload-attester",
      "deploy-registry",
      "deploy-attester",
      "set-attester",
      "add-attester",
    ]);
  });

  it("resumes from what the chain holds and repeats nothing", () => {
    const half = { ...nothing, registryWasm: true, attesterWasm: true, registry: true };
    expect(remainingSteps({ ...half, linkedAttester: ADMIN }, "CATT")).toEqual([
      "deploy-attester",
      "set-attester",
    ]);
    const done = { ...half, attester: true, linkedAttester: "CATT" };
    expect(remainingSteps(done, "CATT")).toEqual([]);
    expect(remainingSteps(done, "CATT", ADMIN)).toEqual(["add-attester"]);
    expect(remainingSteps({ ...done, enrolled: true }, "CATT", ADMIN)).toEqual([]);
  });

  it("says what a step is waiting for", () => {
    expect(blockedBy("upload-registry", nothing)).toBeUndefined();
    expect(blockedBy("deploy-registry", nothing)).toContain("not uploaded");
    expect(blockedBy("set-attester", nothing)).toContain("not deployed");
  });

  it("defaults to a testnet dry run", () => {
    expect(parseDeployArgs(["--admin", ADMIN])).toMatchObject({
      network: "testnet",
      mode: "dry-run",
      minInterval: 720,
    });
    expect(parseDeployArgs(["--admin", ADMIN, "--send", "t.xdr"])).toMatchObject({
      mode: "send",
      sendPath: "t.xdr",
    });
  });

  it.each([
    ["no admin", []],
    ["a secret as admin", ["--admin", `S${"A".repeat(55)}`]],
    ["mainnet unasked", ["--admin", ADMIN, "--network", "public"]],
    ["an unknown network", ["--admin", ADMIN, "--network", "futurenet"]],
    ["both modes", ["--admin", ADMIN, "--build", "--send", "t"]],
    ["a bad interval", ["--admin", ADMIN, "--min-interval", "0"]],
    ["a secret flag", ["--admin", ADMIN, "--secret", "x"]],
    ["a bad enrol", ["--admin", ADMIN, "--enrol", "nope"]],
  ])("refuses %s", (_name, argv) => {
    expect(() => parseDeployArgs(argv)).toThrow();
  });
});
