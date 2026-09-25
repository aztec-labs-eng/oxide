import { type Address, type Hex, type PublicClient, parseAbi } from 'viem';
import { namehash } from 'viem/ens';

import type { DesiredContext } from './context.js';
import type { Observation } from './plan.js';
import type { Resources } from './resources.js';

const ENS_V1_ABI = parseAbi([
  'function setResolver(bytes32 node, address resolver)',
  'function resolver(bytes32 node) view returns (address)',
  'function owner(bytes32 node) view returns (address)',
]);

const ENS_V2_ABI = parseAbi([
  'function findTokenId(string label) view returns (uint256)',
  'function getResolver(string label) view returns (address)',
  'function setResolver(uint256 id, address resolver)',
  'function ownerOf(uint256 id) view returns (address)',
]);

/** Where an environment's ENS name is recorded: the registry holding it and that registry's version. */
export interface EnsRecord {
  domain: string;
  registry: Address;
  version: 'v1' | 'v2';
}

/** The resolver the ENS record of `domain` names. A v2 registry holds one name per label, so it is keyed by label. */
export function readEnsResolver(client: PublicClient, record: EnsRecord): Promise<Address> {
  return record.version === 'v1'
    ? (client.readContract({
        address: record.registry,
        abi: ENS_V1_ABI,
        functionName: 'resolver',
        args: [namehash(record.domain)],
      }) as Promise<Address>)
    : (client.readContract({
        address: record.registry,
        abi: ENS_V2_ABI,
        functionName: 'getResolver',
        args: [record.domain.split('.')[0]],
      }) as Promise<Address>);
}

/**
 * Converges the environment's ENS name onto its resolution module. An EIP-3668 client takes the `sender` it calls the
 * gateway with from the contract ENS names, and the gateway answers for one module only, so a record that lags the
 * module fails every resolve with `unexpected sender` — invisible to `/health`, which answers 200 unconditionally, and
 * to the `oxide-resolver-gateway-failed-requests` alarm, which excludes the `invalid_request` outcome that a rejected
 * sender lands in.
 *
 * The record moves at cutover, after the gateway is configured for the module it names. Moving it earlier would point
 * live traffic at a module nothing serves yet, which is the same outage in the other direction. Subnames reach the
 * module by ENSIP-10 wildcard, so the record on the parent is the whole binding.
 */
export function addEnsBinding(
  resources: Resources,
  context: DesiredContext,
  dependencies: string[],
): string | undefined {
  const { ensDomain, ensRegistry, ensVersion } = context.spec.manifest;
  if (!ensDomain) {
    return undefined;
  }
  const target = context.contracts.sipaResolver.address as Address;
  const client = context.client;
  const declaration = {
    id: 'environment/ens/resolver',
    kind: 'l1-binding' as const,
    operation: 'converge' as const,
    phase: 'cutover' as const,
    dependencies: [...dependencies].sort(),
    inputs: { domain: ensDomain, registry: ensRegistry ?? null, version: ensVersion ?? null, resolver: target },
  };

  // Reported as blocked rather than thrown. An environment that names a domain is reached through it, so an
  // unmanaged record lags the module on the next redeploy — but refusing to build the graph would also stop every
  // unrelated target in the environment, and neither field can be guessed: the canonical ENS address holds no code
  // on a forked chain, and a v1 read against a v2 per-name registry reports the wrong record as correct.
  const missing = [!ensRegistry && 'manifest.ensRegistry', !ensVersion && 'manifest.ensVersion'].filter(Boolean);
  if (!ensRegistry || !ensVersion) {
    const blocked =
      `'${ensDomain}' has no ${missing.join(' and ')}, so the deploy cannot converge ENS onto the resolution ` +
      `module and the record drifts on the next redeploy. Name the registry holding the domain and its version ` +
      `('v1', or 'v2' for a per-name registry) in deployments/${context.spec.environment}.json. The registry is ` +
      `the contract the ENS app shows as holding the name.`;
    return resources.add({
      declaration,
      observe: () => Promise.resolve({ state: null, complete: false, blocked, delta: { resolver: target } }),
    });
  }

  const version = ensVersion;
  const registry = ensRegistry as Address;
  const node = namehash(ensDomain);
  const label = ensDomain.split('.')[0];

  const tokenId = (): Promise<bigint> =>
    client.readContract({
      address: registry,
      abi: ENS_V2_ABI,
      functionName: 'findTokenId',
      args: [label],
    }) as Promise<bigint>;

  const readResolver = () => readEnsResolver(client, { domain: ensDomain, registry, version });

  const readOwner = async (): Promise<Address> => {
    if (version === 'v1') {
      return (await client.readContract({
        address: registry,
        abi: ENS_V1_ABI,
        functionName: 'owner',
        args: [node],
      })) as Address;
    }
    return (await client.readContract({
      address: registry,
      abi: ENS_V2_ABI,
      functionName: 'ownerOf',
      args: [await tokenId()],
    })) as Address;
  };

  const observe = async (): Promise<Observation> => {
    const code = await client.getCode({ address: registry });
    if (!code || code === '0x') {
      // Blocked, not incomplete: nothing in this deploy creates the registry, and `setResolver` against an address
      // with no code succeeds without changing anything, so an apply would report progress and converge nothing.
      return {
        state: null,
        complete: false,
        blocked: `The ENS registry ${registry} recorded for '${ensDomain}' has no code on this chain.`,
        delta: { resolver: target },
      };
    }
    const [resolver, owner] = await Promise.all([readResolver(), readOwner()]);
    const matches = resolver.toLowerCase() === target.toLowerCase();
    const signer = context.spec.l1.deployer.address.toLowerCase();
    return {
      state: { resolver: resolver.toLowerCase(), owner: owner.toLowerCase() },
      complete: matches,
      // Named rather than attempted: the write would revert, and an environment whose name is held elsewhere needs
      // the holder to move the record, not a failed deploy.
      ...(!matches && owner.toLowerCase() !== signer
        ? {
            blocked:
              `ENS ${ensDomain} is held by ${owner}, not the deployer ${context.spec.l1.deployer.address}, so the ` +
              `record cannot be moved to ${target} here. Have the holder set it.`,
          }
        : {}),
      delta: { domain: ensDomain, registry, resolver: target },
    };
  };

  return resources.add({
    declaration,
    observe,
    apply: async () => {
      const signer = await context.signer(context.spec.l1.deployer);
      const write =
        version === 'v1'
          ? { abi: ENS_V1_ABI, args: [node, target] as const }
          : { abi: ENS_V2_ABI, args: [await tokenId(), target] as const };
      const hash = await signer.wallet.writeContract({
        address: registry,
        abi: write.abi,
        functionName: 'setResolver',
        args: write.args,
        chain: signer.wallet.chain,
        account: signer.account,
      } as never);
      const receipt = await client.waitForTransactionReceipt({ hash: hash as Hex });
      if (receipt.status !== 'success') {
        throw new Error(`setResolver for ${ensDomain} reverted.`);
      }
    },
  });
}
