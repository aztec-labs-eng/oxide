import {
  AccountMetadataRegistryAbi,
  AccountMetadataRegistryBytecode,
  ForwardingTableAbi,
  ForwardingTableBytecode,
  NamePortalAbi,
  NamePortalBytecode,
  NameRegistryAbi,
  NameRegistryBytecode,
  OxideAccountFactoryAbi,
  OxideAccountFactoryBytecode,
  RegistrationControllerAbi,
  RegistrationControllerBytecode,
  ResolverRelationsLibAbi,
  ResolverRelationsLibBytecode,
  ResolverVerifierAbi,
  ResolverVerifierBytecode,
  ResolverVerifierLinkReferences,
  SIPAFactoryAbi,
  SIPAFactoryBytecode,
  SIPAResolverAbi,
  SIPAResolverBytecode,
  ZKTranscriptLibAbi,
  ZKTranscriptLibBytecode,
} from '@oxide/l1-contracts/artifacts.js';
import { linkBytecode } from '@oxide/l1-contracts/deploy/link_bytecode.js';

import {
  type Abi,
  type Address,
  type Hex,
  concatHex,
  encodeDeployData,
  encodeFunctionData,
  getContractAddress,
  keccak256,
  stringToHex,
  zeroAddress,
} from 'viem';

import type { DesiredContext } from './context.js';
import { observeContract } from './l1_resources.js';
import { CREATE2_DEPLOYER, CREATE2_DEPLOYER_CODE_HASH, create2Address } from './l1_tuple.js';
import type { Observation } from './plan.js';
import type { Resources } from './resources.js';
import type { DesiredEnvironment, EnvironmentContracts } from './spec.js';

