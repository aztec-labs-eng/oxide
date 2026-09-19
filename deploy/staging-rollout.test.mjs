import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import childProcess from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  assertBootstrapPlan,
  blockedPreviewNodes,
  incompleteNodes,
  readyTargets,
  sealedInput,
} from "./staging-rollout.mjs";
const node = (id, phase, dependencies = [], complete = false, operation = "converge", blocked) => ({
  resource: { id, phase, dependencies, operation },
  baseline: { complete, blocked },
});
test("cross-phase dependencies stop promotion until their checks pass", () => {
  const nodes = [
    node("identity", "converge", [], true, "read"),
    node("contracts", "converge", ["identity"]),
    node("approval", "approve-pcr0", ["contracts"]),
    node("manifest", "publish", ["approval"]),
    node("health", "cutover", ["manifest"]),
    node("pointer", "cutover", ["health"]),
    node("liveness", "fund", ["pointer"], false, "read"),
    node("funding", "fund", ["liveness"]),
  ];
  assert.deepEqual(readyTargets(nodes, "converge"), ["contracts"]);
  for (const phase of ["approve-pcr0", "publish", "cutover", "fund"]) assert.deepEqual(readyTargets(nodes, phase), []);
  nodes[1].baseline.complete = true;
  assert.deepEqual(readyTargets(nodes, "approve-pcr0"), ["approval"]);
  nodes[2].baseline.complete = true;
  nodes[3].baseline.complete = true;
  assert.deepEqual(readyTargets(nodes, "cutover"), ["health", "pointer"]);
  nodes[4].baseline.blocked = "unhealthy";
  assert.deepEqual(readyTargets(nodes, "cutover"), []);
  nodes[5].baseline.complete = true;
  assert.deepEqual(readyTargets(nodes, "fund"), []);
});
test("the rollout is complete only when every node is complete and unblocked", () => {
  const complete = (id, phase, dependencies, operation) => node(id, phase, dependencies, true, operation);
  assert.deepEqual(
    incompleteNodes([complete("identity", "converge", [], "read"), complete("contracts", "converge", ["identity"])]),
    [],
  );
  assert.deepEqual(
    incompleteNodes([node("identity", "converge", [], false, "read"), complete("contracts", "converge", ["identity"])]),
    ["identity"],
  );
  assert.deepEqual(
    incompleteNodes([
      node("health", "cutover", [], true, "converge", "unhealthy"),
      node("funding", "fund", ["health"]),
    ]),
    ["health: unhealthy", "funding"],
  );
});
test("bootstrap rejects replacements and unrelated creates or updates", () => {
  const plan = (address, actions) => ({ resource_changes: [{ address, change: { actions } }] });
  assert.throws(
    () => assertBootstrapPlan(plan('module.generation_gateway["next"].aws_lambda_function.x', ["delete", "create"])),
    /removes/,
  );
  assert.throws(() => assertBootstrapPlan(plan("module.otel_collector.service", ["update"])), /Unreviewed/);
  assert.throws(() => assertBootstrapPlan(plan("module.other", ["create"])), /Unreviewed/);
  assert.doesNotThrow(() =>
    assertBootstrapPlan(
      plan('module.deploy_role.module.oidc.aws_iam_role_policy.inline["deploy:artifacts"]', ["update"]),
    ),
  );
  assert.throws(
    () =>
      assertBootstrapPlan(
        plan('module.deploy_role.module.oidc.aws_iam_role_policy.inline["deploy:other"]', ["update"]),
      ),
    /Unreviewed/,
  );
  assert.doesNotThrow(() => assertBootstrapPlan(plan('aws_eip.generation_services["next"]', ["create"])));
});
test("a release input is consumed only as the sealed bytes", () => {
  const bundle = mkdtempSync(path.join(tmpdir(), "rollout-seal-"));
  const bytes = JSON.stringify({ environment: "staging" });
  writeFileSync(path.join(bundle, "upgrade.json"), bytes);
  const checksum = createHash("sha256").update(bytes).digest("hex");
  assert.throws(() => sealedInput(bundle, { files: {} }, "upgrade.json"), /Unsealed release input: upgrade.json/);
  assert.deepEqual(sealedInput(bundle, { files: { "upgrade.json": checksum } }, "upgrade.json"), {
    environment: "staging",
  });
  writeFileSync(path.join(bundle, "upgrade.json"), JSON.stringify({ environment: "prod" }));
  assert.throws(
    () => sealedInput(bundle, { files: { "upgrade.json": checksum } }, "upgrade.json"),
    /Prepared release input changed: upgrade.json/,
  );
});
test("the chain preview rejects what the apply gate rejects: blocked nodes and incomplete reads", () => {
  const nodes = [
    node("identity", "converge", [], true, "read"),
    node("absent", "converge", [], false, "read"),
    node("drifted", "converge", [], false, "converge", "differs"),
    node("contracts", "converge", ["identity"]),
  ];
  assert.deepEqual(
    blockedPreviewNodes(nodes).map((n) => n.resource.id),
    ["absent", "drifted"],
  );
});
test("an unsealed or changed upgrade input stops the rollout before any command runs", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "rollout-root-"));
  mkdirSync(path.join(root, "deploy"));
  const script = path.join(root, "deploy", "staging-rollout.mjs");
  copyFileSync(fileURLToPath(new URL("./staging-rollout.mjs", import.meta.url)), script);
  const bundle = path.join(root, ".deploy-plans", "staging");
  mkdirSync(bundle, { recursive: true });
  const upgrade = JSON.stringify({ environment: "staging" });
  writeFileSync(path.join(bundle, "upgrade.json"), upgrade);
  const spawned = [];
  const original = childProcess.spawnSync;
  childProcess.spawnSync = (binary) => {
    spawned.push(binary);
    throw new Error(`unexpected command ${binary}`);
  };
  syncBuiltinESMExports();
  try {
    const { main } = await import(pathToFileURL(script).href);
    writeFileSync(path.join(bundle, "release.json"), JSON.stringify({ files: {} }));
    await assert.rejects(main(["upgrade", "--dry-run"], "staging"), /Unsealed release input: upgrade.json/);
    const sealed = createHash("sha256").update(upgrade).digest("hex");
    writeFileSync(path.join(bundle, "release.json"), JSON.stringify({ files: { "upgrade.json": sealed } }));
    writeFileSync(path.join(bundle, "upgrade.json"), JSON.stringify({ environment: "prod" }));
    await assert.rejects(main(["upgrade", "--dry-run"], "staging"), /Prepared release input changed: upgrade.json/);
    assert.deepEqual(spawned, []);
  } finally {
    childProcess.spawnSync = original;
    syncBuiltinESMExports();
  }
});
