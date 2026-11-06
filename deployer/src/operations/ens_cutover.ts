import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { type Address, type PublicClient, encodeFunctionData, parseAbi } from 'viem';
import { labelhash, namehash, normalize } from 'viem/ens';

import { type AppEntry, entryUnit, isApp, publishEntry } from '../composer/compose_deployment.js';
import { publicEnvironmentPrefix, readPublic, writePublic } from '../composer/publish_deployment_manifest.js';
import { checkAccount } from '../lib/aws_param_helpers.js';
import { record, requireValue, stringField } from '../lib/commands.js';
import { parseUnitId } from '../lib/unit_id.js';
import { readCurrent, s3Store } from '../lib/unit_record.js';
import { type Json, operatorAddress, operatorContext, report, sameAddress } from './common.js';

const ensV1 = parseAbi([
  'function owner(bytes32) view returns (address)',
  'function resolver(bytes32) view returns (address)',
  'function setResolver(bytes32,address)',
]);
const ensV2 = parseAbi([
  'function getTokenId(uint256) view returns (uint256)',
  'function ownerOf(uint256) view returns (address)',
  'function getResolver(string) view returns (address)',
  'function setResolver(uint256,address)',
]);
const namesAbi = parseAbi(['function resolver() view returns (address)']);

export async function ensState(client: PublicClient, registry: Address, version: number, domain: string) {
  requireValue(version === 1 || version === 2, 'registryVersion must be 1 or 2');
  requireValue(domain === normalize(domain) && domain.includes('.'), 'domain must be a normalized full ENS name');
  if (version === 1) {
    const node = namehash(domain);
    const owner = await client.readContract({ address: registry, abi: ensV1, functionName: 'owner', args: [node] });
    const resolver = await client.readContract({
      address: registry,
      abi: ensV1,
      functionName: 'resolver',
      args: [node],
    });
    return {
      owner,
      resolver,
      data: (target: Address) => encodeFunctionData({ abi: ensV1, functionName: 'setResolver', args: [node, target] }),
    };
  }
  const label = domain.split('.')[0]!;
  const tokenId = await client.readContract({
    address: registry,
    abi: ensV2,
    functionName: 'getTokenId',
    args: [BigInt(labelhash(label))],
  });
  const owner = await client.readContract({ address: registry, abi: ensV2, functionName: 'ownerOf', args: [tokenId] });
  const resolver = await client.readContract({
    address: registry,
    abi: ensV2,
    functionName: 'getResolver',
    args: [label],
  });
  return {
    owner,
    resolver,
    tokenId: tokenId.toString(),
    data: (target: Address) => encodeFunctionData({ abi: ensV2, functionName: 'setResolver', args: [tokenId, target] }),
  };
}

function deploymentFacts(entry: Json): Json {
  const {
    ensDomain: _domain,
    ensNode: _node,
    updatedAt: _updated,
    label: _label,
    warnings: _warnings,
    revisions: _revisions,
    ...facts
  } = entry;
  return facts;
}

// Each public object keeps its shape, label, history and other deployments. Only the two ENS fields change.
export function ensPublicDocuments(
  entry: AppEntry,
  domain: string,
  expectedLabel: string,
  documents: unknown[],
): Json[] {
  requireValue(documents.length === 3, 'read all three public manifest objects');
  const metadata = { ensDomain: domain, ensNode: namehash(domain) };
  return documents.map((value, index) => {
    const next = structuredClone(record(value, 'public manifest'));
    let selected: Json;
    if (index === 1) {
      requireValue(next.deploymentId === entry.deploymentId, 'another deployment is selected in apps/current.json');
      selected = next;
    } else {
      requireValue(
        next.schemaVersion === '5' && Array.isArray(next.deployments),
        'public release list must use schema 5',
      );
      const matches = next.deployments.filter(
        item => record(item, 'public deployment').deploymentId === entry.deploymentId,
      );
      requireValue(matches.length === 1, 'public release list must contain the deployment exactly once');
      selected = record(matches[0], 'public deployment');
    }
    requireValue(
      selected.label === (index === 2 ? entry.deploymentId : expectedLabel),
      'public release label differs from the reviewed label',
    );
    requireValue(
      isDeepStrictEqual(deploymentFacts(selected), deploymentFacts(entry as unknown as Json)),
      'public deployment differs from the catalog; publish that revision before ENS cutover',
    );
    Object.assign(selected, metadata);
    return next;
  });
}

