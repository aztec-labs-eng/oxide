import { createEthereumChain } from '@aztec/ethereum/chain';

import { type Address, type Hex, createPublicClient, createWalletClient, getAddress, http, parseAbi } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { namehash } from 'viem/ens';

import { isAwsEnv, parseEnvFlag, parseStringFlag } from '../../lib/aws_env.js';
import { runAsScript } from '../../lib/entrypoint.js';
import { EnvState } from '../../lib/env_state.js';
import type { StepOpts } from '../cli_args.js';

/**
 * Points the env's ENS name at our Registry, as the name owner (the deployer key). Sets the Registry
 * as the node's resolver and relies on ENSIP-10 wildcard resolution for every subname. Idempotent:
 * a no-op once the node already resolves to our Registry.
 *
 * `--ens-domain <name>` + `--ens-registry <addr>` persist the env's ENS config to shared SSM on first
 * run; thereafter they're read back from there. The setResolver ABI matches the standard ENS registry
 * (`setResolver(bytes32 node, address resolver)`); confirm it against the v2 registry that governs the
 * target name before a real run.
 */

const ENS_REGISTRY_ABI = parseAbi([
  'function setResolver(bytes32 node, address resolver)',
  'function resolver(bytes32 node) view returns (address)',
]);

export async function run(opts?: StepOpts): Promise<void> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  if (!isAwsEnv(env)) {
    throw new Error(`ens: requires an AWS env (dev/staging), got --env ${env}.`);
  }
  const state = EnvState.forEnv(env);

  const domainFlag = parseStringFlag(process.argv, 'ens-domain');
  const registryFlag = parseStringFlag(process.argv, 'ens-registry');
  if (domainFlag && registryFlag) {
    await state.writeEnsConfig(domainFlag, getAddress(registryFlag));
  }

  const ourRegistry = await state.getRegistry();
  if (!ourRegistry) {
    throw new Error('no env Registry recorded — run the env-contracts step first.');
  }
  const [domain, ensRegistry, chainId, l1RpcUrl, deployerKey] = await Promise.all([
    state.ensDomain(),
    state.ensRegistry(),
    state.chainId(),
    state.l1RpcUrl(),
    state.deployerKey(),
  ]);

  const node = namehash(domain);
  const chain = createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo;
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl), ccipRead: false });

  const current = (await publicClient.readContract({
    address: ensRegistry as Address,
    abi: ENS_REGISTRY_ABI,
    functionName: 'resolver',
    args: [node],
  })) as Address;
  await state.setEnsNode(node);

  if (getAddress(current) === getAddress(ourRegistry)) {
    console.log(`ENS node for ${domain} already resolves to ${ourRegistry}.`);
    return;
  }

  const owner = privateKeyToAccount(deployerKey as Hex);
  const wallet = createWalletClient({ account: owner, chain, transport: http(l1RpcUrl) });
  console.error(`Setting resolver for ${domain} (node ${node}) -> ${ourRegistry} as owner ${owner.address}`);
  const hash = await wallet.writeContract({
    address: ensRegistry as Address,
    abi: ENS_REGISTRY_ABI,
    functionName: 'setResolver',
    args: [node, ourRegistry as Address],
  });
  await publicClient.waitForTransactionReceipt({ hash });
  console.error(`setResolver confirmed (${hash}).`);
}

runAsScript(import.meta.url, run);
