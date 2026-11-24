// Record shaping over a real "re-run failed jobs" attempt (run 41678370486, attempt 2, PR #1464).
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

import {
  branchClass,
  jobRecords,
  needsPrLookup,
  resolvePr,
  runnerClass,
  runnerLost,
  runRecord,
} from "../src/records.mjs"

const fixture = (name) =>
  JSON.parse(readFileSync(new URL(`fixtures/${name}`, import.meta.url), "utf8"))
const run = fixture("run-attempt-2.json")
const { jobs } = fixture("jobs-attempt-2.json")
const branchPulls = fixture("branch-pulls.json")
const opts = { repo: "aztec-labs-eng/oxide", pr: 1464 }
const RERUN = "e2e: e2e_epoch_proofs_relayer"

test("a PR run with no pull_requests resolves its PR from the branch", () => {
  assert.equal(needsPrLookup(run), true)
  assert.equal(resolvePr(run, branchPulls), 1464)
  assert.equal(resolvePr(run, []), null)
  assert.equal(resolvePr({ ...run, pull_requests: [{ number: 7 }] }, null), 7)
  assert.equal(resolvePr({ ...run, event: "push" }, branchPulls), null)
  assert.equal(needsPrLookup({ event: "push", head_branch: "next", pull_requests: [] }), false)
  assert.equal(
    needsPrLookup({ event: "workflow_dispatch", head_branch: "main", pull_requests: [] }),
    false,
  )
  assert.equal(
    needsPrLookup({ event: "workflow_dispatch", head_branch: "a/b", pull_requests: [] }),
    true,
  )
  assert.equal(needsPrLookup({ event: "pull_request", head_branch: "next", pull_requests: [] }), true)
})

test("only pushes to main and next count as trunk", () => {
  assert.equal(branchClass({ event: "push", head_branch: "main" }, null), "main")
  assert.equal(branchClass({ event: "push", head_branch: "next" }, null), "next")
  assert.equal(branchClass({ event: "pull_request", head_branch: "next" }, 3), "pr")
  assert.equal(branchClass({ event: "workflow_dispatch", head_branch: "main" }, null), "other")
})

test("oxide's runner labels map to their classes", () => {
  assert.equal(runnerClass(["ubuntu-latest"]), "github-hosted")
  assert.equal(runnerClass(["ubuntu-24.04"]), "github-hosted")
  assert.equal(runnerClass(["self-hosted", "linux", "x64", "gantry-oxide-builder"]), "gantry")
})

test("jobs carried over from the previous attempt count no time", () => {
  const queuedThenCancelled = {
    ...jobs[0],
    id: 1,
    name: "e2e: account",
    conclusion: "cancelled",
    runner_id: null,
    started_at: run.updated_at,
  }
  const recs = jobRecords(run, [...jobs, queuedThenCancelled], opts)
  assert.equal(recs.length, jobs.length)
  const reused = recs.find((r) => r.job_name === "e2e build (bootstrap)")
  assert.equal(reused.reused, true)
  assert.equal(reused.duration_s, 0)
  assert.equal(reused.queue_s, null)
  const rerun = recs.find((r) => r.job_name === RERUN)
  assert.equal(rerun.reused, false)
  assert.equal(rerun.runner_class, "github-hosted")
  assert.equal(rerun.queue_s, 2)
  assert.equal(rerun.duration_s, 750)
  assert.equal(rerun.pr_number, 1464)
  assert.equal(rerun.branch_class, "pr")
})

test("the run record sums only this attempt's work", () => {
  const recs = jobRecords(run, jobs, opts)
  const r = runRecord(run, recs, { repo: opts.repo, pr: 1464, previousConclusion: "failure" })
  assert.equal(r.workflow, "CI - E2E")
  assert.equal(r.previous_conclusion, "failure")
  assert.equal(r.runner_s, 750)
  assert.equal(r.wall_s, 758)
})

test("a lost runner is told apart from a test failure", () => {
  const lost = fixture("annotations-lost-runner.json")
  assert.equal(runnerLost(lost), true)
  assert.equal(
    runnerLost([{ annotation_level: "failure", message: "Process completed with exit code 1." }]),
    false,
  )
  assert.equal(runnerLost([{ ...lost[0], annotation_level: "warning" }]), false)

  const rerun = jobs.find((j) => j.name === RERUN)
  const failed = { ...rerun, conclusion: "failure" }
  const annotations = new Map([[rerun.id, lost]])
  assert.equal(jobRecords(run, [failed], { ...opts, annotations })[0].runner_lost, true)
  assert.equal(jobRecords(run, [failed], opts)[0].runner_lost, false)
})
