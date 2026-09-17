#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const phases = ["converge", "approve-pcr0", "publish", "cutover", "frontend"];
const bootstrapTargets = [
  "aws_ssm_parameter.generation_handles",
  "aws_vpc_security_group_ingress_rule.generation_cache",
  "aws_vpc_security_group_ingress_rule.generation_database",
  "module.deploy_role",
  "aws_iam_role_policy.service_runtime",
  "aws_iam_role_policy.relayer_runtime",
];
const bootstrapUpdates = new Set([
  "module.deploy_role.aws_iam_policy.boundary",
  "module.deploy_role.aws_iam_policy.fleet[0]",
  'module.deploy_role.module.oidc.aws_iam_role.this["deploy"]',
  'module.deploy_role.module.oidc.aws_iam_role_policy.inline["deploy:compute"]',
  'module.deploy_role.module.oidc.aws_iam_role_policy.inline["deploy:artifacts"]',
  'module.ecr.aws_ecr_repository.this["oxide-relayer"]',
]);

export function assertBootstrapPlan(plan) {
  for (const resource of plan.resource_changes ?? []) {
    const actions = resource.change.actions;
    if (actions.some((action) => action === "delete")) throw new Error(`Bootstrap removes ${resource.address}`);
    if (actions.includes("update") && !bootstrapUpdates.has(resource.address))
      throw new Error(`Unreviewed bootstrap update: ${resource.address}`);
    if (
      actions.includes("create") &&
      ![
        'aws_eip.generation_services["next"]',
        'module.generation_gateway["next"].',
        'aws_ssm_parameter.generation_handles["next/',
        'aws_vpc_security_group_ingress_rule.generation_cache["next"]',
        'aws_vpc_security_group_ingress_rule.generation_database["next"]',
        "aws_iam_role_policy.service_runtime",
        "aws_iam_role_policy.relayer_runtime",
      ].some((prefix) => resource.address.startsWith(prefix))
    )
      throw new Error(`Unreviewed bootstrap creation: ${resource.address}`);
  }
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

export function assertAdoptionPlan(plan, target = "canonical-staging") {
  const selected = new Set(plan.selected);
  for (const { resource } of plan.nodes) {
    if (
      selected.has(resource.id) &&
      resource.operation !== "read" &&
      resource.id !== `frontend/${target}` &&
      !resource.id.startsWith("frontend/artifacts/")
    )
      throw new Error(`Adoption would write ${resource.id}`);
  }
}

export async function main(argv = process.argv.slice(2), environment = "staging") {
  if (!["staging", "prod"].includes(environment)) throw new Error("Unsupported rollout environment");
  const production = environment === "prod";
  const canonicalTarget = production ? "canonical-production" : "canonical-staging";
  const canonicalResource = `frontend/${canonicalTarget}`;
  const oxideAccount = production ? "432342420910" : "469938015483";
  const walletAccount = production ? "478111025638" : "482881544723";
  const oxideProfile = `oxide-${environment}`;
  const walletProfile = `zkmoney-${environment}`;
  const guide = production ? "deploy/PRODUCTION.md" : "deploy/STAGING.md";

  const [mode, ...args] = argv;
  if (
    !["adopt", "upgrade"].includes(mode) ||
    args.some((arg) => !["--execute", "--dry-run"].includes(arg)) ||
    new Set(args).size !== args.length ||
    args.length > 1
  )
    throw new Error(`Usage: deploy/${environment}-adopt|${environment}-upgrade [--dry-run|--execute]`);
  const execute = args.includes("--execute");
  const bundle = path.join(root, `.deploy-plans/${environment}`);
  const releaseFile = path.join(bundle, "release.json");
  if (!existsSync(releaseFile))
    throw new Error(`Missing prepared release bundle .deploy-plans/${environment}/release.json. See ${guide}.`);
  const release = read(releaseFile);
  if (production && release.environment !== "prod") throw new Error("Production requires a production release bundle");
  for (const [file, checksum] of Object.entries(release.files)) {
    if (
      file.startsWith("/") ||
      file.split("/").includes("..") ||
      hash(readFileSync(path.join(bundle, file))) !== checksum
    )
      throw new Error(`Prepared release input changed: ${file}`);
  }
  if (production) {
    for (const name of ["adopt.json", "upgrade.json"]) {
      if (!release.files[name]) throw new Error(`Unsealed production input: ${name}`);
      const spec = read(path.join(bundle, name));
      if (
        spec.environment !== "prod" ||
        spec.aws.accountId !== oxideAccount ||
        spec.l1.chainId !== "1" ||
        spec.zkMoney?.target !== canonicalTarget ||
        spec.zkMoney.accountId !== walletAccount
      )
        throw new Error(`Production identity differs in ${name}`);
    }
    if (execute) {
      if (!release.files["readiness.json"]) throw new Error("Production execution requires sealed readiness evidence");
      const readiness = read(path.join(bundle, "readiness.json"));
      if (
        readiness.environment !== "prod" ||
        !Array.isArray(readiness.blockers) ||
        readiness.blockers.length ||
        !Number.isFinite(Date.parse(readiness.expiresAt)) ||
        Date.parse(readiness.expiresAt) <= Date.now()
      )
        throw new Error("Production readiness evidence is blocked or expired");
    }
  }
  const runDir = path.join(bundle, "runs", `${new Date().toISOString().replaceAll(":", "-")}-${mode}`);
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  let serial = 0;
  const redactions = [];
  const command = (binary, arguments_, options = {}) => {
    const result = spawnSync(binary, arguments_, {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 128 * 1024 * 1024,
      env: process.env,
      ...options,
    });
    let output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    for (const value of redactions)
      output = output.replaceAll(value, "[redacted]").replaceAll(encodeURIComponent(value), "[redacted]");
    const log = path.join(runDir, `${String(++serial).padStart(3, "0")}-${path.basename(binary)}.log`);
    writeFileSync(log, output, { mode: 0o600 });
    if (result.error || result.status !== 0) throw new Error(`${binary} failed; inspect ${log}`);
    return result.stdout;
  };
  const revision = (checkout) => command("git", ["-C", checkout, "rev-parse", "HEAD"]).trim();
  if (revision(root) !== release.oxideRevision || revision(release.walletCheckout) !== release.walletRevision)
    throw new Error("A checkout moved from its prepared revision. Prepare a new release bundle.");
  for (const checkout of [root, release.walletCheckout])
    if (command("git", ["-C", checkout, "status", "--porcelain", "--untracked-files=no"]).trim())
      throw new Error(`Tracked deployment inputs are dirty: ${checkout}`);
  const awsEnv = (profile) => {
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
  for (const [profile, expected] of [
    [oxideProfile, oxideAccount],
    [walletProfile, walletAccount],
  ]) {
    const account = command("aws", ["sts", "get-caller-identity", "--query", "Account", "--output", "text"], {
      env: awsEnv(profile),
    }).trim();
    if (account !== expected) throw new Error(`${profile} selects another account`);
  }
  const api = (name) =>
    import(pathToFileURL(path.join(root, "yarn-project/scripts/dest/deploy/desired", `${name}.js`)).href);
  const { implementationDigest } = await api("implementation");
  if (implementationDigest() !== release.implementationDigest)
    throw new Error("Built deployment implementation differs from the prepared bundle.");
  const { readPlan, savePlan, writePlan, assertApplicable } = await api("plan");
  const baseArgs = (file) => [
    "--env",
    environment,
    "--file",
    file,
    "--profile",
    oxideProfile,
    "--frontend-profile",
    walletProfile,
    "--frontend-checkout",
    release.walletCheckout,
  ];
  const plan = (file, phase, targets = []) => {
    const out = path.join(runDir, `${String(++serial).padStart(3, "0")}-${phase}.plan.json`);
    console.log(`Plan ${phase}${targets.length ? `: ${targets.join(", ")}` : ""}`);
    command(path.join(root, "deploy/deploy"), [
      "plan",
      ...baseArgs(file),
      "--operation",
      phase,
      ...targets.flatMap((target) => ["--target", target]),
      "--out",
      out,
    ]);
    return { out, value: readPlan(out) };
  };
  const sessionFile = path.join(bundle, `${mode}-session.json`);
  const releaseDigest = hash(readFileSync(releaseFile));
  const session = existsSync(sessionFile) ? read(sessionFile) : { releaseDigest };
  if (session.releaseDigest !== releaseDigest)
    throw new Error(
      "An existing rollout session uses another release bundle. Inspect it before preparing a residual release.",
    );
  const saveSession = () => writeFileSync(sessionFile, JSON.stringify(session, null, 2), { mode: 0o600 });
  const apply = (file, saved) => {
    if (!execute) throw new Error("Dry run cannot apply a plan");
    assertApplicable(saved.value);
    const phase = saved.value.phase;
    const action =
      phase === "converge" ? ["apply"] : ["publish", "frontend"].includes(phase) ? [phase] : ["action", phase];
    session.pending = { file, out: saved.out };
    saveSession();
    console.log(`Apply ${phase}: ${saved.out}`);
    command(path.join(root, "deploy/deploy"), [...action, ...baseArgs(file), "--plan", saved.out]);
    delete session.pending;
    saveSession();
  };
  const confirmCanaries = async () => {
    if (!process.stdin.isTTY)
      throw new Error("Protocol execution needs an interactive terminal for the adoption canary gate.");
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = await terminal.question(
        "After adoption, did returning-user unlock, clean-browser recovery, and an existing balance/exit check pass? Type passed to deploy the protocol: ",
      );
      if (answer !== "passed")
        throw new Error(`Protocol deployment stopped before any changes. Complete the adoption canaries in ${guide}.`);
    } finally {
      terminal.close();
    }
  };
  console.log(`${execute ? "EXECUTE" : "DRY RUN"} ${mode}. Evidence: ${runDir}`);
  const recordAdoption = (saved) => {
    const request = saved.value.nodes.find((node) => node.resource.id === canonicalResource).baseline.delta.request;
    writeFileSync(
      path.join(bundle, "adopt-receipt.json"),
      JSON.stringify({ request, completedAt: new Date().toISOString(), plan: saved.out }, null, 2),
      { mode: 0o600 },
    );
  };
  if (execute && session.pending) {
    const pending = { out: session.pending.out, value: readPlan(session.pending.out) };
    if (mode === "adopt") assertAdoptionPlan(pending.value, canonicalTarget);
    console.log(`Resume saved plan ${pending.out}`);
    apply(session.pending.file, pending);
    if (mode === "adopt" && pending.value.targets.includes(canonicalResource)) {
      recordAdoption(pending);
      console.log(`Adoption resumed and completed. Run the browser canaries in ${guide}.`);
      return;
    }
  }
  if (mode === "adopt") {
    const file = path.join(bundle, "adopt.json");
    const receiptFile = path.join(bundle, "adopt-receipt.json");
    if (execute && existsSync(receiptFile)) {
      const receipt = read(receiptFile);
      const output = command(process.execPath, [".github/scripts/canonical-wallet.mjs", "inspect"], {
        cwd: release.walletCheckout,
        env: {
          ...awsEnv(walletProfile),
          AWS_REGION: "eu-west-2",
          AWS_DEFAULT_REGION: "eu-west-2",
          DESIRED_REQUEST: JSON.stringify(receipt.request),
        },
      });
      const result = JSON.parse(
        output
          .split("\n")
          .find((line) => line.startsWith("CANONICAL_RESULT="))
          .slice("CANONICAL_RESULT=".length),
      );
      if (!result.complete)
        throw new Error("The recorded adoption has drifted. Inspect it before preparing a residual release.");
      console.log("The adopted release is already complete; no publication needed.");
      return;
    }
    const artifacts = plan(file, "frontend", ["frontend/artifacts"]);
    assertAdoptionPlan(artifacts.value, canonicalTarget);
    assertApplicable(artifacts.value);
    if (!execute) {
      const { schema: _schema, digest: _digest, createdAt: _createdAt, selected: _selected, ...body } = artifacts.value;
      const preview = savePlan({ ...body, targets: [canonicalResource] });
      assertAdoptionPlan(preview, canonicalTarget);
      writePlan(path.join(runDir, "frontend-preview.plan.json"), preview);
      console.log(
        "Artifact plan is applicable. Frontend preview waits for public artifact delivery; zero contract writes.",
      );
      return;
    }
    apply(file, artifacts);
    const frontend = plan(file, "frontend", [canonicalResource]);
    assertAdoptionPlan(frontend.value, canonicalTarget);
    apply(file, frontend);
    recordAdoption(frontend);
    console.log(
      `Adoption completed. Run the browser canaries in ${guide}, then deploy/${environment}-upgrade --execute.`,
    );
    return;
  }
  if (execute && !session.started) {
    const receiptFile = path.join(bundle, "adopt-receipt.json");
    if (!existsSync(receiptFile)) throw new Error(`Run deploy/${environment}-adopt --execute first.`);
    const receipt = read(receiptFile);
    const output = command(process.execPath, [".github/scripts/canonical-wallet.mjs", "inspect"], {
      cwd: release.walletCheckout,
      env: {
        ...awsEnv(walletProfile),
        AWS_REGION: "eu-west-2",
        AWS_DEFAULT_REGION: "eu-west-2",
        DESIRED_REQUEST: JSON.stringify(receipt.request),
      },
    });
    const result = JSON.parse(
      output
        .split("\n")
        .find((line) => line.startsWith("CANONICAL_RESULT="))
        .slice("CANONICAL_RESULT=".length),
    );
    if (!result.complete)
      throw new Error("The adopted canonical release is no longer complete. Inspect it before upgrading.");
    await confirmCanaries();
    session.started = new Date().toISOString();
    saveSession();
  }
  const { readDesiredEnvironment } = await api("spec");
  const { createDesiredContext } = await api("context");
  const { resolveChainResources } = await api("resolve");
  const file = path.join(bundle, "upgrade.json");
  const desired = readDesiredEnvironment(file);
  const context = await createDesiredContext(desired.spec, oxideProfile);
  try {
    const graph = await resolveChainResources(context);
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
    console.log(`Rehearse retained ${environment} registrations on a local fork.`);
    const fork = command(
      "aztec-forge",
      [
        "test",
        "--root",
        "l1-contracts",
        "--match-contract",
        production ? "ProductionRegistrationForkTest" : "StagingRegistrationForkTest",
        "-vv",
      ],
      {
        env: {
          ...process.env,
          [production ? "PRODUCTION_FORK_RPC_URL" : "STAGING_FORK_RPC_URL"]: context.rpc.value(),
          [production ? "PRODUCTION_FORK_BLOCK" : "STAGING_FORK_BLOCK"]: String(await context.client.getBlockNumber()),
        },
      },
    );
    if (!fork.includes("3 passed; 0 failed; 0 skipped")) throw new Error("All three fork canaries must run and pass.");
  } finally {
    context.aws.ssm.destroy();
    context.aws.secrets.destroy();
  }
  const resolved = path.join(bundle, "upgrade-resolved.json");
  if (!session.bootstrapComplete || !execute) {
    const terraformRoot = path.join(bundle, "bootstrap-source/infra/bootstrap");
    mkdirSync(terraformRoot, { recursive: true, mode: 0o700 });
    for (const directory of ["bootstrap", "modules"])
      cpSync(path.join(root, "infra", directory), path.join(bundle, "bootstrap-source/infra", directory), {
        recursive: true,
        filter: (source) => !source.split(path.sep).includes(".terraform") && !/\.tfstate|\.tfplan/.test(source),
      });
    cpSync(path.join(terraformRoot, "backend.s3.tf.disabled"), path.join(terraformRoot, "backend.s3.tf"));
    const tf = (args, env = awsEnv(oxideProfile)) =>
      command("terraform", [`-chdir=${terraformRoot}`, ...args], { env });
    tf([
      "init",
      "-reconfigure",
      "-input=false",
      `-backend-config=bucket=oxide-infra-tfstate-${oxideAccount}`,
      `-backend-config=key=oxide-infra/${environment}/terraform.tfstate`,
      "-backend-config=region=us-east-1",
    ]);
    const tfplan = path.join(runDir, "bootstrap.tfplan");
    tf([
      "plan",
      "-input=false",
      ...(execute ? [] : ["-lock=false"]),
      `-var-file=deployment-envs/${environment}.tfvars`,
      '-var=runtime_generations=["next"]',
      ...bootstrapTargets.map((target) => `-target=${target}`),
      `-out=${tfplan}`,
    ]);
    const tfjson = JSON.parse(tf(["show", "-json", tfplan]));
    assertBootstrapPlan(tfjson);
    writeFileSync(path.join(runDir, "bootstrap-plan.json"), JSON.stringify(tfjson), { mode: 0o600 });
    if (!execute) {
      console.log(
        "Chain and fork checks passed. Bootstrap plan has no removals. Full service plans require the new gateway handles after bootstrap apply; no apply was run.",
      );
      return;
    }
    if (session.pendingBootstrap) {
      throw new Error(
        `An interrupted bootstrap apply needs inspection: ${session.pendingBootstrap}. Do not replace its saved plan automatically.`,
      );
    }
    session.pendingBootstrap = tfplan;
    saveSession();
    tf(["apply", "-input=false", tfplan]);
    delete session.pendingBootstrap;
    const spec = read(file);
    for (const [key, parameter] of [
      ["resolverGatewayUrl", "resolver-gateway/public-url"],
      ["accountServiceUrl", "account-service-url"],
    ]) {
      const value = command(
        "aws",
        [
          "ssm",
          "get-parameter",
          "--region",
          "us-east-1",
          "--name",
          `/oxide/${environment}/generations/next/${parameter}`,
          "--query",
          "Parameter.Value",
          "--output",
          "text",
        ],
        { env: awsEnv(oxideProfile) },
      ).trim();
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
  for (let round = 0; round < 30; round++) {
    const observed = plan(resolved, "converge");
    const frontend = observed.value.nodes.find((node) => node.resource.id === canonicalResource);
    if (frontend?.baseline.complete) {
      writeFileSync(
        path.join(bundle, "upgrade-receipt.json"),
        JSON.stringify({ completedAt: new Date().toISOString(), plan: observed.out }),
        { mode: 0o600 },
      );
      console.log(
        `Protocol and canonical wallet promotion completed. Keep old services running; perform the final canaries in ${guide}.`,
      );
      return;
    }
    let progressed = false;
    for (const phase of phases) {
      const targets = readyTargets(observed.value.nodes, phase);
      if (!targets.length) continue;
      const next = plan(resolved, phase, targets);
      apply(resolved, next);
      progressed = true;
      break;
    }
    if (!progressed) throw new Error(`No phase can advance. Inspect ${observed.out}; do not bypass dependency checks.`);
  }
  throw new Error("Deployment did not converge within 30 phases. Inspect the saved plans.");
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
