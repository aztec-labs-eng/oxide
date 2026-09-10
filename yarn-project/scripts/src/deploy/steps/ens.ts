import { createEthereumChain } from '@aztec/ethereum/chain';

import { parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { DeploymentEnvState } from '@oxide/deploy-lib/deployment_env_state.js';
import { withL1PriorityFee } from '@oxide/deploy-lib/l1_fees.js';

import { type Address, type Hex, createPublicClient, createWalletClient, getAddress, http, parseAbi } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { namehash } from 'viem/ens';

import { runAsScript } from '../../lib/entrypoint.js';
import type { StepOpts } from '../cli_args.js';

/**
 * Points the deployment env's ENS name at the recorded SIPAResolver module, as the name owner (the deployer key),
 * then relies on ENSIP-10 wildcard resolution for every subname. Idempotent: a no-op once the name already resolves to the current default; re-run
 * after a module is added to move the ENS record with the default.
 *
 * `--ens-version` selects the ENS generation:
 *   v1 (default): the classic flat ENS registry / NameWrapper. `setResolver(bytes32 node, address)`
 *     keyed by the name's namehash; `--ens-registry` is the ENS registry (or the NameWrapper if wrapped).
 *   v2: the ENS v2 per-name registry (e.g. app.ens.dev on Sepolia). Names are ERC-1155 tokens, so the
 *     resolver is set with `setResolver(uint256 id, address)` keyed by the label's token id
 *     (`findTokenId(label)`); `--ens-registry` is the v2 registry that holds the name. v2 currently
 *     handles a direct child of that registry's parent (a 2LD like `<label>.eth`).
 *
 * `--ens-domain <name>` + `--ens-registry <addr>` (+ optional `--ens-version`) persist the deployment env's ENS
 * config to shared SSM on first run; thereafter they're read back from there.
 */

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
  const deploymentEnv = opts?.deploymentEnv ?? parseDeploymentEnvFlag(process.argv);
  const state = DeploymentEnvState.forDeploymentEnv(deploymentEnv);

  const domainFlag = parseStringFlag(process.argv, 'ens-domain');
  const registryFlag = parseStringFlag(process.argv, 'ens-registry');
  const versionFlag = parseStringFlag(process.argv, 'ens-version');
  if (domainFlag && registryFlag) {
    await state.writeEnsConfig(domainFlag, getAddress(registryFlag), versionFlag);
  }

  const [domain, ensRegistry, chainId, l1RpcUrl, deployerKey] = await Promise.all([
    state.ensDomain(),
    state.ensRegistry(),
    state.chainId(),
    state.l1RpcUrl(),
    state.deployerKey(),
  ]);
  const version = versionFlag ?? (await state.getEnsVersion()) ?? 'v1';
  if (version !== 'v1' && version !== 'v2') {
    throw new Error(`--ens-version must be 'v1' or 'v2', got '${version}'.`);
  }

  const chain = withL1PriorityFee(createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo);
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl), ccipRead: false });
  const owner = privateKeyToAccount(deployerKey as Hex);
  const wallet = createWalletClient({ account: owner, chain, transport: http(l1RpcUrl) });
  const registry = getAddress(ensRegistry);
  // ENS must point at the resolution module, not the registry: EIP-3668 clients call back the contract the record
  // names, and only the SIPAResolver answers `resolve`.
  //
  // The address comes from the recorded deployment-env state, not from `NameRegistry.resolver`. On a deployment env
  // that keeps a NameRegistry across generations, that pointer keeps naming the previous module on purpose, because
  // the DepositGateway deployed against it reads the pointer to admit a sweep. The state names the module clients must reach.
  const sipaResolver = (await state.getContracts())?.sipaResolver;
  if (!sipaResolver || /^0x0+$/i.test(sipaResolver)) {
    throw new Error('No sipaResolver recorded for this deployment env — run the deployment-env contracts step first.');
  }
  const target = getAddress(sipaResolver);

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

runAsScript(import.meta.url, run);