export function predictEnvironment(spec: DesiredEnvironment) {
  const config = spec.contracts;
  if (!('mode' in config)) {
    throw new Error('The environment contracts are external.');
  }
  const owner = spec.l1.deployer.address as Address;
  const domainOwner = spec.registrationOwner.address;
  const nodes: Record<
    string,
    {
      address: Address;
      salt: Hex;
      initcode: Hex;
      dependencies: string[];
      immutables: Record<string, string>;
      codeHash?: Hex;
    }
  > = {};
  const add = (
    name: string,
    abi: Abi,
    bytecode: Hex,
    args: readonly unknown[],
    dependencies: string[],
    immutables: Record<string, string> = {},
  ) => {
    const salt = keccak256(stringToHex(`${spec.environment}/generations/${config.generation}/${name}`));
    const initcode = encodeDeployData({ abi, bytecode, args });
    const existing = config.existing?.[name as keyof NonNullable<typeof config.existing>];
    const address = (existing?.address ?? create2Address(salt, initcode)).toLowerCase() as Address;
    nodes[name] = {
      address,
      salt,
      initcode,
      dependencies,
      immutables,
      ...(existing ? { codeHash: existing.codeHash as Hex } : {}),
    };
    return address;
  };
  const nameRegistry = add('nameRegistry', NameRegistryAbi, NameRegistryBytecode, [owner, domainOwner], [], {
    owner,
    domainOwner,
  });
  const sipaFactory = add('sipaFactory', SIPAFactoryAbi, SIPAFactoryBytecode, [owner], [], { owner });
  const accountFactory = add('accountFactory', OxideAccountFactoryAbi, OxideAccountFactoryBytecode, [], ['entryPoint']);
  nodes.accountFactory.immutables.implementation = getContractAddress({ from: accountFactory, nonce: 1n });
  const accountMetadataRegistry = add(
    'accountMetadataRegistry',
    AccountMetadataRegistryAbi,
    AccountMetadataRegistryBytecode,
    [nameRegistry],
    ['nameRegistry'],
    { NAME_REGISTRY: nameRegistry },
  );
  const namePortal = add(
    'namePortal',
    NamePortalAbi,
    NamePortalBytecode,
    [nameRegistry, spec.l1.aztecRegistry.address],
    ['nameRegistry', 'aztecRegistry'],
    { NAME_REGISTRY: nameRegistry, AZTEC_REGISTRY: spec.l1.aztecRegistry.address },
  );
  // A generation whose spec names no verifier deploys the pinned resolver verifier, linked to its two libraries.
  let zkTranscriptLib: Address | undefined;
  let resolverProofVerifier = config.resolverProofVerifier?.address as Address | undefined;
  if (!resolverProofVerifier) {
    zkTranscriptLib = add('zkTranscriptLib', ZKTranscriptLibAbi, ZKTranscriptLibBytecode, [], []);
    const relationsLib = add('resolverRelationsLib', ResolverRelationsLibAbi, ResolverRelationsLibBytecode, [], []);
    resolverProofVerifier = add(
      'resolverProofVerifier',
      ResolverVerifierAbi,
      linkBytecode(ResolverVerifierBytecode, ResolverVerifierLinkReferences, {
        ZKTranscriptLib: zkTranscriptLib,
        RelationsLib: relationsLib,
      }),
      [],
      ['zkTranscriptLib', 'resolverRelationsLib'],
    );
  }
  const managedLabel = Object.values(spec.labels).find(label => label.mode === 'managed');
  const tableRollupVersion = managedLabel && managedLabel.mode === 'managed' ? managedLabel.rollupVersion : '0';
  const forwardingTable = add(
    'forwardingTable',
    ForwardingTableAbi,
    ForwardingTableBytecode,
    [owner, BigInt(tableRollupVersion), owner, []],
    [],
    { ROLLUP_VERSION: tableRollupVersion },
  );
  const sipaResolver = add(
    'sipaResolver',
    SIPAResolverAbi,
    SIPAResolverBytecode,
    [nameRegistry, sipaFactory, resolverProofVerifier, forwardingTable],
    ['nameRegistry', 'sipaFactory', 'resolverProofVerifier', 'forwardingTable'],
    {
      NAME_REGISTRY: nameRegistry,
      SIPA_FACTORY: sipaFactory,
      VERIFIER: resolverProofVerifier,
      FORWARDING_TABLE: forwardingTable,
    },
  );
  const registrationController = add(
    'registrationController',
    RegistrationControllerAbi,
    RegistrationControllerBytecode,
    [
      nameRegistry,
      sipaFactory,
      accountFactory,
      namePortal,
      spec.l1.token.address,
      BigInt(config.registrationMin),
      BigInt(config.registrationFee),
      domainOwner,
    ],
    ['nameRegistry', 'sipaFactory', 'accountFactory', 'namePortal', 'token'],
    {
      NAME_REGISTRY: nameRegistry,
      SIPA_FACTORY: sipaFactory,
      ACCOUNT_FACTORY: accountFactory,
      NAME_PORTAL: namePortal,
      FEE_TOKEN: spec.l1.token.address,
      REGISTRATION_MIN: config.registrationMin,
      REGISTRATION_FEE: config.registrationFee,
    },
  );
  const contracts: EnvironmentContracts = {
    nameRegistry: { address: nameRegistry },
    accountMetadataRegistry: { address: accountMetadataRegistry },
    namePortal: { address: namePortal },
    sipaResolver: { address: sipaResolver },
    forwardingTable: { address: forwardingTable },
    registrationController: { address: registrationController },
    accountFactory: { address: accountFactory },
    sipaFactory: { address: sipaFactory },
    entryPoint: config.entryPoint,
    resolverProofVerifier: config.resolverProofVerifier ?? { address: resolverProofVerifier },
    ...(zkTranscriptLib ? { zkTranscriptLib: { address: zkTranscriptLib } } : {}),
  };
  return { nodes, contracts };
}

