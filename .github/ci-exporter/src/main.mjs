#!/usr/bin/env node
// Exports one completed GitHub Actions run attempt to the OTLP collector. See .github/ci-exporter/README.md.
import { parseArgs } from "node:util"

import { request } from "./http.mjs"
import { checkResponse, encodeLogs } from "./otlp.mjs"
import { jobRecords, mayHaveLostRunner, needsPrLookup, resolvePr, runRecord } from "./records.mjs"

const DEFAULT_ENDPOINT = "https://otel.aztec-labs.com"
const DEFAULT_PROJECT = "oxide"

function github(repo, token) {
  const get = async (path) => {
    const res = await request(`https://api.github.com/repos/${repo}/${path}`, {
      headers: {
        "Accept": "application/vnd.github+json",
        "Authorization": `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
    })
    if (!res.ok) throw new Error(`GET ${path}: ${res.status} ${(await res.text()).slice(0, 300)}`)
    return res.json()
  }
  return {
    get,
    async jobs(runId, attempt) {
      const all = []
      for (let page = 1; ; page++) {
        const d = await get(
          `actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100&page=${page}`,
        )
        all.push(...d.jobs)
        if (d.jobs.length < 100 || all.length >= d.total_count) return all
      }
    },
  }
}

export async function collect({ repo, token, runId, attempt, now }) {
  const gh = github(repo, token)
  const run = await gh.get(`actions/runs/${runId}/attempts/${attempt}`)
  if (run.status !== "completed")
    throw new Error(`run ${runId} attempt ${attempt} is ${run.status}`)
  const [owner] = repo.split("/")
  const [jobs, previous, branchPulls, cache] = await Promise.all([
    gh.jobs(runId, attempt),
    attempt > 1 ? gh.get(`actions/runs/${runId}/attempts/${attempt - 1}`) : null,
    needsPrLookup(run)
      ? gh.get(
          `pulls?state=all&sort=created&direction=desc&per_page=1&head=${encodeURIComponent(`${owner}:${run.head_branch}`)}`,
        )
      : null,
    gh.get("actions/cache/usage"),
  ])
  const annotations = new Map(
    await Promise.all(
      jobs
        .filter(mayHaveLostRunner)
        .map(async (j) => [j.id, await gh.get(`check-runs/${j.id}/annotations?per_page=100`)]),
    ),
  )
  const pr = resolvePr(run, branchPulls)
  // The PR's draft state when the export runs, which can differ from when the run started.
  const prDraft = pr == null ? null : (await gh.get(`pulls/${pr}`)).draft
  const jobRecs = jobRecords(run, jobs, { repo, pr, prDraft, annotations })
  const runRec = runRecord(run, jobRecs, {
    repo,
    pr,
    prDraft,
    previousConclusion: previous?.conclusion ?? null,
  })
  const cacheRec = {
    event: "ci.cache_usage",
    repo,
    observed_at: now.toISOString(),
    actions_cache_bytes: cache.active_caches_size_in_bytes,
    actions_cache_count: cache.active_caches_count,
  }
  return [runRec, ...jobRecs, cacheRec]
}

async function main() {
  const { values } = parseArgs({
    options: {
      "run-id": { type: "string" },
      "attempt": { type: "string", default: "1" },
      "dry-run": { type: "boolean", default: false },
    },
  })
  const env = process.env
  const repo = env.GITHUB_REPOSITORY
  const runId = Number(values["run-id"])
  const attempt = Number(values.attempt)
  if (!repo || !env.GITHUB_TOKEN) throw new Error("GITHUB_REPOSITORY and GITHUB_TOKEN must be set")
  if (!Number.isSafeInteger(runId) || !Number.isSafeInteger(attempt) || attempt < 1) {
    throw new Error("usage: main.mjs --run-id <id> [--attempt <n>] [--dry-run]")
  }
  const dryRun = values["dry-run"]
  if (!dryRun && !env.CI_OTEL_TOKEN) {
    console.log("::warning::CI_OTEL_TOKEN is not set; nothing was sent. See .github/ci-exporter/README.md.")
    return
  }
  const records = await collect({
    repo,
    token: env.GITHUB_TOKEN,
    runId,
    attempt,
    now: new Date(),
  })
  const payload = encodeLogs(records, {
    repo,
    project: env.CI_OTEL_PROJECT || DEFAULT_PROJECT,
    time: records[0].completed_at,
  })
  console.log(`run ${runId} attempt ${attempt}: ${records.length} records`)

  if (dryRun) {
    console.log(JSON.stringify(payload, null, 2))
    return
  }
  const endpoint = (env.CI_OTEL_ENDPOINT || DEFAULT_ENDPOINT).replace(/\/$/, "")
  const res = await request(`${endpoint}/v1/logs`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${env.CI_OTEL_TOKEN}` },
    body: JSON.stringify(payload),
  })
  checkResponse(res.status, await res.text())
  console.log(`sent ${records.length} records to ${endpoint}`)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e.message)
    process.exit(1)
  })
}
