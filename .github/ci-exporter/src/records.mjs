// Shapes GitHub Actions run and job data into the exporter's records. Pure: no network, no clock.

const LONG_LIVED = new Set(["main", "next"])

export function runnerClass(labels) {
  const all = (labels ?? []).join(" ")
  if (all.includes("gantry")) return "gantry"
  if (/\b(ubuntu|macos|windows)-/.test(all)) return "github-hosted"
  return "other"
}

export function branchClass(run, pr) {
  if (run.event === "push" && run.head_branch && LONG_LIVED.has(run.head_branch))
    return run.head_branch
  if (pr != null) return "pr"
  return "other"
}

const seconds = (from, to) =>
  from && to ? Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 1000)) : null

/**
 * The PR a run tested. GitHub leaves `pull_requests` empty for every `workflow_dispatch` and for a run
 * whose commit is no longer its PR's head, so fall back to the newest PR from the run's branch.
 */
export function resolvePr(run, branchPulls) {
  if (run.pull_requests?.length) return run.pull_requests[0].number
  if (run.event === "push") return null
  return branchPulls?.[0]?.number ?? null
}

/** Whether `resolvePr` needs the branch's PR list. */
export const needsPrLookup = (run) =>
  run.event !== "push" &&
  !run.pull_requests?.length &&
  Boolean(run.head_branch) &&
  (run.event === "pull_request" || !LONG_LIVED.has(run.head_branch))

/**
 * Whether GitHub reported that the job's runner stopped mid-job, as a Spot reclaim or a Gantry
 * termination does.
 */
export const runnerLost = (annotations) =>
  (annotations ?? []).some(
    (a) => a.annotation_level === "failure" && /lost communication with the server/.test(a.message),
  )

/** Whether a job's annotations can show a runner loss. */
export const mayHaveLostRunner = (j) =>
  j.runner_id != null && (j.conclusion === "failure" || j.conclusion === "cancelled")

/**
 * One record per job of the attempt that got a runner. Skipped jobs and jobs cancelled while queued
 * have none. A job that "re-run failed jobs" carried over from an earlier attempt keeps that
 * attempt's timestamps, so it is marked `reused` and counts no time.
 */
export function jobRecords(run, jobs, { repo, pr, prDraft = null, annotations = new Map() }) {
  const attemptStart = Date.parse(run.run_started_at)
  return jobs
    .filter((j) => j.runner_id != null && j.started_at)
    .map((j) => {
      const reused = Date.parse(j.started_at) < attemptStart
      return {
        event: "ci.job",
        repo,
        workflow: run.name,
        run_id: run.id,
        run_attempt: run.run_attempt,
        job_id: j.id,
        job_name: j.name,
        runner_class: runnerClass(j.labels),
        runner_labels: j.labels,
        conclusion: j.conclusion,
        runner_lost: !reused && runnerLost(annotations.get(j.id)),
        reused,
        created_at: j.created_at,
        started_at: j.started_at,
        completed_at: j.completed_at,
        queue_s: reused ? null : seconds(j.created_at, j.started_at),
        duration_s: reused ? 0 : seconds(j.started_at, j.completed_at) ?? 0,
        trigger: run.event,
        branch_class: branchClass(run, pr),
        pr_number: pr,
        pr_draft: prDraft,
      }
    })
}

/** One record for the run attempt, summing its non-reused jobs. */
export function runRecord(run, jobs, { repo, pr, prDraft = null, previousConclusion }) {
  const runner = jobs.reduce((s, j) => s + j.duration_s, 0)
  return {
    event: "ci.run",
    repo,
    workflow: run.name,
    run_id: run.id,
    run_attempt: run.run_attempt,
    trigger: run.event,
    head_branch: run.head_branch,
    branch_class: branchClass(run, pr),
    pr_number: pr,
    pr_draft: prDraft,
    head_sha: run.head_sha,
    actor: run.actor?.login ?? null,
    conclusion: run.conclusion,
    previous_conclusion: previousConclusion,
    run_started_at: run.run_started_at,
    completed_at: run.updated_at,
    wall_s: seconds(run.run_started_at, run.updated_at),
    runner_s: runner,
  }
}
