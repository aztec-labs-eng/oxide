import { RegistryAbi, RollupAbi } from '@aztec-foundation/l1-artifacts';

import { TestERC20Abi, predictSIPA } from '@oxide/l1-contracts';
import { OxidePortalAbi } from '@oxide/l1-contracts/artifacts.js';
import { createNodeClient } from '@oxide/oxide-lib/aztec_node_client.js';

import { type Address, type Hex, keccak256 } from 'viem';

import { deriveClaimFpcAddress } from './claim_fpc.js';
import type { DesiredContext } from './context.js';
import { addEnvironmentContracts } from './environment_contracts.js';
import { type RollupImmutables, addL1Resources, observeContract } from './l1_resources.js';
import {
  type PredictedTuple,
  TUPLE_NODES,
  type TupleInputs,
  type TupleNode,
  applyCreate2Contract,
  predictTuple,
} from './l1_tuple.js';
import { type L2Tuple, l2TokenResourceId, predictL2Tuple } from './l2_tuple.js';
import { digest } from './plan.js';
import { Resources } from './resources.js';
import { secretField } from './secrets.js';
import { type LabelToken, type ManagedLabel, labelTokens } from './spec.js';
import { predictTeeRegistry } from './tee_registry.js';

async function adoptedPortalToken(context: DesiredContext, version: string, portal: Address): Promise<Address> {
  const code = await context.client.getCode({ address: portal });
  if (!code || code === '0x') {
    throw new Error(`Label ${version}: the existing portal ${portal} holds no code.`);
  }
  return (await context.client.readContract({
    address: portal,
    abi: OxidePortalAbi,
    functionName: 'UNDERLYING',
  })) as Address;
}

/** One token of a managed label: its tuple inputs, the tuple and the L2 token that commit to its portal. */
export interface ResolvedToken {
  name: string;
  config: LabelToken;
  /** The label's primary token: the one the services, the cutover, the runtime keys and the test funding take. */
  primary: boolean;
  inputs: TupleInputs;
  predicted: PredictedTuple;
  l2: L2Tuple;
  decimals: number;
}

