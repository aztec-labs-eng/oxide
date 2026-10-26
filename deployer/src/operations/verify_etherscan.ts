import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import {
  address,
  parseJson,
  record,
  requireIgnoredOutput,
  requireValue,
  root,
  run,
  stringField,
} from '../lib/commands.js';
import { type Json, decimal, serialize } from './common.js';

// Publishes the source of each Oxide contract in a deployment to Etherscan. The creation code on chain is matched
// against the local artifacts, so the match gives the contract, its constructor arguments and its linked libraries.
// This also covers contracts that a factory or a constructor created.

export type Artifact = { contract: string; code: string; links: { start: number; length: number; library: string }[] };
export type Match = { contract: string; constructorArgs: string; libraries: Record<string, string> };
export type Target = { address: string; paths: string[] };
export type Etherscan = {
  verified(address: string): Promise<boolean>;
  creationCode(address: string): Promise<string | undefined>;
};
export type PlanItem = Target &
  (
    | { status: 'verified' | 'external' | 'no-code' }
    | ({ status: 'pending' } & Match)
    | { status: 'ambiguous'; contracts: string[] }
  );

const l1 = path.join(root, 'l1-contracts');
const zero = /^0x0{40}$/i;

export function deploymentTargets(deployment: unknown): Target[] {
  const found = new Map<string, string[]>();
  const walk = (value: unknown, at: string): void => {
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, `${at}[${index}]`));
    } else if (value !== null && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) walk(item, at ? `${at}.${key}` : key);
    } else if (typeof value === 'string' && address.test(value) && !zero.test(value)) {
      const key = value.toLowerCase();
      found.set(key, [...(found.get(key) ?? []), at]);
    }
  };
  walk(deployment, '');
  return [...found].map(([item, paths]) => ({ address: item, paths }));
}

export function readArtifacts(directories: string[]): Artifact[] {
  const artifacts = new Map<string, Artifact>();
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(file);
        continue;
      }
      if (!entry.name.endsWith('.json')) continue;
      const json = record(parseJson(readFileSync(file), file), file);
      const bytecode = json.bytecode as
        | { object?: unknown; linkReferences?: Record<string, Record<string, { start: number; length: number }[]>> }
        | undefined;
      const target = Object.entries(
        ((json.metadata as Json | undefined)?.settings as Json | undefined)?.compilationTarget ?? {},
      );
      if (typeof bytecode?.object !== 'string' || bytecode.object.length <= 2 || target.length !== 1) continue;
      const links = Object.entries(bytecode.linkReferences ?? {}).flatMap(([source, libraries]) =>
        Object.entries(libraries).flatMap(([name, spans]) =>
          spans.map(span => ({ start: span.start * 2, length: span.length * 2, library: `${source}:${name}` })),
        ),
      );
      const [source, name] = target[0]!;
      const artifact = {
        contract: `${source}:${String(name)}`,
        code: bytecode.object.slice(2).toLowerCase(),
        links: links.sort((a, b) => a.start - b.start),
      };
      // The same contract in two builds is one candidate when both builds give the same code.
      artifacts.set(`${artifact.contract}:${artifact.code}`, artifact);
    }
  };
  for (const directory of directories) visit(directory);
  return [...artifacts.values()];
}

export function matchCreationCode(creationCode: string, artifacts: Artifact[]): Match[] {
  const code = creationCode.replace(/^0x/, '').toLowerCase();
  const matches = new Map<string, Match>();
  for (const artifact of artifacts) {
    if (code.length < artifact.code.length) continue;
    const libraries: Record<string, string> = {};
    let at = 0;
    let same = true;
    for (const link of artifact.links) {
      if (code.slice(at, link.start) !== artifact.code.slice(at, link.start)) {
        same = false;
        break;
      }
      const linked = `0x${code.slice(link.start, link.start + link.length)}`;
      same = libraries[link.library] === undefined || libraries[link.library] === linked;
      if (!same) break;
      libraries[link.library] = linked;
      at = link.start + link.length;
    }
    if (!same || code.slice(at, artifact.code.length) !== artifact.code.slice(at)) continue;
    const match = { contract: artifact.contract, constructorArgs: `0x${code.slice(artifact.code.length)}`, libraries };
    matches.set(serialize(match), match);
  }
  return [...matches.values()];
}

export async function planVerification(
  targets: Target[],
  artifacts: Artifact[],
  etherscan: Etherscan,
): Promise<PlanItem[]> {
  const plan: PlanItem[] = [];
  const queue = [...targets];
  const seen = new Set(queue.map(target => target.address));
  while (queue.length > 0) {
    const target = queue.shift()!;
    const verified = await etherscan.verified(target.address);
    const code = await etherscan.creationCode(target.address);
    const matches = code ? matchCreationCode(code, artifacts) : [];
    // A verified contract can link a library that a failed run did not verify, so read its links too.
    for (const [library, linked] of Object.entries(matches.length === 1 ? matches[0]!.libraries : {})) {
      if (seen.has(linked)) continue;
      seen.add(linked);
      queue.push({ address: linked, paths: [`${target.paths[0]} library ${library}`] });
    }
    if (verified) {
      plan.push({ ...target, status: 'verified' });
    } else if (!code) {
      plan.push({ ...target, status: 'no-code' });
    } else if (matches.length === 0) {
      plan.push({ ...target, status: 'external' });
    } else if (matches.length > 1) {
      plan.push({ ...target, status: 'ambiguous', contracts: matches.map(match => match.contract) });
    } else {
      plan.push({ ...target, status: 'pending', ...matches[0]! });
    }
  }
  return plan;
}

