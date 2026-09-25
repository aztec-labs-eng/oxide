import { test } from "node:test";
import assert from "node:assert/strict";
import { anchorSnapshots, assertBootstrapPlan, generationTargets, phases, readyTargets, remaining } from "./rollout.mjs";

const node = (id, phase, dependencies = [], complete = false, operation = "converge", blocked) => ({
  resource: { id, phase, dependencies, operation },
  baseline: { complete, blocked },
});

test("cross-phase dependencies stop a phase until its checks pass", () => {
  const nodes = [
    node("identity", "converge", [], true, "read"),
    node("contracts", "converge", ["identity"]),
    node("approval", "approve-pcr0", ["contracts"]),
    node("manifest", "publish", ["approval"]),
    node("health", "cutover", ["manifest"]),
    node("pointer", "cutover", ["health"]),
    node("mint", "fund", ["pointer"]),
  ];
  assert.deepEqual(readyTargets(nodes, "converge"), ["contracts"]);
  for (const phase of phases.slice(1)) assert.deepEqual(readyTargets(nodes, phase), []);
  nodes[1].baseline.complete = true;
  assert.deepEqual(readyTargets(nodes, "approve-pcr0"), ["approval"]);
  nodes[2].baseline.complete = true;
  nodes[3].baseline.complete = true;
  assert.deepEqual(readyTargets(nodes, "cutover"), ["health", "pointer"]);
  nodes[4].baseline.blocked = "unhealthy";
  assert.deepEqual(readyTargets(nodes, "cutover"), []);
  assert.deepEqual(remaining(nodes), ["health", "pointer", "mint"]);
  nodes[0].baseline.complete = false;
  assert.deepEqual(remaining(nodes), ["identity", "health", "pointer", "mint"]);
});

test("a run is complete only when every check and write is complete", () => {
  assert.deepEqual(remaining([node("check", "converge", [], false, "read"), node("contracts", "converge", [], true)]), [
    "check",
  ]);
  assert.deepEqual(
    remaining([node("check", "converge", [], true, "read"), node("contracts", "converge", [], true)]),
    [],
  );
});

test("bootstrap refuses removals and creations outside the generation", () => {
  const plan = (address, actions) => ({ resource_changes: [{ address, change: { actions } }] });
  assert.throws(
    () =>
      assertBootstrapPlan(
        plan('module.generation_gateway["fresh"].aws_lambda_function.x', ["delete", "create"]),
        "fresh",
      ),
    /removes/,
  );
  assert.throws(() => assertBootstrapPlan(plan("module.other", ["create"]), "fresh"), /outside generation/);
  assert.throws(() => assertBootstrapPlan(plan('aws_eip.generation_services["next"]', ["create"]), "fresh"), /outside/);
  assert.doesNotThrow(() => assertBootstrapPlan(plan('aws_eip.generation_services["fresh"]', ["create"]), "fresh"));
  assert.deepEqual(assertBootstrapPlan(plan("module.otel_collector.service", ["update"]), "fresh"), [
    "module.otel_collector.service",
  ]);
  assert.equal(generationTargets("fresh").length, 5);
});

test("the resolved copy reads label snapshots from the desired file directory", () => {
  const spec = { labels: { v1: { mode: "external", snapshot: "snapshots/v1.json" }, v2: { mode: "managed" } } };
  anchorSnapshots(spec, "/repo/deployments/staging.json");
  assert.equal(spec.labels.v1.snapshot, "/repo/deployments/snapshots/v1.json");
  assert.equal(spec.labels.v2.snapshot, undefined);
});