/** `enclavePcr0` is the measurement of the staged enclave artifact, which fixes the label's `TeeRegistry`. */
export async function resolveLabel(
  context: DesiredContext,
  version: string,
  config: ManagedLabel,
  enclavePcr0: string,
) {
  const { spec, client } = context;
  const apiKey = config.aztecNodeApiKey ? await context.secret(config.aztecNodeApiKey) : undefined;
  const node = createNodeClient({ url: config.aztecNodeUrl, apiKey: apiKey?.value() });
  const info = await node.getNodeInfo();
  const registry = spec.l1.aztecRegistry.address as Address;
  const rollup = await client.readContract({
    address: registry,
    abi: RegistryAbi,
    functionName: 'getRollup',
    args: [BigInt(config.rollupVersion)],
  });
  if (
    String(info.l1ChainId) !== spec.l1.chainId ||
    String(info.rollupVersion) !== config.rollupVersion ||
    info.l1ContractAddresses.registryAddress.toString().toLowerCase() !== registry ||
    info.l1ContractAddresses.rollupAddress.toString().toLowerCase() !== rollup.toLowerCase()
  ) {
    throw new Error(`Label ${version}: the Aztec node, registry and desired network disagree.`);
  }
  const [inbox, outbox, feeAsset, feeAssetPortal] = await Promise.all([
    client.readContract({ address: rollup, abi: RollupAbi, functionName: 'getInbox' }),
    client.readContract({ address: rollup, abi: RollupAbi, functionName: 'getOutbox' }),
    client.readContract({ address: rollup, abi: RollupAbi, functionName: 'getFeeAsset' }),
    client.readContract({ address: rollup, abi: RollupAbi, functionName: 'getFeeAssetPortal' }),
  ]);
  const password = await context.secret(config.claimFpc.passwordHash);
  const beneficiary = await deriveClaimFpcAddress({
    ...config.claimFpc,
    passwordHash: secretField(password).toString(),
  });
  const teeRegistry = predictTeeRegistry(spec, config.rollupVersion, enclavePcr0);
  const shared: Omit<TupleInputs, 'token' | 'txAmountCap' | 'rate' | 'globalLimit' | 'depositConfig' | 'pricing'> = {
    deploymentEnv: spec.environment,
    version,
    chainId: spec.l1.chainId,
    owner: config.owner as Address,
    ...(config.postDeployOwner ? { postDeployOwner: config.postDeployOwner as Address } : {}),
    fundingToken: spec.l1.token.address as Address,
    teeRegistry: teeRegistry.address,
    priceFeed: spec.l1.priceFeed.address as Address,
    registry,
    rollup,
    rollupVersion: BigInt(config.rollupVersion),
    nameRegistry: context.contracts.nameRegistry.address as Address,
    sipaFactory: context.contracts.sipaFactory.address as Address,
    fpcBeneficiary: beneficiary as Hex,
  };
  // The spec allows existing contracts only on a label with one token, so they belong to that token.
  const existingPortal = config.existing?.portal?.address as Address | undefined;
  const existing = Object.fromEntries(
    Object.entries(config.existing ?? {}).map(([name, contract]) => [name, contract.address as Address]),
  );
  const tokens: ResolvedToken[] = [];
  for (const { name, config: tokenConfig, primary } of labelTokens(spec, config)) {
    const token = tokenConfig.token.address as Address;
    if (existingPortal) {
      const underlying = await adoptedPortalToken(context, version, existingPortal);
      if (underlying.toLowerCase() !== token) {
        throw new Error(
          `Label ${version}: the existing portal ${existingPortal} holds ${underlying}, not the declared token ${token}.`,
        );
      }
    }
    const [tokenName, symbol, decimals] = await Promise.all([
      client.readContract({ address: token, abi: TestERC20Abi, functionName: 'name' }),
      client.readContract({ address: token, abi: TestERC20Abi, functionName: 'symbol' }),
      client.readContract({ address: token, abi: TestERC20Abi, functionName: 'decimals' }),
    ]);
    const inputs: TupleInputs = {
      ...shared,
      token,
      txAmountCap: BigInt(tokenConfig.caps.txAmountCap),
      rate: BigInt(tokenConfig.caps.rate),
      globalLimit: BigInt(tokenConfig.caps.globalLimit),
      depositConfig: {
        approximateMinProfit: BigInt(tokenConfig.deposits.approximateMinProfit),
        max: BigInt(tokenConfig.deposits.max),
        minFee: BigInt(tokenConfig.deposits.minFee),
        minCreditedAmount: BigInt(tokenConfig.deposits.minCreditedAmount),
        overheadGas: BigInt(tokenConfig.deposits.overheadGas),
      },
      pricing: {
        withdrawalSubsidyStartPriceWei: BigInt(tokenConfig.pricing.withdrawalSubsidyStartPriceWei),
        refundSubsidyStartPriceWei: BigInt(tokenConfig.pricing.refundSubsidyStartPriceWei),
        maxSubsidyPerWithdrawal: BigInt(tokenConfig.pricing.maxSubsidyPerWithdrawal),
        maxSubsidyPerRefund: BigInt(tokenConfig.pricing.maxSubsidyPerRefund),
        subsidyPerProverClaim: BigInt(tokenConfig.pricing.subsidyPerProverClaim),
      },
    };
    const predicted = predictTuple(inputs, existing);
    const l2 = await predictL2Tuple({
      deploymentEnv: spec.environment,
      version,
      chainId: spec.l1.chainId,
      registry,
      rollupVersion: config.rollupVersion,
      portal: predicted.addresses.portal.toLowerCase(),
      teeRegistry: teeRegistry.address.toLowerCase(),
      name: tokenName,
      symbol,
      decimals,
      maxNoteAmount: tokenConfig.caps.txAmountCap,
    });
    tokens.push({ name, config: tokenConfig, primary, inputs, predicted, l2, decimals });
  }
  const primary = tokens.find(token => token.primary)!;
  return {
    version,
    config,
    tokens,
    primary,
    // The primary token's inputs, tuple and L2 tuple: what the parts of a label that take one portal read (the
    // services, the cutover, the runtime keys and the test funding).
    inputs: primary.inputs,
    predicted: primary.predicted,
    l2: primary.l2,
    teeRegistry,
    node,
    info,
    apiKey,
    password,
    network: { inbox, outbox, feeAsset, feeAssetPortal },
  };
}

