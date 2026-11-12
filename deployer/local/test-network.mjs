import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { discoverRpcBindHosts } from "../../yarn-project/end-to-end/dest/src/local_deployment/networking.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const hosts = await discoverRpcBindHosts();
mkdirSync(path.join(root, ".context"), { recursive: true });
const directory = mkdtempSync(path.join(root, ".context/network-check-"));
const project = `oxide-network-check-${process.pid}`;
const servers = [];
const token = randomUUID();
const ports = [];
const compose = [
  "compose",
  "-p",
  project,
  "--env-file",
  path.join(directory, "compose.env"),
  "-f",
  path.join(root, "deployer/local/compose.yaml"),
  "-f",
  path.join(directory, "test.yaml"),
];

async function run(args) {
  await new Promise((resolve, reject) => {
    const child = spawn("docker", args, { stdio: "inherit" });
    const timeout = setTimeout(() => child.kill("SIGTERM"), 60_000);
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timeout);
      code === 0 ? resolve() : reject(new Error(`Docker network check failed (${code})`));
    });
  });
}

try {
  for (let endpoint = 0; endpoint < 2; endpoint++) {
    let port = 0;
    for (const host of hosts) {
      const server = createServer((_request, response) => response.end(token));
      servers.push(server);
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, resolve);
      });
      port = server.address().port;
    }
    ports.push(port);
    assert.equal(await (await fetch(`http://127.0.0.1:${port}`)).text(), token);
  }
  const services = ["tee", "watcher", "gateway", "relayer"];
  const client = `
    const hosts = await import('node:fs/promises').then(fs => fs.readFile('/etc/hosts', 'utf8'));
    if (!hosts.split('\\n').some(line => line.includes('host.docker.internal'))) throw new Error('Explicit host alias missing');
    for (const port of ${JSON.stringify(ports)}) {
      const response = await fetch('http://host.docker.internal:' + port, { signal: AbortSignal.timeout(5000) });
      if (await response.text() !== ${JSON.stringify(token)}) throw new Error('Host RPC unreachable');
    }
  `;
  const image = process.env.OXIDE_NETWORK_TEST_IMAGE ?? "oxide-local-runtime:dev";
  writeFileSync(path.join(directory, "compose.env"), `OXIDE_LOCAL_DATA=${JSON.stringify(directory)}\n`);
  for (const file of ["resolver.env", "relayer.env"]) writeFileSync(path.join(directory, file), "");
  writeFileSync(
    path.join(directory, "test.yaml"),
    JSON.stringify({
      services: Object.fromEntries(services.map((service) => [service, { image }])),
    }),
  );
  for (const service of services) {
    await run([
      ...compose,
      "run",
      "--rm",
      "--no-deps",
      "--entrypoint",
      "node",
      service,
      "--input-type=module",
      "-e",
      client,
    ]);
  }
  console.log(`Host RPC access passed for all four services; listener addresses: ${hosts.join(", ")}`);
} finally {
  try {
    execFileSync("docker", [...compose, "down", "--volumes", "--remove-orphans"], { stdio: "ignore" });
  } catch {
    // The project may not exist if listener setup failed.
  }
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  rmSync(directory, { recursive: true, force: true });
}
