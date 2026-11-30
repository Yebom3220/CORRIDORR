// Deploy the registry and attester contracts on a network (#696).
// Order and parameters: docs/mainnet-registry.md §3.
//
//   pnpm deploy:registry --admin G...                 # dry run: ids, state, simulations
//   pnpm deploy:registry --admin G... --build         # unsigned XDR of the next step
//   pnpm deploy:registry --admin G... --send tx.xdr   # submit it once signed
//
//   --network testnet|public     default testnet; public also needs --allow-mainnet
//   --label NAME                 default "v1"; names this deployment (see below)
//   --min-interval LEDGERS       attester cooldown, default 720
//   --enrol G...                 also add_attester(G...) as the last step
//   --valid-minutes N            how long a built transaction may be signed, default 60
//   --skip-build                 use the wasm already in contracts/target
//
// The admin is a multisig account, so this script NEVER takes a secret key. It
// builds each transaction with the admin as its source; the signers sign the XDR
// (`stellar tx sign`, or any signing tool) and it is submitted with --send.
//
// One step per transaction, in order: upload registry wasm, upload attester wasm,
// deploy registry (attester = admin for now), deploy attester, set_attester, and
// optionally add_attester. Each run reads the chain to see what is already done,
// so it can be stopped and resumed at any step. Contract ids follow from the
// admin, the label and the network, so they are known before anything is sent,
// and running again with the same three can never create a second pair.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Account,
  Address,
  Contract,
  hash,
  Keypair,
  nativeToScVal,
  Operation,
  rpc,
  scValToNative,
  StrKey,
  Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { loadDeployments, type DeploymentEntry } from "@corridor/registry";

export interface DeployOptions {
  network: string;
  admin: string;
  label: string;
  minInterval: number;
  enrol?: string;
  validMinutes: number;
  mode: "dry-run" | "build" | "send";
  sendPath?: string;
  allowMainnet: boolean;
  skipBuild: boolean;
}

const USAGE =
  "usage: pnpm deploy:registry --admin G... [--network testnet|public] [--allow-mainnet] " +
  "[--label name] [--min-interval n] [--enrol G...] [--valid-minutes n] [--skip-build] " +
  "[--build | --send file]";

export function parseDeployArgs(argv: readonly string[]): DeployOptions {
  const o: DeployOptions = {
    network: "testnet",
    admin: "",
    label: "v1",
    minInterval: 720,
    validMinutes: 60,
    mode: "dry-run",
    allowMainnet: false,
    skipBuild: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--"))
        throw new Error(`${arg} needs a value\n${USAGE}`);
      return v;
    };
    const count = (max: number) => {
      const v = value();
      if (!/^\d+$/.test(v) || Number(v) < 1 || Number(v) > max) {
        throw new Error(`${arg} must be a whole number from 1 to ${max}`);
      }
      return Number(v);
    };
    if (arg === "--build" || arg === "--send") {
      if (o.mode !== "dry-run") throw new Error(`give only one of --build and --send`);
      o.mode = arg === "--build" ? "build" : "send";
      if (arg === "--send") o.sendPath = value();
    } else if (arg === "--allow-mainnet") o.allowMainnet = true;
    else if (arg === "--skip-build") o.skipBuild = true;
    else if (arg === "--network") o.network = value();
    else if (arg === "--admin") o.admin = value();
    else if (arg === "--enrol") o.enrol = value();
    else if (arg === "--label") o.label = value();
    else if (arg === "--min-interval") o.minInterval = count(4_000_000);
    else if (arg === "--valid-minutes") o.validMinutes = count(7 * 24 * 60);
    else throw new Error(`unknown argument ${arg}\n${USAGE}`);
  }
  if (!StrKey.isValidEd25519PublicKey(o.admin)) {
    throw new Error(`--admin must be the admin account's G... address\n${USAGE}`);
  }
  if (o.enrol !== undefined && !StrKey.isValidEd25519PublicKey(o.enrol)) {
    throw new Error("--enrol must be a G... address");
  }
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(o.label)) {
    throw new Error("--label may only use letters, digits, . _ -");
  }
  if (o.network !== "testnet" && o.network !== "public") {
    throw new Error("--network must be testnet or public");
  }
  if (o.network === "public" && !o.allowMainnet) {
    throw new Error("refusing the public network without --allow-mainnet");
  }
  return o;
}

export function deploymentSalt(label: string, contract: "registry" | "attester"): Buffer {
  return createHash("sha256").update(`corridor-deploy/${label}/${contract}`).digest();
}

/** The id a contract deployed by `deployer` with `salt` will have. */
export function contractIdFor(passphrase: string, deployer: string, salt: Buffer): string {
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: hash(Buffer.from(passphrase)),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({
          address: new Address(deployer).toScAddress(),
          salt,
        }),
      ),
    }),
  );
  return StrKey.encodeContract(hash(preimage.toXDR()));
}