export async function addEnvironmentContracts(
  resources: Resources,
  context: DesiredContext,
  external: Record<string, string>,
) {
  if (!('mode' in context.spec.contracts)) {
    return [];
  }
  const { nodes, contracts } = predictEnvironment(context.spec);
  const { client } = context;
  const config = context.spec.contracts;
  const signer = await context.signer(context.spec.l1.deployer);
  const proxy = resources.add({
    declaration: {
      id: 'external/create2-deployer',
      kind: 'external',
      operation: 'read',
      dependencies: [],
      inputs: { chainId: context.spec.l1.chainId, address: CREATE2_DEPLOYER, codeHash: CREATE2_DEPLOYER_CODE_HASH },
    },
    observe: () => observeContract(client, CREATE2_DEPLOYER, {}, CREATE2_DEPLOYER_CODE_HASH),
  });
  for (const name of Object.keys(nodes)) {
    external[name] = `environment/contracts/${name}`;
  }
  for (const [name, node] of Object.entries(nodes)) {
    resources.add({
      declaration: {
        id: external[name],
        kind: node.codeHash ? 'external' : 'l1-contract',
        operation: node.codeHash ? 'read' : 'converge',
        dependencies: [...(node.codeHash ? [] : [proxy]), ...node.dependencies.map(dep => external[dep])].sort(),
        inputs: {
          generation: context.spec.contracts.generation,
          address: node.address,
          salt: node.salt,
          ...(node.codeHash ? { codeHash: node.codeHash } : { initcodeHash: keccak256(node.initcode) }),
          immutables: node.immutables,
          signer: signer.identity,
        },
      },
      observe: () => observeContract(client, node.address, node.immutables, node.codeHash),
      ...(node.codeHash
        ? {}
        : {
            apply: async () => {
              const canonical = await observeContract(client, CREATE2_DEPLOYER, {}, CREATE2_DEPLOYER_CODE_HASH);
              if (!canonical.complete) {
                throw new Error('The deterministic deployer differs from its pinned runtime.');
              }
              const hash = await signer.wallet.sendTransaction({
                account: signer.account,
                chain: signer.wallet.chain,
                to: CREATE2_DEPLOYER,
                data: concatHex([node.salt, node.initcode]),
              });
              const receipt = await client.waitForTransactionReceipt({ hash });
              if (receipt.status !== 'success') {
                throw new Error(`Deployment of ${name} reverted.`);
              }
            },
          }),
    });
  }
  const registry = contracts.nameRegistry.address as Address;
  const bindings = [
    ['accountMetadataRegistry', 'updateAccountMetadataRegistry'],
    ['sipaResolver', 'updateResolver'],
    ['registrationController', 'updateRegistrationController'],
  ] as const;
  return bindings
    .map(([target, functionName]) => {
      const transition = target === 'accountMetadataRegistry' ? undefined : config.transitions?.[target];
      const readOnly = Boolean(nodes.nameRegistry.codeHash) && !transition;
      const getter = target === 'sipaResolver' ? 'resolver' : target;
      const address = contracts[target].address as Address;
      const observe = async (): Promise<Observation> => {
        const code = await client.getCode({ address: registry });
        if (!code || code === '0x') {
          return {
            state: null,
            complete: false,
            recoveryAfter: [external.nameRegistry],
            recoveryStates: [{ pointer: zeroAddress, owner: context.spec.l1.deployer.address }],
            delta: { registry, getter, address },
          };
        }
        const [pointer, owner] = await Promise.all([
          client.readContract({ address: registry, abi: NameRegistryAbi, functionName: getter }),
          client.readContract({ address: registry, abi: NameRegistryAbi, functionName: 'owner' }),
        ]);
        const matches = pointer.toLowerCase() === address;
        if (transition) {
          const old = await observeContract(client, transition.address as Address, {}, transition.codeHash as Hex);
          if (!old.complete) {
            return { ...old, blocked: 'The previous registry binding changed code.' };
          }
        }
        return {
          state: { pointer: pointer.toLowerCase(), owner: owner.toLowerCase() },
          complete: matches,
          ...(!matches &&
          (pointer.toLowerCase() !== (transition?.address ?? zeroAddress) ||
            owner.toLowerCase() !== context.spec.l1.deployer.address)
            ? { blocked: 'The registry has a conflicting pointer or owner.' }
            : {}),
          delta: { registry, getter, address },
        };
      };
      return resources.add({
        declaration: {
          id: `environment/bindings/${getter}`,
          kind: readOnly ? 'external' : 'l1-binding',
          operation: readOnly ? 'read' : 'converge',
          ...(transition ? { phase: 'cutover' as const } : {}),
          dependencies: [external.nameRegistry, external[target]].sort(),
          inputs: {
            registry,
            ...(transition ? { previous: transition } : {}),
            calldata: encodeFunctionData({ abi: NameRegistryAbi, functionName, args: [address] }),
            signer: signer.identity,
          },
        },
        observe,
        ...(readOnly
          ? {}
          : {
              apply: async () => {
                const before = await observe();
                if (before.blocked) {
                  throw new Error(before.blocked);
                }
                if (before.complete) {
                  return;
                }
                const hash = await signer.wallet.writeContract({
                  account: signer.account,
                  chain: signer.wallet.chain,
                  address: registry,
                  abi: NameRegistryAbi,
                  functionName,
                  args: [address],
                });
                if ((await client.waitForTransactionReceipt({ hash })).status !== 'success') {
                  throw new Error(`Registry binding ${getter} reverted.`);
                }
              },
            }),
      });
    })
    .filter(id => resources.byId.get(id)!.declaration.phase !== 'cutover');
}
