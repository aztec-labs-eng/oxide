import { test } from "node:test";
import assert from "node:assert/strict";
import { assertBootstrapPlan, incompleteNodes, readyTargets } from "./staging-rollout.mjs";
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
  for (const phase of ["approve-pcr0", "publish", "cutover", "fund"])
    assert.deepEqual(readyTargets(nodes, phase), []);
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
    incompleteNodes([node("health", "cutover", [], true, "converge", "unhealthy"), node("funding", "fund", ["health"])]),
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
    assertBootstrapPlan(plan('module.deploy_role.module.oidc.aws_iam_role_policy.inline["deploy:artifacts"]', ["update"])),
  );
  assert.throws(
    () => assertBootstrapPlan(plan('module.deploy_role.module.oidc.aws_iam_role_policy.inline["deploy:other"]', ["update"])),
    /Unreviewed/,
  );
  assert.doesNotThrow(() => assertBootstrapPlan(plan('aws_eip.generation_services["next"]', ["create"])));
});