/** What the chain already holds. */
export interface DeployState {
  registryWasm: boolean;
  attesterWasm: boolean;
  registry: boolean;
  attester: boolean;
  /** The registry's `attester()`, once the registry exists. */
  linkedAttester?: string;
  /** `is_attester(--enrol)`, once the attester exists. */
  enrolled?: boolean;
}

export type DeployStep =
  | "upload-registry"
  | "upload-attester"
  | "deploy-registry"
  | "deploy-attester"
  | "set-attester"
  | "add-attester";

/** The steps still to do, in order. */
export function remainingSteps(
  state: DeployState,
  attesterId: string,
  enrol?: string,
): DeployStep[] {
  const steps: DeployStep[] = [];
  if (!state.registry && !state.registryWasm) steps.push("upload-registry");
  if (!state.attester && !state.attesterWasm) steps.push("upload-attester");
  if (!state.registry) steps.push("deploy-registry");
  if (!state.attester) steps.push("deploy-attester");
  if (state.linkedAttester !== attesterId) steps.push("set-attester");
  if (enrol && !state.enrolled) steps.push("add-attester");
  return steps;
}

interface Plan {
  readonly options: DeployOptions;
  readonly passphrase: string;
  readonly registryId: string;
  readonly attesterId: string;
  readonly wasm: { registry: Buffer; attester: Buffer };
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest();

export function operationFor(plan: Plan, step: DeployStep): xdr.Operation {
  const { admin, label, minInterval, enrol } = plan.options;
  const address = (a: string) => new Address(a).toScVal();
  switch (step) {
    case "upload-registry":
      return Operation.uploadContractWasm({ wasm: plan.wasm.registry });
    case "upload-attester":
      return Operation.uploadContractWasm({ wasm: plan.wasm.attester });
    case "deploy-registry":
      return Operation.createCustomContract({
        address: new Address(admin),
        wasmHash: sha256(plan.wasm.registry),
        salt: deploymentSalt(label, "registry"),
        // The attester does not exist yet; set-attester replaces this.
        constructorArgs: [address(admin), address(admin)],
      });
    case "deploy-attester":
      return Operation.createCustomContract({
        address: new Address(admin),
        wasmHash: sha256(plan.wasm.attester),
        salt: deploymentSalt(label, "attester"),
        constructorArgs: [
          address(admin),
          address(plan.registryId),
          nativeToScVal(minInterval, { type: "u32" }),
        ],
      });
    case "set-attester":
      return new Contract(plan.registryId).call("set_attester", address(plan.attesterId));
    case "add-attester":
      return new Contract(plan.attesterId).call("add_attester", address(enrol!));
  }
}

async function exists(server: rpc.Server, key: xdr.LedgerKey): Promise<boolean> {
  // An RPC error propagates: it must never read as "not deployed yet".
  return (await server.getLedgerEntries(key)).entries.length > 0;
}

async function view(
  server: rpc.Server,
  passphrase: string,
  contractId: string,
  method: string,
  ...args: xdr.ScVal[]
): Promise<unknown> {
  const tx = new TransactionBuilder(new Account(Keypair.random().publicKey(), "0"), {
    fee: "100",
    networkPassphrase: passphrase,
  })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) {
    throw new Error(`could not read ${method}() from ${contractId}`);
  }
  return scValToNative(sim.result.retval);
}

async function readState(server: rpc.Server, plan: Plan): Promise<DeployState> {
  const code = (wasm: Buffer) =>
    xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: sha256(wasm) }));
  const state: DeployState = {
    registryWasm: await exists(server, code(plan.wasm.registry)),
    attesterWasm: await exists(server, code(plan.wasm.attester)),
    registry: await exists(server, new Contract(plan.registryId).getFootprint()),
    attester: await exists(server, new Contract(plan.attesterId).getFootprint()),
  };
  if (state.registry) {
    state.linkedAttester = String(
      await view(server, plan.passphrase, plan.registryId, "attester"),
    );
  }
  if (state.attester && plan.options.enrol) {
    state.enrolled = Boolean(
      await view(
        server,
        plan.passphrase,
        plan.attesterId,
        "is_attester",
        new Address(plan.options.enrol).toScVal(),
      ),
    );
  }
  return state;
}

function unsigned(plan: Plan, source: Account, op: xdr.Operation): Transaction {
  return new TransactionBuilder(source, { fee: "100000", networkPassphrase: plan.passphrase })
    .addOperation(op)
    .setTimeout(plan.options.validMinutes * 60)
    .build();
}

/** Why a step cannot be simulated yet, or undefined when it can. */
export function blockedBy(step: DeployStep, state: DeployState): string | undefined {
  if (step === "deploy-registry" && !state.registryWasm)
    return "the registry wasm is not uploaded";
  if (step === "deploy-attester" && !state.attesterWasm)
    return "the attester wasm is not uploaded";
  if (step === "set-attester" && !state.registry) return "the registry is not deployed";
  if (step === "add-attester" && !state.attester) return "the attester is not deployed";
  return undefined;
}

