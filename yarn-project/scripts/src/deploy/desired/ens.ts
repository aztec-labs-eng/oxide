import { type Address, type Hex, parseAbi, zeroAddress } from 'viem';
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

/**
 * Converges the environment's ENS name onto its resolution module. An EIP-3668 client takes the `sender` it calls the
 * gateway with from the contract ENS names, and the gateway answers for one module only, so a record that lags the
 * module fails every resolve with `unexpected sender` — invisible to `/health`, which answers 200 unconditionally,
 * and to the failed-resolve alarm, which excludes the `invalid_request` outcome that a rejected sender lands in.
 *
 * Declared as a binding rather than asserted at cutover because an assertion only reports the drift to whoever is
 * watching that deploy. Subnames reach the module by ENSIP-10 wildcard, so the record on the parent is the whole
 * binding.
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
  // Refused rather than skipped, and neither field is defaulted. An environment that names a domain is reached
  // through it, so leaving the record unmanaged guarantees it lags the module on the next redeploy — the failure
  // this binding exists to prevent, and one no deploy-time signal reports because the gateway stays healthy
  // throughout. A guessed registry is worse than a missing one: the canonical ENS address holds no code on a local
  // or forked chain, and a v1 call against a v2 per-name registry reads the wrong storage.
  if (!ensRegistry || !ensVersion) {
    const missing = [!ensRegistry && 'manifest.ensRegistry', !ensVersion && 'manifest.ensVersion'].filter(Boolean);
    throw new Error(
      `'${ensDomain}' has no ${missing.join(' and ')}, so the deploy cannot converge ENS onto the resolution ` +
        `module and the record drifts on the next redeploy. Name the registry holding the domain and its version ` +
        `('v1', or 'v2' for a per-name registry); the values are in ` +
        `/oxide/${context.spec.environment}/shared/{ens-registry,ens-version}.`,
    );
  }
  const version = ensVersion;
  const registry = ensRegistry as Address;
  const target = context.contracts.sipaResolver.address as Address;
  const node = namehash(ensDomain);
  const label = ensDomain.split('.')[0];
  const client = context.client;

  const readResolver = (): Promise<Address> =>
    version === 'v1'
      ? (client.readContract({
          address: registry,
          abi: ENS_V1_ABI,
          functionName: 'resolver',
          args: [node],
        }) as Promise<Address>)
      : (client.readContract({
          address: registry,
          abi: ENS_V2_ABI,
          functionName: 'getResolver',
          args: [label],
        }) as Promise<Address>);

  const readOwner = async (): Promise<Address> => {
    if (version === 'v1') {
      return (await client.readContract({
        address: registry,
        abi: ENS_V1_ABI,
        functionName: 'owner',
        args: [node],
      })) as Address;
    }
    const id = (await client.readContract({
      address: registry,
      abi: ENS_V2_ABI,
      functionName: 'findTokenId',
      args: [label],
    })) as bigint;
    return (await client.readContract({
      address: registry,
      abi: ENS_V2_ABI,
      functionName: 'ownerOf',
      args: [id],
    })) as Address;
  };

  const observe = async (): Promise<Observation> => {
    const code = await client.getCode({ address: registry });
    if (!code || code === '0x') {
      return {
        state: null,
        complete: false,
        recoveryAfter: [],
        recoveryStates: [{ resolver: zeroAddress }],
        delta: { domain: ensDomain, registry, resolver: target },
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
    declaration: {
      id: 'environment/ens/resolver',
      kind: 'l1-binding',
      operation: 'converge',
      dependencies: [...dependencies].sort(),
      inputs: { domain: ensDomain, registry, version, resolver: target },
    },
    observe,
    apply: async () => {
      const signer = await context.signer(context.spec.l1.deployer);
      const hash =
        version === 'v1'
          ? await signer.wallet.writeContract({
              address: registry,
              abi: ENS_V1_ABI,
              functionName: 'setResolver',
              args: [node, target],
              chain: signer.wallet.chain,
              account: signer.account,
            })
          : await signer.wallet.writeContract({
              address: registry,
              abi: ENS_V2_ABI,
              functionName: 'setResolver',
              args: [
                (await client.readContract({
                  address: registry,
                  abi: ENS_V2_ABI,
                  functionName: 'findTokenId',
                  args: [label],
                })) as bigint,
                target,
              ],
              chain: signer.wallet.chain,
              account: signer.account,
            });
      const receipt = await client.waitForTransactionReceipt({ hash: hash as Hex });
      if (receipt.status !== 'success') {
        throw new Error(`setResolver for ${ensDomain} reverted.`);
      }
    },
  });
}
