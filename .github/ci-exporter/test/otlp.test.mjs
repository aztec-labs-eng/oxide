import assert from "node:assert/strict"
import { test } from "node:test"

import { checkResponse, encodeLogs } from "../src/otlp.mjs"

const record = {
  event: "ci.run",
  workflow: "CI",
  conclusion: "success",
  branch_class: "pr",
  run_id: 1,
  completed_at: "2026-10-25T00:19:09Z",
}

test("records encode to deterministic OTLP log records at the run's completion", () => {
  const job = { event: "ci.job", completed_at: "2026-10-24T23:10:00Z" }
  const cache = { event: "ci.cache_usage", observed_at: "2026-10-25T00:21:00.000Z" }
  const [rec, jobRec, cacheRec] = encodeLogs([record, job, cache], {
    repo: "o/r",
    project: "p",
    time: record.completed_at,
  }).resourceLogs[0].scopeLogs[0].logRecords
  assert.equal(rec.timeUnixNano, `${Date.parse(record.completed_at)}000000`)
  assert.equal(jobRec.timeUnixNano, rec.timeUnixNano)
  assert.equal(cacheRec.timeUnixNano, `${Date.parse(cache.observed_at)}000000`)
  assert.equal(rec.observedTimeUnixNano, undefined)
  assert.deepEqual(JSON.parse(rec.body.stringValue), record)
})

test("the response check accepts only full success", () => {
  checkResponse(200, "")
  checkResponse(200, JSON.stringify({ partialSuccess: {} }))
  assert.throws(
    () =>
      checkResponse(
        200,
        JSON.stringify({ partialSuccess: { rejectedLogRecords: "2", errorMessage: "bad" } }),
      ),
    /rejected 2/,
  )
  assert.throws(() => checkResponse(401, "unauthorized"), /401/)
  assert.throws(() => checkResponse(200, "<html>"), /not JSON/)
})
