import { appendFileSync, readFileSync } from 'node:fs';

import { awsOrMissing, checkAccount, checkRollupVersion, parameterPath, resolve } from './aws_param_helpers.js';
import { deploymentAztecNode } from './aztec_node.js';
import { address, parseJson, record, requireValue, run, stringField } from './commands.js';
import { type L2Identity, deployEnvironment, rollupVersionPattern } from './environment.js';
import { fetchCatalogJson, parseCatalogRef } from './s3_catalog_store.js';

export type RegistryL2 = L2Identity & { inbox: string; outbox: string };

export function l1Rpc(): string {
  return stringField(process.env.ETH_RPC_URL || process.env.L1_RPC_URL, 'ETH_RPC_URL or L1_RPC_URL');
}

// The rollup the Aztec Registry knows for a version, and its Inbox and Outbox, read from L1.
export function registryL2(registry: string, rollupVersion: string, rpc = l1Rpc()): RegistryL2 {
  stringField(rollupVersion, 'rollup version', rollupVersionPattern);
  const call = (at: string, signature: string, args: string[] = []) =>
    stringField(run('cast', ['call', at, signature, ...args, '--rpc-url', rpc]).stdout.trim(), signature, address);
  const rollup = call(registry, 'getRollup(uint256)(address)', [rollupVersion]);
  requireValue(!/^0x0{40}$/.test(rollup), `the Aztec Registry knows no rollup version ${rollupVersion}`);
  return {
    rollupVersion,
    rollup,
    inbox: call(rollup, 'getInbox()(address)'),
    outbox: call(rollup, 'getOutbox()(address)'),
  };
}

// The SSM parameter that holds the Aztec node URL for one L2: its own value when one is set, else the environment's.
export function aztecNodeUrlParameter(environment: string, rollupVersion: string): string {
  const own = parameterPath(environment, undefined, 'L2_AZTEC_NODE_URL', checkRollupVersion(rollupVersion));
  return awsOrMissing(environment, ['ssm', 'get-parameter', '--name', own])
    ? own
    : parameterPath(environment, undefined, 'AZTEC_NODE_URL');
}

// The L2 a unit revision serves: its own rollup version (bridge, bridge factory, channel), the TeeRegistry's of an
// imported host release, or that of the bridge or bridge factory it requires.
export function revisionRollupVersion(bucket: string, environment: string, value: unknown, depth = 0): string {
  const ref = parseCatalogRef(value, environment, 'deployments/');
  const unit = record(fetchCatalogJson(bucket, ref), ref.path);
  if (typeof unit.rollupVersion === 'string') return stringField(unit.rollupVersion, 'rollup version', rollupVersionPattern);
  if (unit.publicRelease !== undefined) {
    const registry = record(record(unit.publicRelease, 'publicRelease').teeRegistry, 'publicRelease.teeRegistry');
    return stringField(registry.rollupVersion, 'rollup version', rollupVersionPattern);
  }
  const requires = record(unit.requires ?? {}, 'requires');
  const upstream = record(requires.bridge ?? requires.bridgeFactory ?? {}, 'requires.bridge');
  requireValue(depth === 0 && upstream.ref, `${ref.path} names no L2, no bridge and no bridge factory`);
  return revisionRollupVersion(bucket, environment, upstream.ref, depth + 1);
}

// select_l2 [--github-env] {--rollup-version VERSION | BUCKET REVISION_REF}: exports ROLLUP_VERSION and the Aztec node
// URL for that L2, after checking that the node serves it on the environment's L1.
export async function selectL2(args: string[]): Promise<void> {
  const githubEnv = args[0] === '--github-env';
  const rest = githubEnv ? args.slice(1) : args;
  requireValue(
    rest.length === 2 && (rest[0] === '--rollup-version' || !rest[0]!.startsWith('--')),
    'usage: select_l2 [--github-env] {--rollup-version VERSION | BUCKET REVISION_REF}',
  );
  const environment = deployEnvironment();
  const rollupVersion =
    rest[0] === '--rollup-version'
      ? stringField(rest[1], 'rollup version', rollupVersionPattern)
      : revisionRollupVersion(rest[0]!, environment.name, parseJson(readFileSync(rest[1]!), rest[1]!));
  checkAccount(environment.name);
  const url = resolve(environment.name, undefined, ['L2_AZTEC_NODE_URL'], rollupVersion).get('L2_AZTEC_NODE_URL')!;
  const info = await deploymentAztecNode(url.value).getNodeInfo();
  requireValue(
    info.l1ChainId === environment.chain.chainId && String(info.rollupVersion) === rollupVersion,
    `the Aztec node at ${url.path} serves rollup version ${info.rollupVersion} on chain ${info.l1ChainId}, ` +
      `not ${rollupVersion}; set /l2/${rollupVersion}/L2_AZTEC_NODE_URL for this L2`,
  );
  console.error(`ROLLUP_VERSION: ${rollupVersion}\nAZTEC_NODE_URL: ${url.path}`);
  const lines = [`ROLLUP_VERSION=${rollupVersion}`, `AZTEC_NODE_URL=${url.value}`];
  if (githubEnv) {
    requireValue(process.env.GITHUB_ENV, '--github-env needs GITHUB_ENV');
    appendFileSync(process.env.GITHUB_ENV, `${lines.join('\n')}\n`);
  } else {
    console.log(lines.map(line => `export ${line.replace('=', "='")}'`).join('\n'));
  }
}
