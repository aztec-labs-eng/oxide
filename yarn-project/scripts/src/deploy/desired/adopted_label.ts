import { type NoirCompiledContract, loadContractArtifact } from '@aztec/aztec.js/abi';
import { AztecAddress } from '@aztec/aztec.js/addresses';
import { getPublicClient } from '@aztec/ethereum/client';
import { RegistryAbi } from '@aztec/l1-artifacts';
import { getContractClassFromArtifact } from '@aztec/stdlib/contract';

import { TestERC20Abi } from '@oxide/l1-contracts';
import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import { createNodeClient } from '@oxide/oxide-lib/aztec_node_client.js';

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { type Address, type Hex, parseAbi } from 'viem';

import { type Deployment, validateManifest } from '../../lib/deployment_env_manifest.js';
import { predictL2Tuple, readL2Tuple, recordInstance } from '../steps/l2_tuple.js';
import type { DesiredContext } from './context.js';
import { observeContract } from './l1_resources.js';
import { readManifest } from './manifest.js';
import { digest, json } from './plan.js';
import type { Resources } from './resources.js';
import type { AdoptedLabel } from './spec.js';

export function checkedFile(directory: string, file: string, sha256: string): Buffer {
  const bytes = readFileSync(path.resolve(directory, file));
  if (createHash('sha256').update(bytes).digest('hex') !== sha256) {
    throw new Error(`Adoption input ${file} changed.`);
  }
  return bytes;
}

export function adoptedEntry(directory: string, version: string, config: AdoptedLabel): Deployment {
  const entry = JSON.parse(checkedFile(directory, config.snapshot, config.snapshotSha256).toString()) as Deployment;
  validateManifest({ schemaVersion: '4', deployments: [entry] });
  if (
    entry.label !== version ||
    (entry.sipaRecoveryProtocol ?? 'legacy-eoa') !== config.capabilities.sipaRecovery ||
    (entry.withdrawalProtocol ?? 'legacy') !== config.capabilities.withdrawal
  ) {
    throw new Error(`Adopted label ${version} differs from its recorded identity or capabilities.`);
  }
  for (const [name, value] of Object.entries(entry)) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(String(value)) || BigInt(value) === 0n || name === 'relayerAddress') {
      continue;
    }
    const pin = config.l1[name];
    if (!pin || pin.address !== value.toLowerCase()) {
      throw new Error(`Adopted label ${version} needs the recorded address and code hash for ${name}.`);
    }
  }
  // An entry published before the rename from `SIPABroadcaster` records the Broadcaster under the retired field.
  const { l2SipaBroadcaster } = entry as { l2SipaBroadcaster?: string };
  for (const [kind, address] of [
    ['token', entry.l2Token],
    ['broadcaster', entry.l2Broadcaster ?? l2SipaBroadcaster],
    ['claimFpc', entry.fpcBeneficiary],
  ] as const) {
    if (config.l2[kind].address !== address?.toLowerCase()) {
      throw new Error(`Adopted ${kind} address differs.`);
    }
  }
  return entry;
}