export type ResolvedLabel = Awaited<ReturnType<typeof resolveLabel>>;

/** The rollup immutables a token's tuple reads, with the token's decimals. */
export function tokenNetwork(
  label: Pick<ResolvedLabel, 'network'>,
  token: Pick<ResolvedToken, 'decimals'>,
): RollupImmutables {
  return { ...label.network, tokenDecimals: token.decimals };
}

/**
 * Without `enclavePcr0`, the managed labels are left out, because their contracts follow from it. Each portal depends
 * on its token's `l2TokenResourceId(version, token)` resource, so the caller must add that resource for each token.
 */
export async function resolveChainResources(
  context: DesiredContext,
  enclavePcr0: string | undefined,
  resources = new Resources(),
) {
  const { spec, client } = context;
  const external: Record<string, string> = {};
  for (const [name, contract] of Object.entries({
    token: spec.l1.token,
    certManager: spec.l1.certManager,
    nitroValidator: spec.l1.nitroValidator,
    priceFeed: spec.l1.priceFeed,
    aztecRegistry: spec.l1.aztecRegistry,
    ...('mode' in spec.contracts
      ? {
          entryPoint: spec.contracts.entryPoint,
          ...(spec.contracts.resolverProofVerifier
            ? { resolverProofVerifier: spec.contracts.resolverProofVerifier }
            : {}),
        }
      : spec.contracts),
  })) {
    external[name] = resources.add({
      declaration: {
        id: `${name in context.contracts ? 'environment/contracts' : 'external'}/${name}`,
        kind: 'external',
        operation: 'read',
        dependencies: [],
        inputs: contract,
      },
      observe: async () => {
        const observed = await observeContract(
          client,
          contract.address as Address,
          {},
          contract.codeHash as Hex | undefined,
        );
        if (
          name !== 'sipaFactory' ||
          !observed.complete ||
          !Object.values(spec.labels).some(label => label.mode === 'managed')
        ) {
          return observed;
        }
        try {
          await predictSIPA(
            client,
            contract.address as Address,
            contract.address as Address,
            `0x${'11'.repeat(32)}`,
            `0x00${'22'.repeat(31)}`,
            1n,
            true,
          );
          return observed;
        } catch {
          return {
            ...observed,
            complete: false,
            blocked:
              'The shared SIPA factory does not verify the recovery-commitment API. A compatible environment contract generation is required before this label can deploy.',
          };
        }
      },
    });
  }
  const environmentBindings = await addEnvironmentContracts(resources, context, external);
  const labels = new Map<string, ResolvedLabel>();
  const networkIds = new Map<string, string>();
  const ids = new Map<string, ReturnType<typeof addL1Resources> & { teeRegistry: string }>();
  for (const [version, config] of Object.entries(spec.labels)) {
    if (config.mode !== 'managed' || !enclavePcr0) {
      continue;
    }
    const signer = await context.signer(spec.l1.deployer);
    const label = await resolveLabel(context, version, config, enclavePcr0);
    labels.set(version, label);
    const networkInputs = {
      chainId: spec.l1.chainId,
      registry: spec.l1.aztecRegistry.address,
      rollupVersion: config.rollupVersion,
      rollup: label.inputs.rollup.toLowerCase(),
      ...label.network,
    };
    const rollupId = resources.add({
      declaration: {
        id: `external/rollup/${digest(networkInputs)}`,
        kind: 'external',
        operation: 'read',
        dependencies: [external.aztecRegistry],
        inputs: networkInputs,
      },
      observe: async () => {
        const code = await client.getCode({ address: label.inputs.rollup });
        return {
          state: { ...networkInputs, codeHash: code && code !== '0x' ? keccak256(code) : null },
          complete: Boolean(code && code !== '0x'),
          delta: networkInputs,
        };
      },
    });
    const endpointId = resources.add({
      declaration: {
        id: `external/node/${version}`,
        kind: 'external',
        operation: 'read',
        dependencies: [rollupId],
        inputs: { url: config.aztecNodeUrl, apiKey: label.apiKey?.identity ?? null, rpc: context.rpc.identity },
      },
      observe: () => ({ state: networkInputs, complete: true, delta: networkInputs }),
    });
    networkIds.set(version, endpointId);
    const { teeRegistry } = label;
    // Labels with the same enclave measurement and rollup version share this resource.
    const teeRegistryId = resources.add({
      declaration: {
        id: `l1/tee-registry/${teeRegistry.address.toLowerCase()}`,
        kind: 'l1-contract',
        operation: 'converge',
        dependencies: [
          'external/create2-deployer',
          external.aztecRegistry,
          external.certManager,
          external.nitroValidator,
        ].sort(),
        inputs: {
          address: teeRegistry.address.toLowerCase(),
          immutables: teeRegistry.immutables,
          signer: signer.identity,
        },
      },
      observe: () => observeContract(client, teeRegistry.address, teeRegistry.immutables),
      apply: async () => {
        await applyCreate2Contract(
          { publicClient: client, walletClient: signer.wallet, account: signer.account.address },
          { name: 'TeeRegistry', ...teeRegistry },
        );
      },
    });
    // The environment token is read once as `external/token`; a label's other tokens are read by address.
    const tokenIds = new Map<string, string>();
    for (const token of label.tokens) {
      const address = token.inputs.token.toLowerCase() as Address;
      tokenIds.set(
        token.name,
        address === spec.l1.token.address
          ? external.token
          : resources.add({
              declaration: {
                id: `external/tokens/${address}`,
                kind: 'external',
                operation: 'read',
                dependencies: [],
                inputs: token.config.token,
              },
              observe: () => observeContract(client, address, {}, token.config.token.codeHash as Hex | undefined),
            }),
      );
    }
    const tupleIds = addL1Resources(resources, {
      version,
      tokens: label.tokens.map(token => ({
        name: token.name,
        inputs: token.inputs,
        predicted: token.predicted,
        l2Token: token.l2.token.instance.address as Hex,
        network: tokenNetwork(label, token),
        existing: label.config.existing,
        bindingWrites: label.config.bindingWrites,
        externalDependencies: tupleDependencies({
          external,
          environmentBindings,
          rollupId,
          teeRegistryId,
          tokenId: tokenIds.get(token.name)!,
          l2TokenId: l2TokenResourceId(version, token.name),
        }),
      })),
      client,
      signer: signer.identity,
      clients: () =>
        Promise.resolve({ publicClient: client, walletClient: signer.wallet, account: signer.account.address }),
      sipaFactoryId: external.sipaFactory,
      readOnlySipaFactory: 'mode' in spec.contracts && Boolean(spec.contracts.existing?.sipaFactory),
    });
    ids.set(version, { ...tupleIds, teeRegistry: teeRegistryId });
  }
  return { resources, labels, ids, networkIds, environmentBindings };
}