export async function ensCutover(args: string[]): Promise<void> {
  const context = await operatorContext(args, 'ens_cutover');
  try {
    const { input, environment, client, signer, journal } = context;
    checkAccount(environment.name);
    const bucket = stringField(process.env.RELEASE_BUCKET, 'RELEASE_BUCKET');
    const id = parseUnitId('entry', input.deploymentId);
    const major = stringField(input.majorVersion, 'majorVersion', /^[1-9][0-9]*$/);
    const expectedLabel = stringField(
      input.expectedLabel,
      'expectedLabel',
      new RegExp(`^v${major}\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)$`),
    );
    const domain = stringField(input.domain, 'ENS domain');
    const registry = operatorAddress(input.registry, 'ENS registry');
    const version = input.registryVersion;
    requireValue(version === 1 || version === 2, 'registryVersion must be 1 or 2');
    const previous = operatorAddress(input.expectedResolver, 'expected ENS resolver');
    const metadata = { ensDomain: domain, ensNode: namehash(domain) };
    const store = s3Store(bucket, environment.name);
    const currentEntry = () => {
      const current = readCurrent(store, entryUnit, id);
      requireValue(current && isApp(current.record.entry), `${id} has no app deployment entry`);
      const entry = current.record.entry;
      requireValue(entry.chainId === String(environment.chain.chainId), 'deployment entry is on another L1');
      requireValue(!entry.ensDomain || entry.ensDomain === domain, 'deployment already names another ENS domain');
      requireValue(!entry.ensNode || entry.ensNode === metadata.ensNode, 'deployment already names another ENS node');
      journal.bind(
        'deployment',
        {
          anchor: current.record.anchorSha256,
          requires: current.record.requires,
          smoke: current.record.smoke ?? null,
          entry: deploymentFacts(entry as unknown as Json),
        },
        context.write,
      );
      return { ...current, entry };
    };
    const before = currentEntry();
    const target = operatorAddress(before.entry.sipaResolver, 'deployment Resolver');
    const code = await client.getCode({ address: target });
    requireValue(code && code !== '0x', 'target Resolver has no code');
    const liveResolver = await client.readContract({
      address: operatorAddress(before.entry.nameRegistry, 'NameRegistry'),
      abi: namesAbi,
      functionName: 'resolver',
    });
    requireValue(sameAddress(liveResolver, target), 'NameRegistry has not handed over to the target Resolver');
    const prefix = publicEnvironmentPrefix(major, environment.name);
    const keys = [`${prefix}/apps/releases.json`, `${prefix}/apps/current.json`, `${prefix}/releases.json`];
    const readPublicFiles = () =>
      keys.map((key, index) => {
        const item = readPublic(bucket, key, environment.region, path.join(context.directory, `public-${index}.json`));
        requireValue(item, `public manifest is missing: ${key}`);
        return item;
      });
    const publicBefore = readPublicFiles();
    ensPublicDocuments(
      before.entry,
      domain,
      expectedLabel,
      publicBefore.map(item => item.value),
    );
    const state = await ensState(client, registry, version, domain);
    requireValue(sameAddress(state.owner, signer), 'configured signer does not own the ENS name');
    requireValue(
      sameAddress(state.resolver, previous) || sameAddress(state.resolver, target),
      'ENS resolver differs from both expected and target',
    );
    const data = state.data(target);
    if (!sameAddress(state.resolver, target)) {
      await client.call({ account: signer, to: registry, data });
    }
    if (context.write) {
      if (!sameAddress(state.resolver, target)) {
        await context.send('ens', registry, data);
      }
      const after = await ensState(client, registry, version, domain);
      requireValue(
        sameAddress(after.owner, signer) && sameAddress(after.resolver, target),
        'ENS owner or resolver did not match after cutover',
      );
      currentEntry();
      // Read fresh ETags after the transaction. These public keys are mutable; catalog revisions are not.
      const files = readPublicFiles();
      const next = ensPublicDocuments(
        before.entry,
        domain,
        expectedLabel,
        files.map(item => item.value),
      );
      for (const [index, item] of files.entries()) {
        currentEntry();
        if (!isDeepStrictEqual(item.value, next[index])) {
          writePublic(
            bucket,
            keys[index]!,
            environment.region,
            next[index],
            item,
            path.join(context.directory, `public-next-${index}.json`),
          );
        }
        const readback = readPublic(
          bucket,
          keys[index]!,
          environment.region,
          path.join(context.directory, `public-check-${index}.json`),
        );
        requireValue(
          isDeepStrictEqual(readback?.value, next[index]),
          `public manifest readback differs: ${keys[index]}`,
        );
      }
      const current = currentEntry();
      const {
        kind: _kind,
        id: _id,
        environment: _environment,
        anchorSha256: _anchor,
        previous: _previous,
        ...candidate
      } = current.record;
      candidate.entry = { ...current.entry, ...metadata, updatedAt: new Date().toISOString() };
      publishEntry(store, { current, candidate, changed: true });
      const amended = currentEntry();
      requireValue(
        amended.entry.ensDomain === domain && amended.entry.ensNode === metadata.ensNode,
        'catalog ENS metadata readback differs',
      );
    }
    report(context.directory, {
      environment: environment.name,
      write: context.write,
      deploymentId: id,
      registry,
      registryVersion: version,
      owner: state.owner,
      previousResolver: state.resolver,
      targetResolver: target,
      ...metadata,
      publicKeys: keys,
      label: expectedLabel,
      republish: `gh workflow run deployment-manifest-publish.yml --ref <ref> -f environment=${environment.name} -f deployment_id=${id} -f major_version=${major} -f version_bump=patch`,
    });
  } finally {
    context.close();
  }
}