export function etherscanClient(chainId: string, apiKey: string, fetchJson = defaultFetch): Etherscan {
  const call = async (query: Record<string, string>): Promise<unknown> => {
    const url = new URL('https://api.etherscan.io/v2/api');
    for (const [key, value] of Object.entries({ chainid: chainId, ...query, apikey: apiKey }))
      url.searchParams.set(key, value);
    for (let attempt = 0; ; attempt++) {
      const response = record(await fetchJson(url), 'Etherscan response');
      if (response.status === '1') return response.result;
      const detail = String(response.result ?? response.message);
      if (/rate limit/i.test(detail) && attempt < 5) {
        await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
        continue;
      }
      return { error: detail };
    }
  };
  return {
    async verified(target) {
      const result = await call({ module: 'contract', action: 'getsourcecode', address: target });
      requireValue(Array.isArray(result), `Etherscan getsourcecode failed for ${target}: ${serialize(result).trim()}`);
      return Boolean(record(result[0], 'Etherscan source').SourceCode);
    },
    async creationCode(target) {
      const result = await call({ module: 'contract', action: 'getcontractcreation', contractaddresses: target });
      if (!Array.isArray(result)) {
        const error = String(record(result, 'Etherscan error').error);
        requireValue(/no data found/i.test(error), `Etherscan getcontractcreation failed for ${target}: ${error}`);
        return undefined;
      }
      const item = record(result[0], 'Etherscan contract creation');
      return stringField(item.creationBytecode, `creation code of ${target}`, /^0x[0-9a-fA-F]*$/);
    },
  };
}

async function defaultFetch(url: URL): Promise<unknown> {
  const response = await fetch(url);
  requireValue(response.ok, `Etherscan returned HTTP ${response.status}`);
  return response.json();
}

function forgeArgs(item: Target & Match, chainId: string): string[] {
  return [
    'verify-contract',
    item.address,
    item.contract,
    '--chain',
    chainId,
    ...(item.constructorArgs === '0x' ? [] : ['--constructor-args', item.constructorArgs]),
    ...Object.entries(item.libraries).flatMap(([library, linked]) => ['--libraries', `${library}:${linked}`]),
    '--watch',
  ];
}

export async function verifyEtherscan(args: string[]): Promise<void> {
  const [file, directory, ...flags] = args;
  requireValue(
    file && directory && flags.every(flag => flag === '--submit') && flags.length <= 1,
    'usage: verify_etherscan DEPLOYMENT_JSON OUTPUT_DIRECTORY [--submit]',
  );
  const submit = flags.length === 1;
  const output = requireIgnoredOutput(directory);
  mkdirSync(output, { recursive: true, mode: 0o700 });
  const deployment = record(parseJson(readFileSync(file), 'deployment'), 'deployment');
  const chainId = stringField(deployment.chainId, 'deployment chainId', decimal);
  const apiKey = stringField(process.env.ETHERSCAN_API_KEY, 'ETHERSCAN_API_KEY', /\S/);
  const builds = ['l1_contracts', 'l1_name_registration', 'l1_stealth_deposit', 'l1_resolver', 'l1_operation_executor']
    .map(build => path.join(root, 'dist', build, 'artifacts'))
    .filter(existsSync);
  requireValue(builds.length > 0, 'no L1 artifacts in dist; build the L1 contracts at the deployment commit first');
  const plan = await planVerification(
    deploymentTargets(deployment),
    readArtifacts(builds),
    etherscanClient(chainId, apiKey),
  );
  writeFileSync(path.join(output, 'plan.json'), serialize(plan), { mode: 0o600 });
  const summary = (items: PlanItem[]) =>
    items.map(
      item => `${item.status.padEnd(9)} ${item.address} ${'contract' in item ? item.contract : ''} (${item.paths[0]})`,
    );
  console.log(summary(plan).join('\n'));
  if (!submit) return;
  const failed: string[] = [];
  for (const item of plan) {
    if (item.status !== 'pending') continue;
    console.log(`\nVerifying ${item.address} ${item.contract}`);
    const result = run('aztec-forge', forgeArgs(item, chainId), { cwd: l1, inherit: true, allowFailure: true });
    if (result.status !== 0) failed.push(`${item.address} ${item.contract}`);
  }
  writeFileSync(path.join(output, 'failed.json'), serialize(failed), { mode: 0o600 });
  requireValue(failed.length === 0, `verification failed for:\n${failed.join('\n')}`);
}
