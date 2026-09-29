import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync, chmodSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const [kind, destination] = process.argv.slice(2);
if (
  !["enclave", "proxy", "router", "registrar", "bundle", "relayer", "resolver", "account", "observer"].includes(kind) ||
  !destination
) {
  throw new Error(
    "Usage: node deploy/artifact-inputs.mjs <enclave|proxy|router|registrar|bundle> <snapshot-directory>",
  );
}

const ignore = readFileSync(path.join(root, ".dockerignore"), "utf8")
  .split("\n")
  .map((line) => line.trim());
const exclusions = [
  "**/node_modules",
  "yarn-project/*/dest",
  "yarn-project/*/.tsbuildinfo",
  "**/.eslintcache",
  "enclave/nsm-attest/target",
];
for (const pattern of exclusions) {
  if (!ignore.includes(pattern))
    throw new Error(`Update the artifact snapshot rules for .dockerignore: missing ${pattern}`);
}
const files = new Map();
function collect(relative) {
  if (exclusions.some((pattern) => path.matchesGlob(relative, pattern))) return;
  const source = path.join(root, relative);
  const stat = lstatSync(source);
  if (stat.isSymbolicLink()) throw new Error(`Artifact inputs must not contain a symlink: ${relative}`);
  if (stat.isDirectory()) {
    for (const name of readdirSync(source).sort()) collect(`${relative}/${name}`);
  } else if (stat.isFile()) {
    files.set(relative, { bytes: readFileSync(source), mode: stat.mode & 0o111 ? 0o755 : 0o644 });
  } else {
    throw new Error(`Unsupported artifact input: ${relative}`);
  }
}

collect("deploy/artifact-inputs.mjs");
collect("deploy/fleet-stage.sh");

if (kind === "bundle") {
  collect("enclave/fleet");
  collect("enclave/systemd");
} else {
  const dockerfile = {
    enclave: "enclave/Dockerfile",
    proxy: "yarn-project/tee-proxy/Dockerfile",
    router: "yarn-project/tee-router/Dockerfile",
    registrar: "yarn-project/tee-registrar/Dockerfile",
    relayer: "yarn-project/oxide-relayer/Dockerfile",
    resolver: "yarn-project/resolver-service/Dockerfile",
    account: "yarn-project/account-service/Dockerfile",
    observer: "yarn-project/l1-observer/Dockerfile",
  }[kind];
  if (existsSync(path.join(root, `${dockerfile}.dockerignore`))) {
    throw new Error("Dockerfile-specific ignore files need explicit artifact snapshot rules.");
  }
  collect(".dockerignore");
  collect(dockerfile);
  const recipe = readFileSync(path.join(root, dockerfile), "utf8").replace(/\\\r?\n/g, " ");
  for (const line of recipe.split("\n")) {
    if (/^\s*ADD\s/i.test(line) || /--mount\s*=/i.test(line)) {
      throw new Error(`Unsupported artifact input instruction: ${line}`);
    }
    // The enclave hash names the exact bytes that produce one PCR0, so every base image is a digest.
    if (kind === "enclave" && /^\s*FROM\s/i.test(line) && !/@sha256:[0-9a-f]{64}\b/.test(line)) {
      throw new Error(`Pin the enclave base image by digest: ${line.trim()}`);
    }
    if (!/^\s*COPY\s/i.test(line) || /^\s*COPY\s+--from=/i.test(line)) continue;
    const parts = line
      .trim()
      .split(/\s+/)
      .slice(1, -1)
      .filter((part) => /^--chmod=[0-7]{3,4}$/.test(part) === false);
    if (
      !parts.length ||
      parts.some(
        (part) =>
          !/^[a-zA-Z0-9_./-]+$/.test(part) ||
          part.startsWith("/") ||
          part.split("/").includes("..") ||
          part.startsWith("--"),
      )
    ) {
      throw new Error(`Unsupported COPY sources: ${line}`);
    }
    for (const source of parts) collect(source);
  }
  if (kind === "enclave") {
    collect("enclave/build.sh");
    collect("enclave/nitro-builder.Dockerfile");
    collect("aztec-toolchain.sh");
    collect("deploy/build-enclave.sh");
  }
}

const context =
  kind === "enclave"
    ? Object.fromEntries(
        ["PORTAL_ADDRESS", "L2_TOKEN_ADDRESS", "L1_CHAIN_ID", "ROLLUP_VERSION"].map((name) => {
          if (!process.env[name]) throw new Error(`Missing ${name}`);
          return [name, process.env[name]];
        }),
      )
    : {};
const hash = createHash("sha256");
hash.update(JSON.stringify({ schema: 1, kind, platform: "linux/amd64", sourceDateEpoch: "0", context }));
for (const [relative, { bytes, mode }] of [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
  hash.update(JSON.stringify([relative, mode, bytes.length]));
  hash.update(bytes);
  if (destination === "-") continue;
  const target = path.join(destination, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, bytes);
  chmodSync(target, mode);
}
console.log(hash.digest("hex"));
