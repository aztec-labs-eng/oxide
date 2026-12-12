import { chromium } from "playwright";
import { createServer } from "node:http";
import { readFile, writeFile, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { platform, release, arch } from "node:os";
import { fileURLToPath } from "node:url";
import { extname, resolve, sep } from "node:path";

const root = fileURLToPath(new URL("./", import.meta.url));
const web = resolve(root, process.env.PROVEKIT_WEB_DIR ?? "artifacts/web");
const caseName = process.env.PROVEKIT_BROWSER_CASE ?? "smoke";
const runCount = Number(process.env.PROVEKIT_BROWSER_RUNS ?? 5);
if (!Number.isInteger(runCount) || runCount < 1 || runCount > 5) throw new Error("Invalid run count");
if (!/^[a-z0-9-]+$/.test(caseName)) throw new Error("Invalid case name");
const configuration = process.env.PROVEKIT_BROWSER_INPUT ? JSON.parse(await readFile(resolve(root, process.env.PROVEKIT_BROWSER_INPUT), "utf8")) : {};
const network = [];
const server = createServer(async (req, res) => {
  network.push({ method: req.method, path: req.url, bodyBytes: Number(req.headers["content-length"] ?? 0) });
  try {
    const file = resolve(web, "." + new URL(req.url, "http://localhost").pathname.replace(/\/$/, "/index.html"));
    if (!file.startsWith(web + sep) || req.method !== "GET") throw new Error("Rejected");
    const data = await readFile(file);
    res.writeHead(200, {
      "content-type": { ".wasm": "application/wasm", ".js": "text/javascript", ".html": "text/html" }[extname(file)] ?? "application/octet-stream",
      "cross-origin-opener-policy": "same-origin",
      "cross-origin-embedder-policy": "require-corp",
      "cache-control": "public, max-age=3600",
    });
    res.end(data);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
let browser;
const result = {
  schema: "oxide.provekit-browser-smoke.v1",
  timestampUTC: new Date().toISOString(),
  host: { platform: platform(), release: release(), arch: arch() },
  configuration: { backend: "CPU WASM", threads: 1, witnessMode: caseName.startsWith("recovery-compatible") ? "paired WhirZkConfig; Skyscraper" : caseName === "smoke" ? "v1 WhirZkConfig" : "main explicit zk", circuit: caseName === "smoke" ? "synthetic square" : caseName, capacity: caseName.startsWith("recovery-") ? 1 : null, occupancy: caseName.startsWith("recovery-") ? 1 : null },
  mobileAcceptance: "unverified",
  totalAttributablePeakBytes: null,
  requestedRuns: runCount,
  concurrentWork: process.env.PROVEKIT_CONCURRENT_WORK ?? null,
  artifacts: {},
  runs: [],
};
async function inventory(dir, prefix = "") {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const name = prefix + entry.name;
    if (entry.isDirectory()) await inventory(`${dir}/${entry.name}`, `${name}/`);
    else {
      const data = await readFile(`${dir}/${entry.name}`);
      result.artifacts[name] = { bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") };
    }
  }
}
try {
  await inventory(web);
  browser = await chromium.launch({ channel: "chrome", headless: true });
  result.browser = browser.version();
  const page = await browser.newPage();
  const origin = `http://127.0.0.1:${server.address().port}`;
  await page.route("**/*", route => route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
  await page.goto(origin);
  result.userAgent = await page.evaluate(() => navigator.userAgent);
  for (let i = 0; i < runCount; i++) {
    const run = await page.evaluate(async configuration => {
      const value = await window.runSmoke(configuration);
      if (value.proof) value.proof = Array.from(value.proof);
      return value;
    }, configuration);
    if (run.proof) {
      const proof = Buffer.from(run.proof);
      if (i === 0) await writeFile(`${root}/artifacts/${caseName === "smoke" ? "browser-proof" : `browser-${caseName}-proof`}.json`, proof);
      run.proofBytes = proof.length;
      run.proofSHA256 = createHash("sha256").update(proof).digest("hex");
      delete run.proof;
    }
    run.cache = i === 0 ? "fresh browser context over localhost" : "same-page HTTP cache eligible; new worker";
    result.runs.push(run);
    if (run.type !== "result") break;
  }
  result.status = result.runs.length === runCount && result.runs.every(run => run.type === "result") ? "pass" : "fail";
} catch (error) {
  result.status = "fail";
  result.error = String(error);
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
  result.network = network;
  result.privateWitnessUploadObserved = network.some(req => req.method !== "GET" || req.bodyBytes !== 0);
  await writeFile(`${root}/results/browser-${caseName}.json`, JSON.stringify(result, null, 2) + "\n");
  console.log(JSON.stringify({ status: result.status, runs: result.runs, error: result.error }, null, 2));
}
if (result.status !== "pass") process.exitCode = 1;
