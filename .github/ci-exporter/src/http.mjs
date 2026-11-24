// fetch with a timeout and bounded retries for rate limits and server errors.

const RETRY = new Set([429, 500, 502, 503, 504])
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** A 403 from GitHub is retryable only when it is a rate limit. */
const rateLimited = (res) =>
  res.status === 403 &&
  (res.headers.get("x-ratelimit-remaining") === "0" || res.headers.has("retry-after"))

export async function request(
  url,
  init,
  { attempts = 4, timeoutMs = 30_000, fetchImpl = fetch } = {},
) {
  for (let i = 1; ; i++) {
    let res
    try {
      res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
    } catch (e) {
      if (i >= attempts) throw e
      await sleep(1000 * 2 ** i)
      continue
    }
    if (i < attempts && (RETRY.has(res.status) || rateLimited(res))) {
      const after = Number(res.headers.get("retry-after") ?? NaN)
      await sleep(after >= 0 ? Math.min(after, 60) * 1000 : 1000 * 2 ** i)
      continue
    }
    return res
  }
}
