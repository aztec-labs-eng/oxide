#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const usage =
  "Usage: deploy/rollout.mjs --env <env> [--file <desired.json>] [--profile <aws profile>] [--dry-run|--execute] [--yes]";
export const phases = ["converge", "approve-pcr0", "publish", "cutover", "fund"];
/** Phases with an irreversible or outward-facing step: starting the enclave fleet, moving the registry pointers. */
export const reviewedPhases = new Set(["approve-pcr0", "cutover"]);
const pluginCache = path.join(homedir(), ".terraform.d", "plugin-cache");

export function generationTargets(generation) {
  return [
    `aws_eip.generation_services["${generation}"]`,
    `module.generation_gateway["${generation}"]`,
    "aws_ssm_parameter.generation_handles",
    `aws_vpc_security_group_ingress_rule.generation_cache["${generation}"]`,
    `aws_vpc_security_group_ingress_rule.generation_database["${generation}"]`,
  ];
}

/** Refuses deletions and creations outside the generation. Returns the updates for the operator to review. */
export function assertBootstrapPlan(plan, generation) {
  const allowed = [
    `aws_eip.generation_services["${generation}"]`,
    `module.generation_gateway["${generation}"].`,
    `aws_ssm_parameter.generation_handles["${generation}/`,
    `aws_vpc_security_group_ingress_rule.generation_cache["${generation}"]`,
    `aws_vpc_security_group_ingress_rule.generation_database["${generation}"]`,
  ];
  const updates = [];
  for (const resource of plan.resource_changes ?? []) {
    const actions = resource.change.actions;
    if (actions.includes("delete")) throw new Error(`Bootstrap removes ${resource.address}`);
    if (actions.includes("create") && !allowed.some((prefix) => resource.address.startsWith(prefix)))
      throw new Error(`Bootstrap creates ${resource.address} outside generation ${generation}`);
    if (actions.includes("update")) updates.push(resource.address);
  }
  return updates;
}

/** Makes label snapshot paths absolute, because the resolved copy is read from another directory. */
export function anchorSnapshots(spec, file) {
  for (const label of Object.values(spec.labels))
    if (label.snapshot) label.snapshot = path.resolve(path.dirname(file), label.snapshot);
  return spec;
}

export function readyTargets(nodes, phase) {
  const byId = new Map(nodes.map((node) => [node.resource.id, node]));
  const eligible = (id, visited = new Set()) => {
    if (visited.has(id)) throw new Error(`Dependency cycle at ${id}`);
    const node = byId.get(id);
    if (!node || node.baseline.blocked) return false;
    if (node.baseline.complete)
      return node.resource.dependencies.every((dependency) => eligible(dependency, new Set(visited).add(id)));
    if (node.resource.operation === "read" || (node.resource.phase ?? "converge") !== phase) return false;
    const next = new Set(visited).add(id);
    return node.resource.dependencies.every((dependency) => eligible(dependency, next));
  };
  return nodes
    .filter(
      (node) =>
        !node.baseline.complete &&
        node.resource.operation !== "read" &&
        (node.resource.phase ?? "converge") === phase &&
        eligible(node.resource.id),
    )
    .map((node) => node.resource.id);
}

/** Every entry that is not complete, checks included. The run is done only when this is empty. */
export function remaining(nodes) {
  return nodes.filter((node) => !node.baseline.complete).map((node) => node.resource.id);
}

