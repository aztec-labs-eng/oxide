import { createEthereumChain } from '@aztec/ethereum/chain';

import { deployerAccount } from '@oxide/deploy-lib/deployer_account.js';
import { type Env, parseEnvFlag } from '@oxide/deploy-lib/env.js';
import { isUnfunded } from '@oxide/deploy-lib/funding.js';
import type { Precondition } from '@oxide/deploy-lib/preconditions.js';
import { ResolverState } from '@oxide/deploy-lib/resolver_state.js';

import {
  type Address,
  type LocalAccount,
  createPublicClient,
  createWalletClient,
  getAddress,
  http,
  parseAbi,
} from 'viem';
import { namehash } from 'viem/ens';

import { runAsScript } from '../../lib/entrypoint.js';
import type { StepOpts } from '../cli_args.js';

const ENS_V1_ABI = parseAbi([
  'function setResolver(bytes32 node, address resolver)',
  'function resolver(bytes32 node) view returns (address)',
]);

const ENS_V2_ABI = parseAbi([
  'function findTokenId(string label) view returns (uint256)',
  'function getResolver(string label) view returns (address)',
  'function setResolver(uint256 id, address resolver)',
]);

export async function run(opts?: StepOpts): Promise<void> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  const state = ResolverState.forEnv(env);

  const ourRegistry = await state.getAccountRegistry();
  if (!ourRegistry) {
    throw new Error('no env AccountRegistry recorded — run the env contracts step first.');
  }
  const [domain, ensRegistry, chainId, l1RpcUrl] = await Promise.all([
    state.ensDomain(),
    state.ensRegistry(),
    state.chainId(),
    state.l1RpcUrl(),
  ]);
  const owner: LocalAccount = await deployerAccount(state);
  const version = (await state.getEnsVersion()) ?? 'v1';
  if (version !== 'v1' && version !== 'v2') {
    throw new Error(`--ens-version must be 'v1' or 'v2', got '${version}'.`);
  }

  const chain = createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo;
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl), ccipRead: false });
  const wallet = createWalletClient({ account: owner, chain, transport: http(l1RpcUrl) });
  const registry = getAddress(ensRegistry);
  const target = getAddress(ourRegistry);

  // namehash is version-agnostic; record it for clients/discovery regardless of how we set the resolver.
  await state.setEnsNode(namehash(domain));

  if (version === 'v1') {
    const current = (await publicClient.readContract({
      address: registry,
      abi: ENS_V1_ABI,
      functionName: 'resolver',
      args: [namehash(domain)],
    })) as Address;
    if (getAddress(current) === target) {
      console.log(`ENS (v1) ${domain} already resolves to ${target}.`);
      return;
    }
    console.error(`Setting v1 resolver for ${domain} -> ${target} as ${owner.address}`);
    const hash = await wallet.writeContract({
      address: registry,
      abi: ENS_V1_ABI,
      functionName: 'setResolver',
      args: [namehash(domain), target],
    });
    await publicClient.waitForTransactionReceipt({ hash });
    console.error(`setResolver confirmed (${hash}).`);
    return;
  }

  // v2: the per-name registry keys the resolver by the label's token id.
  const label = domain.split('.')[0];
  const current = (await publicClient.readContract({
    address: registry,
    abi: ENS_V2_ABI,
    functionName: 'getResolver',
    args: [label],
  })) as Address;
  if (getAddress(current) === target) {
    console.log(`ENS (v2) ${domain} already resolves to ${target}.`);
    return;
  }
  const id = (await publicClient.readContract({
    address: registry,
    abi: ENS_V2_ABI,
    functionName: 'findTokenId',
    args: [label],
  })) as bigint;
  console.error(`Setting v2 resolver for ${domain} (label '${label}', id ${id}) -> ${target} as ${owner.address}`);
  const hash = await wallet.writeContract({
    address: registry,
    abi: ENS_V2_ABI,
    functionName: 'setResolver',
    args: [id, target],
  });
  await publicClient.waitForTransactionReceipt({ hash });
  console.error(`setResolver (v2) confirmed (${hash}).`);
}

export function preconditions(opts: { env: Env }): Precondition[] {
  const state = ResolverState.forEnv(opts.env);
  return [
    {
      name: 'resolver-deployer-funded',
      producedBy: 'bootstrap:resolver',
      check: async () => {
        const address = await state.signingKeyAddress('deployer');
        if (!address) {
          return undefined;
        }
        return (await isUnfunded(await state.l1RpcUrl(), address))
          ? `resolver deployer ${address} is unfunded — it pays the ENS setResolver.`
          : undefined;
      },
    },
    {
      name: 'ens-domain-seeded',
      producedBy: 'resolver:seed',
      check: async () =>
        (await state.getEnsDomain())
          ? undefined
          : `no ENS configuration recorded — run 'oxide resolver seed --env ${opts.env}' with the ENS flags.`,
    },
  ];
}

runAsScript(import.meta.url, run);