export async function addAdoptedLabels(resources: Resources, context: DesiredContext, directory: string) {
  const adopted = new Map<string, { config: AdoptedLabel; entry: Deployment; dependencies: string[] }>();
  for (const [version, config] of Object.entries(context.spec.labels)) {
    if (config.mode !== 'adopted') {
      continue;
    }
    const entry = adoptedEntry(directory, version, config);
    if (entry.chainId !== context.spec.l1.chainId) {
      throw new Error('Adopted label selects another L1 chain.');
    }
    if (version === context.spec.activeLabel) {
      for (const [name, pin] of Object.entries(context.contracts)) {
        if (name in entry && entry[name as keyof Deployment]?.toString().toLowerCase() !== pin.address.toLowerCase()) {
          throw new Error(`The active adopted label differs from environment contract ${name}.`);
        }
      }
    }
    const dependencies: string[] = [];
    const implementation = config.l1.accountImplementation;
    if (!implementation) {
      throw new Error('Adoption requires the account implementation code hash.');
    }
    const expected: Record<string, Record<string, string>> = {
      accountFactory: { implementation: implementation.address },
      accountMetadataRegistry: { NAME_REGISTRY: entry.nameRegistry },
      namePortal: { NAME_REGISTRY: entry.nameRegistry, AZTEC_REGISTRY: context.spec.l1.aztecRegistry.address },
      sipaResolver: {
        NAME_REGISTRY: entry.nameRegistry,
        SIPA_FACTORY: entry.sipaFactory,
        VERIFIER: entry.resolverProofVerifier,
      },
      portal: {
        UNDERLYING: entry.token,
        ROLLUP: config.rollup,
        ROLLUP_VERSION: entry.rollupVersion,
        FPC_FUNDER: entry.fpcFunder,
      },
    };
    for (const [name, pin] of Object.entries(config.l1)) {
      const checks = { ...pin.checks, ...expected[name] };
      dependencies.push(
        resources.add({
          declaration: {
            id: `adopted/${version}/l1/${name}`,
            kind: 'external',
            operation: 'read',
            dependencies: [],
            inputs: json({ ...pin, checks }),
          },
          observe: () => observeContract(context.client, pin.address as Address, checks, pin.codeHash as Hex),
        }),
      );
    }
    const apiKey = config.aztecNodeApiKey ? await context.secret(config.aztecNodeApiKey) : undefined;
    const node = createNodeClient({ url: config.aztecNodeUrl, apiKey: apiKey?.value() });
    const artifacts = Object.fromEntries(
      await Promise.all(
        Object.entries(config.l2).map(async ([kind, pin]) => {
          const artifact = loadContractArtifact(
            JSON.parse(
              checkedFile(directory, pin.artifact.file, pin.artifact.sha256).toString(),
            ) as NoirCompiledContract,
          );
          if ((await getContractClassFromArtifact(artifact)).id.toString() !== pin.classId) {
            throw new Error(`Adopted ${kind} artifact has another class.`);
          }
          return [kind, artifact];
        }),
      ),
    );
    dependencies.push(
      resources.add({
        declaration: {
          id: `adopted/${version}/network`,
          kind: 'external',
          operation: 'read',
          dependencies: [],
          inputs: json({ url: config.aztecNodeUrl, rollup: config.rollup, apiKey: apiKey?.identity ?? null }),
        },
        observe: async () => {
          const info = await node.getNodeInfo();
          const rollup = await context.client.readContract({
            address: context.spec.l1.aztecRegistry.address as Address,
            abi: RegistryAbi,
            functionName: 'getRollup',
            args: [BigInt(entry.rollupVersion)],
          });
          const state = {
            chainId: String(info.l1ChainId),
            rollupVersion: String(info.rollupVersion),
            registry: info.l1ContractAddresses.registryAddress.toString().toLowerCase(),
            rollup: info.l1ContractAddresses.rollupAddress.toString().toLowerCase(),
          };
          return {
            state,
            complete:
              state.chainId === entry.chainId &&
              state.rollupVersion === entry.rollupVersion &&
              state.registry === context.spec.l1.aztecRegistry.address &&
              state.rollup === config.rollup &&
              rollup.toLowerCase() === config.rollup,
            delta: json({ retain: config.rollup }),
          };
        },
      }),
    );
    dependencies.push(
      resources.add({
        declaration: {
          id: `adopted/${version}/l2`,
          kind: 'external',
          operation: 'read',
          dependencies: [...dependencies],
          inputs: json(config.l2),
        },
        observe: async () => {
          const instances = Object.fromEntries(
            await Promise.all(
              Object.entries(config.l2).map(async ([kind, pin]) => {
                const instance = await node.getContract(AztecAddress.fromStringUnsafe(pin.address));
                if (
                  !instance ||
                  instance.currentContractClassId.toString() !== pin.classId ||
                  digest(recordInstance(instance)) !== pin.instanceSha256
                ) {
                  throw new Error(`Adopted ${kind} instance changed.`);
                }
                return [kind, instance];
              }),
            ),
          );
          const token = entry.token as Address;
          const [name, symbol, decimals] = await Promise.all([
            context.client.readContract({ address: token, abi: TestERC20Abi, functionName: 'name' }),
            context.client.readContract({ address: token, abi: TestERC20Abi, functionName: 'symbol' }),
            context.client.readContract({ address: token, abi: TestERC20Abi, functionName: 'decimals' }),
          ]);
          const tuple = await predictL2Tuple(
            {
              deploymentEnv: context.spec.environment,
              version,
              chainId: entry.chainId,
              registry: context.spec.l1.aztecRegistry.address,
              rollupVersion: entry.rollupVersion,
              portal: entry.portal,
              name,
              symbol,
              decimals,
            },
            instances,
            artifacts,
          );
          const portal = new OxidePortalContract(
            getPublicClient({ l1RpcUrls: [context.rpc.value()], l1ChainId: Number(entry.chainId) }),
            entry.portal as Address,
          );
          const status = await readL2Tuple(node, portal, tuple);
          return {
            state: json({ tuple, claimFpc: recordInstance(instances.claimFpc), status }),
            complete: Object.values(status).every(Boolean),
            delta: { retain: version },
          };
        },
      }),
    );
    dependencies.push(
      resources.add({
        declaration: {
          id: `adopted/${version}/capabilities`,
          kind: 'external',
          operation: 'read',
          dependencies: [],
          inputs: json(config.capabilities),
        },
        observe: async () => {
          const recovery = config.capabilities.sipaRecovery === 'account' ? 'bytes32' : 'address';
          const abi = parseAbi([
            `function predictSIPA(address,bytes32,${recovery},uint256,bool) view returns (address)`,
          ]);
          await context.client.readContract({
            address: entry.sipaFactory as Address,
            abi,
            functionName: 'predictSIPA',
            args: [
              (entry.depositSIPAImplementation ?? entry.sipaFactory) as Address,
              `0x${'11'.repeat(32)}`,
              (recovery === 'address' ? entry.accountFactory : `0x00${'22'.repeat(31)}`) as Hex,
              1n,
              true,
            ],
          });
          return { state: json(config.capabilities), complete: true, delta: { retain: version } };
        },
      }),
    );
    dependencies.push(
      resources.add({
        declaration: {
          id: `adopted/${version}/manifest`,
          kind: 'external',
          operation: 'read',
          dependencies: [...dependencies],
          inputs: json({ snapshotSha256: config.snapshotSha256 }),
        },
        observe: async () => {
          const stored = (await readManifest(context)).doc.deployments.find(d => d.label === version);
          return {
            state: json(stored ?? null),
            complete: Boolean(stored) && digest(stored) === digest(entry),
            delta: { retain: version },
          };
        },
      }),
    );
    adopted.set(version, { config, entry, dependencies });
  }
  return adopted;
}

export function addAdoptedManifest(resources: Resources, context: DesiredContext, dependencies: string[]) {
  const id = resources.add({
    declaration: {
      id: 'environment/manifest',
      kind: 'external',
      operation: 'read',
      dependencies,
      inputs: json(context.spec.manifest),
    },
    observe: async () => {
      const stored = await readManifest(context);
      return { state: json(stored), complete: stored.etag !== null, delta: { retain: context.spec.manifest.key } };
    },
  });
  const delivery = resources.add({
    declaration: {
      id: 'environment/manifest-delivery',
      kind: 'external',
      operation: 'read',
      dependencies: [id],
      inputs: { url: context.spec.manifest.publicUrl },
    },
    observe: async () => {
      const response = await fetch(context.spec.manifest.publicUrl, {
        signal: AbortSignal.timeout(30000),
        cache: 'no-store',
      });
      if (!response.ok) {
        throw new Error(`Manifest delivery returned HTTP ${response.status}.`);
      }
      const live = await response.json();
      validateManifest(live);
      return {
        state: json(live),
        complete: digest(live) === digest((await readManifest(context)).doc),
        delta: { retain: context.spec.manifest.publicUrl },
      };
    },
  });
  return { id, delivery };
}