export async function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      env: { type: "string" },
      file: { type: "string" },
      profile: { type: "string" },
      execute: { type: "boolean" },
      "dry-run": { type: "boolean" },
      yes: { type: "boolean" },
    },
  });
  const environment = values.env;
  if (!environment || (values.execute && values["dry-run"])) throw new Error(usage);
  const execute = Boolean(values.execute);
  const file = path.resolve(values.file ?? path.join(root, "deployments", `${environment}.json`));
  const profile = values.profile ?? `oxide-${environment}`;
  const api = (name) => {
    const built = path.join(root, "yarn-project/scripts/dest/deploy/desired", `${name}.js`);
    if (!existsSync(built)) throw new Error("The deployment CLI is not built. Run deploy/build.sh first.");
    return import(pathToFileURL(built).href);
  };
  const { readDesiredEnvironment, runtimeGeneration } = await api("spec");
  const desired = readDesiredEnvironment(file);
  if (desired.spec.environment !== environment) throw new Error("The desired-state file selects another environment.");
  const generation = runtimeGeneration(desired.spec);
  const workDir = path.join(root, ".deploy-plans", environment);
  const runDir = path.join(workDir, "runs", `${new Date().toISOString().replaceAll(":", "-")}-upgrade`);
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  let serial = 0;
  const redactions = [];
  const redact = (text) => {
    for (const value of redactions)
      text = text.replaceAll(value, "[redacted]").replaceAll(encodeURIComponent(value), "[redacted]");
    return text;
  };
  const command = (binary, arguments_, options = {}) => {
    const result = spawnSync(binary, arguments_, {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 128 * 1024 * 1024,
      env: process.env,
      ...options,
    });
    const output = redact(`${result.stdout ?? ""}${result.stderr ?? ""}`);
    const log = path.join(runDir, `${String(++serial).padStart(3, "0")}-${path.basename(binary)}.log`);
    writeFileSync(log, output, { mode: 0o600 });
    if (result.error || result.status !== 0) throw new Error(`${binary} failed; inspect ${log}`);
    return result.stdout;
  };
  const streamCommand = (binary, arguments_) => {
    const log = path.join(runDir, `${String(++serial).padStart(3, "0")}-${path.basename(binary)}.log`);
    writeFileSync(log, "", { mode: 0o600 });
    return new Promise((resolve, reject) => {
      const child = spawn(binary, arguments_, { cwd: root, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
      const forward = (stream, target) => {
        let pending = "";
        const emit = (line) => {
          const text = `${redact(line)}\n`;
          appendFileSync(log, text);
          target.write(text);
        };
        stream.setEncoding("utf8").on("data", (chunk) => {
          const lines = (pending + chunk).split("\n");
          pending = lines.pop();
          lines.forEach(emit);
        });
        return () => pending && emit(pending);
      };
      const flushes = [forward(child.stdout, process.stdout), forward(child.stderr, process.stderr)];
      child.on("error", reject);
      child.on("close", (status) => {
        flushes.forEach((flush) => flush());
        status === 0 ? resolve() : reject(new Error(`${binary} failed; inspect ${log}`));
      });
    });
  };
  const confirm = async (question) => {
    if (values.yes) return;
    if (!process.stdin.isTTY) throw new Error(`${question} A run without a terminal needs --yes.`);
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = await prompt.question(`${question} [y/N] `);
      if (answer.trim().toLowerCase() !== "y") throw new Error("Stopped by the operator.");
    } finally {
      prompt.close();
    }
  };
  const awsEnv = () => {
    const result = spawnSync("aws", ["configure", "export-credentials", "--profile", profile, "--format", "process"], {
      encoding: "utf8",
    });
    if (result.status !== 0) throw new Error(`SSO credentials unavailable: aws sso login --profile ${profile}`);
    const credentials = JSON.parse(result.stdout);
    for (const key of ["AccessKeyId", "SecretAccessKey", "SessionToken"]) redactions.push(credentials[key]);
    const env = {
      ...process.env,
      AWS_ACCESS_KEY_ID: credentials.AccessKeyId,
      AWS_SECRET_ACCESS_KEY: credentials.SecretAccessKey,
      AWS_SESSION_TOKEN: credentials.SessionToken,
      AWS_PAGER: "",
    };
    delete env.AWS_PROFILE;
    return env;
  };
  const account = command("aws", ["sts", "get-caller-identity", "--query", "Account", "--output", "text"], {
    env: awsEnv(),
  }).trim();
  if (account !== desired.spec.aws.accountId)
    throw new Error(`${profile} selects account ${account}, not the desired one`);
  const { readPlan, assertApplicable, savePlan, writePlan, formatPlan } = await api("plan");
  const baseArgs = (desiredFile) => ["--env", environment, "--file", desiredFile, "--profile", profile];
  const plan = (desiredFile, phase, targets = []) => {
    const out = path.join(runDir, `${String(++serial).padStart(3, "0")}-${phase}.plan.json`);
    console.log(`Plan ${phase}${targets.length ? `: ${targets.join(", ")}` : ""}`);
    const text = command(path.join(root, "deploy/deploy"), [
      "plan",
      ...baseArgs(desiredFile),
      "--operation",
      phase,
      ...targets.flatMap((target) => ["--target", target]),
      "--out",
      out,
    ]);
    return { out, value: readPlan(out), text };
  };
  /** Selects one phase from a full plan without reading the resources again; the apply still reads them first. */
  const derive = (full, phase, targets) => {
    const out = path.join(runDir, `${String(++serial).padStart(3, "0")}-${phase}.plan.json`);
    console.log(`Plan ${phase}: ${targets.join(", ")}`);
    const { environment: env, desiredDigest, implementationDigest, createdAt, nodes } = full.value;
    const value = savePlan({ environment: env, desiredDigest, implementationDigest, phase, targets, nodes }, createdAt);
    writePlan(out, value);
    return { out, value: readPlan(out), text: formatPlan(value) };
  };
  const sessionFile = path.join(workDir, "upgrade-session.json");
  const session = existsSync(sessionFile) ? read(sessionFile) : { desiredDigest: desired.digest };
  if (session.desiredDigest !== desired.digest)
    throw new Error(
      `The desired file changed since ${sessionFile} was written. Inspect its pending plan, then delete it.`,
    );
  const saveSession = () => writeFileSync(sessionFile, JSON.stringify(session, null, 2), { mode: 0o600 });
  const apply = async (desiredFile, saved) => {
    if (!execute) throw new Error("Dry run cannot apply a plan");
    assertApplicable(saved.value);
    const phase = saved.value.phase;
    console.log(saved.text ?? "");
    if (reviewedPhases.has(phase)) await confirm(`Apply the ${phase} plan ${path.basename(saved.out)}?`);
    const action = phase === "converge" ? ["apply"] : phase === "publish" ? ["publish"] : ["action", phase];
    session.pending = { file: desiredFile, out: saved.out };
    saveSession();
    console.log(`Apply ${phase}: ${saved.out}`);
    await streamCommand(path.join(root, "deploy/deploy"), [...action, ...baseArgs(desiredFile), "--plan", saved.out]);
    delete session.pending;
    saveSession();
  };
  console.log(`${execute ? "EXECUTE" : "DRY RUN"} upgrade of ${environment}. Evidence: ${runDir}`);

  const { createDesiredContext } = await api("context");
  const { resolveChainResources } = await api("resolve");
  const { addL2TokenObservations } = await api("l2_resources");
  const { addArtifactResources } = await api("artifacts");
  const { Resources } = await api("resources");
  const context = await createDesiredContext(desired.spec, profile);
  try {
    const managed = new Map(
      Object.entries(desired.spec.labels).flatMap(([version, config]) =>
        config.mode === "managed" ? [[version, { config }]] : [],
      ),
    );
    let enclavePcr0;
    if (managed.size) {
      const artifacts = await addArtifactResources(new Resources(), context, managed);
      try {
        enclavePcr0 = (await artifacts.enclave())?.pcr0;
      } finally {
        artifacts.close();
      }
    }
    const graph = await resolveChainResources(context, enclavePcr0);
    for (const [version, label] of graph.labels)
      addL2TokenObservations(graph.resources, label, graph.networkIds.get(version));
    const nodes = await graph.resources.observe();
    const blocked = nodes.filter((node) => node.baseline.blocked);
    if (blocked.length)
      throw new Error(`Chain preview is blocked: ${blocked.map((node) => node.resource.id).join(", ")}`);
    writeFileSync(
      path.join(runDir, "chain-preview.json"),
      JSON.stringify({ kind: "preview-not-an-apply-plan", desiredDigest: desired.digest, nodes }, null, 2),
      { mode: 0o600 },
    );
    redactions.push(context.rpc.value());
  } finally {
    context.aws.ssm.destroy();
    context.aws.secrets.destroy();
  }

  const resolved = path.join(workDir, `${environment}-resolved.json`);
  if (!generation) {
    writeFileSync(resolved, JSON.stringify(anchorSnapshots(read(file), file), null, 2), { mode: 0o600 });
    session.bootstrapComplete = true;
    session.resolvedChecksum = hash(readFileSync(resolved));
    saveSession();
  } else if (!session.bootstrapComplete || !execute) {
    const terraformRoot = path.join(workDir, "bootstrap-source/infra/bootstrap");
    mkdirSync(terraformRoot, { recursive: true, mode: 0o700 });
    for (const directory of ["bootstrap", "modules"])
      cpSync(path.join(root, "infra", directory), path.join(workDir, "bootstrap-source/infra", directory), {
        recursive: true,
        filter: (source) => !source.split(path.sep).includes(".terraform") && !/\.tfstate|\.tfplan/.test(source),
      });
    cpSync(path.join(terraformRoot, "backend.s3.tf.disabled"), path.join(terraformRoot, "backend.s3.tf"));
    mkdirSync(pluginCache, { recursive: true });
    const tf = (args) =>
      command("terraform", [`-chdir=${terraformRoot}`, ...args], {
        env: { ...awsEnv(), TF_PLUGIN_CACHE_DIR: pluginCache },
      });
    tf([
      "init",
      "-reconfigure",
      "-input=false",
      `-backend-config=bucket=oxide-infra-tfstate-${desired.spec.aws.accountId}`,
      `-backend-config=key=oxide-infra/${environment}/terraform.tfstate`,
      `-backend-config=region=${desired.spec.aws.region}`,
    ]);
    const tfplan = path.join(runDir, "bootstrap.tfplan");
    tf([
      "plan",
      "-input=false",
      ...(execute ? [] : ["-lock=false"]),
      `-var-file=deployment-envs/${environment}.tfvars`,
      ...generationTargets(generation).map((target) => `-target=${target}`),
      `-out=${tfplan}`,
    ]);
    const tfjson = JSON.parse(tf(["show", "-json", tfplan]));
    const updates = assertBootstrapPlan(tfjson, generation);
    writeFileSync(path.join(runDir, "bootstrap-plan.json"), JSON.stringify(tfjson), { mode: 0o600 });
    const creates = (tfjson.resource_changes ?? [])
      .filter((resource) => resource.change.actions.includes("create"))
      .map((resource) => resource.address);
    console.log(`Bootstrap creates ${creates.length} resources for generation ${generation}: ${creates.join(", ")}`);
    if (updates.length) console.log(`Bootstrap updates: ${updates.join(", ")}`);
    if (!execute) {
      const preview = plan(file, "converge");
      console.log(preview.text);
      console.log("Dry run complete. No bootstrap apply and no plan apply were run.");
      return;
    }
    if (session.pendingBootstrap)
      throw new Error(`An interrupted bootstrap apply needs inspection: ${session.pendingBootstrap}.`);
    if (creates.length || updates.length) {
      console.log(tf(["show", "-no-color", tfplan]));
      await confirm("Apply the bootstrap plan above?");
      session.pendingBootstrap = tfplan;
      saveSession();
      tf(["apply", "-input=false", tfplan]);
      delete session.pendingBootstrap;
    }
    const spec = anchorSnapshots(read(file), file);
    for (const [key, parameter] of [
      ["resolverGatewayUrl", "resolver-gateway/public-url"],
      ["accountServiceUrl", "account-service-url"],
    ]) {
      const name = `/oxide/${environment}/generations/${generation}/${parameter}`;
      let value;
      try {
        value = command(
          "aws",
          [
            "ssm",
            "get-parameter",
            "--region",
            desired.spec.aws.region,
            "--name",
            name,
            "--query",
            "Parameter.Value",
            "--output",
            "text",
          ],
          { env: awsEnv() },
        ).trim();
      } catch {
        throw new Error(
          `${name} does not exist. Add "${generation}" to runtime_generations in infra/bootstrap/deployment-envs/${environment}.tfvars and apply the bootstrap.`,
        );
      }
      const url = new URL(value);
      if (url.username || url.password || !["http:", "https:"].includes(url.protocol))
        throw new Error("Unexpected runtime URL");
      spec.manifest[key] = value;
    }
    writeFileSync(resolved, JSON.stringify(spec, null, 2), { mode: 0o600 });
    session.bootstrapComplete = true;
    session.resolvedChecksum = hash(readFileSync(resolved));
    saveSession();
  }
  if (hash(readFileSync(resolved)) !== session.resolvedChecksum)
    throw new Error("Resolved deployment inputs changed during the rollout.");
  if (!execute) {
    const preview = plan(resolved, "converge");
    console.log(preview.text);
    console.log("Dry run complete. No plan apply was run.");
    return;
  }
  if (session.pending) {
    const pending = { out: session.pending.out, value: readPlan(session.pending.out) };
    console.log(`Resume saved plan ${pending.out}`);
    await apply(session.pending.file, pending);
  }
  for (let round = 0; round < 30; round++) {
    const observed = plan(resolved, "converge");
    if (!remaining(observed.value.nodes).length) {
      writeFileSync(
        path.join(workDir, "upgrade-receipt.json"),
        JSON.stringify({ completedAt: new Date().toISOString(), plan: observed.out }),
        { mode: 0o600 },
      );
      console.log("Every resource is complete. Keep old services running until their obligations clear.");
      return;
    }
    let progressed = false;
    for (const phase of phases) {
      const targets = readyTargets(observed.value.nodes, phase);
      if (!targets.length) continue;
      const next = derive(observed, phase, targets);
      await apply(resolved, next);
      progressed = true;
      break;
    }
    if (!progressed) {
      const failing = observed.value.nodes.filter((node) => !node.baseline.complete);
      throw new Error(
        `No phase can advance. Incomplete: ${failing
          .map((node) => `${node.resource.id}${node.baseline.blocked ? ` (${node.baseline.blocked})` : ""}`)
          .join(", ")}. Inspect ${observed.out}; do not bypass dependency checks.`,
      );
    }
  }
  throw new Error("Deployment did not converge within 30 phases. Inspect the saved plans.");
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