async function dryRun(
  server: rpc.Server,
  plan: Plan,
  state: DeployState,
  steps: DeployStep[],
) {
  const source = await server.getAccount(plan.options.admin);
  for (const [i, step] of steps.entries()) {
    const blocker = blockedBy(step, state);
    if (blocker) {
      console.log(`${i + 1}. ${step}: not simulated, ${blocker} yet`);
      continue;
    }
    const account = new Account(source.accountId(), source.sequenceNumber());
    const sim = await server.simulateTransaction(
      unsigned(plan, account, operationFor(plan, step)),
    );
    if (rpc.Api.isSimulationError(sim))
      throw new Error(`${step} simulation failed: ${sim.error}`);
    console.log(`${i + 1}. ${step}: simulation ok (resource fee ${sim.minResourceFee})`);
  }
  console.log("Dry run: nothing was signed or sent.");
}

async function build(server: rpc.Server, plan: Plan, state: DeployState, step: DeployStep) {
  const blocker = blockedBy(step, state);
  if (blocker) throw new Error(`${step}: ${blocker}`);
  const tx = unsigned(
    plan,
    await server.getAccount(plan.options.admin),
    operationFor(plan, step),
  );
  // Adds the resource footprint and fee, so what is signed is what is sent.
  const prepared = await server.prepareTransaction(tx);
  console.log(`next step: ${step}`);
  console.log(`sign this with the admin's signers, then pass it to --send:`);
  console.log(prepared.toXDR());
}

async function send(server: rpc.Server, plan: Plan) {
  const text = readFileSync(plan.options.sendPath!, "utf8").trim();
  const tx = TransactionBuilder.fromXDR(text, plan.passphrase);
  if (!(tx instanceof Transaction) || tx.source !== plan.options.admin) {
    throw new Error("that transaction does not come from the admin account");
  }
  if (tx.signatures.length === 0) throw new Error("that transaction is not signed");
  const sent = await server.sendTransaction(tx);
  if (sent.status !== "PENDING" && sent.status !== "DUPLICATE") {
    // The XDR result union: a code such as tx_bad_auth when signatures fall short.
    const why = JSON.stringify(sent.errorResult?.result) ?? "no reason given";
    throw new Error(`not accepted (${sent.status}: ${why}). Signed by enough signers?`);
  }
  const done = await server.pollTransaction(sent.hash, { attempts: 45 });
  if (done.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
    throw new Error(`transaction ${sent.hash} ended ${done.status}`);
  }
  console.log(`transaction ${sent.hash} succeeded in ledger ${done.ledger}`);
}

function loadWasm(skipBuild: boolean): Plan["wasm"] {
  const contracts = fileURLToPath(new URL("../contracts", import.meta.url));
  if (!skipBuild)
    execFileSync("stellar", ["contract", "build"], { cwd: contracts, stdio: "inherit" });
  const read = (name: string) =>
    readFileSync(join(contracts, "target", "wasm32v1-none", "release", `${name}.wasm`));
  return { registry: read("corridor_registry"), attester: read("corridor_attester") };
}

export async function deploy(options: DeployOptions): Promise<void> {
  const entry = loadDeployments()[options.network] as DeploymentEntry | undefined;
  if (!entry) throw new Error(`no "${options.network}" entry in contracts/deployments.json`);
  const server = new rpc.Server(entry.rpcUrl);
  const plan: Plan = {
    options,
    passphrase: entry.networkPassphrase,
    registryId: contractIdFor(
      entry.networkPassphrase,
      options.admin,
      deploymentSalt(options.label, "registry"),
    ),
    attesterId: contractIdFor(
      entry.networkPassphrase,
      options.admin,
      deploymentSalt(options.label, "attester"),
    ),
    wasm: loadWasm(options.skipBuild),
  };

  console.log(`network   ${options.network} (label ${options.label})`);
  console.log(`admin     ${options.admin}`);
  console.log(`registry  ${plan.registryId}`);
  console.log(`attester  ${plan.attesterId}`);
  console.log(`wasm      registry ${sha256(plan.wasm.registry).toString("hex")}`);
  console.log(`          attester ${sha256(plan.wasm.attester).toString("hex")}`);

  if (options.mode === "send") await send(server, plan);

  const state = await readState(server, plan);
  const steps = remainingSteps(state, plan.attesterId, options.enrol);
  if (steps.length === 0) {
    console.log("✓ done: both contracts are deployed and linked.");
    return;
  }
  console.log(`remaining ${steps.join(", ")}`);
  if (options.mode === "build") await build(server, plan, state, steps[0]!);
  else if (options.mode === "dry-run") await dryRun(server, plan, state, steps);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  Promise.resolve()
    .then(() => deploy(parseDeployArgs(process.argv.slice(2))))
    .catch((error: unknown) => {
      console.error(`✗ ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    });
}