/**
 * The resources outside the tuple that each tuple node depends on: the environment contracts its constructor pins
 * and the bindings its execution reads. A node absent here depends on the tuple alone. `tokenId` reads the token the
 * portal holds; `external.token` is the environment token, which the FPC funder takes.
 */
export function tupleDependencies(args: {
  external: Record<string, string>;
  environmentBindings: string[];
  rollupId: string;
  teeRegistryId: string;
  tokenId: string;
  l2TokenId: string;
}): Record<TupleNode, string[]> {
  const { external, environmentBindings, rollupId, teeRegistryId, tokenId, l2TokenId } = args;
  const dependencies = Object.fromEntries(TUPLE_NODES.map(node => [node, [] as string[]])) as Record<
    TupleNode,
    string[]
  >;
  dependencies.registrationSIPAImplementation = [external.nameRegistry, ...environmentBindings];
  dependencies.updateMetadataSIPAImplementation = [external.nameRegistry, ...environmentBindings];
  dependencies.fpcFunder = [rollupId, external.token, external.priceFeed];
  dependencies.portalFactory = [teeRegistryId];
  dependencies.portal = [rollupId, tokenId, teeRegistryId, l2TokenId];
  dependencies.depositSubsidy = [external.priceFeed, external.sipaFactory];
  dependencies.withdrawalSubsidy = [external.priceFeed];
  return dependencies;
}
