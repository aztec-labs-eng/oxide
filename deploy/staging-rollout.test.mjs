import { test } from "node:test";
import assert from "node:assert/strict";
import { assertAdoptionPlan, assertBootstrapPlan, readyTargets } from "./staging-rollout.mjs";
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
    node("compatibility", "frontend", ["pointer"], false, "read"),
    node("wallet", "frontend", ["compatibility"]),
  ];
  assert.deepEqual(readyTargets(nodes, "converge"), ["contracts"]);
  for (const phase of ["approve-pcr0", "publish", "cutover", "frontend"])
    assert.deepEqual(readyTargets(nodes, phase), []);
  nodes[1].baseline.complete = true;
  assert.deepEqual(readyTargets(nodes, "approve-pcr0"), ["approval"]);
  nodes[2].baseline.complete = true;
  nodes[3].baseline.complete = true;
  assert.deepEqual(readyTargets(nodes, "cutover"), ["health", "pointer"]);
  nodes[4].baseline.blocked = "unhealthy";
  assert.deepEqual(readyTargets(nodes, "cutover"), []);
  nodes[5].baseline.complete = true;
  assert.deepEqual(readyTargets(nodes, "frontend"), []);
});
test("adoption cannot select contract, service, funding, or database writes", () => {
  for (const id of [
    "environment/contracts/registry",
    "labels/v10/funding",
    "environment/services/account",
    "database/schema",
  ])
    assert.throws(() => assertAdoptionPlan({ selected: [id], nodes: [node(id)] }), /Adoption would write/);
  assert.doesNotThrow(() =>
    assertAdoptionPlan({ selected: ["frontend/artifacts/a"], nodes: [node("frontend/artifacts/a")] }),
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

test("production adoption cannot publish staging or select protocol writes", () => {
  const plan = (id) => ({ selected: [id], nodes: [node(id)] });
  assert.doesNotThrow(() => assertAdoptionPlan(plan("frontend/canonical-production"), "canonical-production"));
  assert.throws(
    () => assertAdoptionPlan(plan("frontend/canonical-staging"), "canonical-production"),
    /Adoption would write/,
  );
  assert.throws(() => assertAdoptionPlan(plan("frontend/canonical-production")), /Adoption would write/);
  assert.throws(() => assertAdoptionPlan(plan("labels/v4/funding"), "canonical-production"), /Adoption would write/);
});
