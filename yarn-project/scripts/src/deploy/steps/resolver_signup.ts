import { createEthereumChain } from '@aztec/ethereum/chain';

import { parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import {
  DeploymentEnvState,
  PLACEHOLDER_DEPOSIT_POOL,
  PLACEHOLDER_RESOLVER_OPERATOR_L2_ADDRESS,
  ccipGatewayUrl,
} from '@oxide/deploy-lib/deployment_env_state.js';
import { withL1PriorityFee } from '@oxide/deploy-lib/l1_fees.js';
import {
  readAccountMetadataRegistry,
  readDomainOwner,
  readResolverOperator,
  setResolverOperator,
  updateDomainOwner,
} from '@oxide/l1-contracts';
import { secp256k1 } from '@oxide/resolver-lib/libsecp256k1.js';
import { Secp256k1Point } from '@oxide/resolver-lib/secp256k1_point.js';

import {
  type Address,
  type Hex,
  type PublicClient,
  createPublicClient,
  createWalletClient,
  hexToBytes,
  http,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { runAsScript } from '../../lib/entrypoint.js';
import type { StepOpts } from '../cli_args.js';
import { planDomainOwnerHandover } from './domain_owner_handover.js';

/**
 * Creates the deployment env's single resolver-operator entry in the AccountMetadataRegistry the NameRegistry points
 * at, owned by the resolver-record-owner key. The entry's `oxidePortal` and `l2Address` are sentinel placeholders —
 * `setResolverOperator` only requires them non-zero and never dereferences them before a version exists. Every version
 * deploy re-points the entry to its real portal and L2 publishing account at cutover (another `setResolverOperator`
 * call); the publishing account is version-scoped, so it is not known here.
 *
 * `url` is the CCIP gateway template (deployment-env-stable), `depositFeeStore` is the deployment-env-shared store, and
 * `publicKey` is the resolver circuit key's public point. Idempotent: a no-op once an entry exists for the owner.
 *
 * When an external domain owner is configured (`--domain-owner 0x…` or the shared `domain-owner-multisig` SSM param),
 * the step sets `NameRegistry.domainOwner` to it, signed by the registry owner (the deployer). The registry verifies
 * ECDSA signatures from `domainOwner`, so the address must be an EOA: on prod, the wallet account-service KMS signer
 * that signs registration terms. Idempotent on the current domainOwner. An on-chain owner that is neither the hot
 * signing key nor the configured one is never moved; the step refuses and names all three.
 */
export async function run(opts?: StepOpts): Promise<void> {
  const deploymentEnv = opts?.deploymentEnv ?? parseDeploymentEnvFlag(process.argv);
  const state = DeploymentEnvState.forDeploymentEnv(deploymentEnv);

  const [nameRegistry, depositFeeStore] = await Promise.all([state.getNameRegistry(), state.getDepositFeeStore()]);
  if (!nameRegistry || !depositFeeStore) {
    throw new Error(
      'no deployment-env NameRegistry / DepositFeeStore recorded — run the deployment-env contracts step first.',
    );
  }
  const [chainId, l1RpcUrl, recordOwnerKey, circuitKey, serviceBase] = await Promise.all([
    state.chainId(),
    state.l1RpcUrl(),
    state.resolverRecordOwnerKey(),
    state.resolverCircuitKey(),
    state.resolverServiceUrl(),
  ]);

  const chain = withL1PriorityFee(createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo);
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl), ccipRead: false });
  const owner = privateKeyToAccount(recordOwnerKey as Hex);

  if (process.argv.includes('--domain-owner-multisig')) {
    throw new Error('--domain-owner-multisig is gone; pass --domain-owner <EOA> (the SSM param keeps its name).');
  }
  const configuredOwner =
    parseStringFlag(process.argv, 'domain-owner') ?? (await state.getConfiguredExternalDomainOwner());
  const currentOwner = await readDomainOwner(publicClient, nameRegistry as Address);
  console.error(`NameRegistry.domainOwner is ${currentOwner}.`);
  const handover = configuredOwner
    ? planDomainOwnerHandover({
        configured: configuredOwner,
        current: currentOwner,
        hotOwnerAddress: privateKeyToAccount((await state.domainOwnerKey()) as Hex).address,
        configuredHasCode: await hasCode(publicClient, configuredOwner as Address),
      })
    : 'noop';

  const registry = await readAccountMetadataRegistry(publicClient, nameRegistry as Address);
  const existing = await readResolverOperator(publicClient, registry, owner.address);
  if (existing.url && existing.url.length > 0) {
    console.log(`Resolver record for ${owner.address} already exists (url=${existing.url}).`);
  } else {
    // Public point of the resolver circuit key — what resolveWithProof binds the proof's resolver key to.
    const publicKey = Secp256k1Point.fromSec1(secp256k1.publicKeyCreate(hexToBytes(circuitKey as Hex), false));
    const url = ccipGatewayUrl(serviceBase);

    const wallet = createWalletClient({ account: owner, chain, transport: http(l1RpcUrl) });
    console.error(`Signing up resolver ${owner.address}: url=${url} feeStore=${depositFeeStore} (placeholder pool)`);
    await setResolverOperator(wallet, publicClient, registry, {
      publicKey: publicKey.toCoordinates(),
      l2Address: PLACEHOLDER_RESOLVER_OPERATOR_L2_ADDRESS as Hex,
      url,
      oxidePortal: PLACEHOLDER_DEPOSIT_POOL as Address,
      depositFeeStore: depositFeeStore as Address,
    });
    console.error('Resolver signup confirmed.');
  }

  if (!configuredOwner) {
    console.error(
      'No external domain owner configured (--domain-owner or the domain-owner-multisig param); the hot signing key stays domainOwner.',
    );
  } else if (handover === 'noop') {
    console.log(`NameRegistry.domainOwner already at the configured external EOA (${configuredOwner}).`);
  } else {
    // `updateDomainOwner` is NameRegistry-owner gated; the deployer owns the NameRegistry.
    const deployer = privateKeyToAccount((await state.deployerKey()) as Hex);
    const deployerWallet = createWalletClient({ account: deployer, chain, transport: http(l1RpcUrl) });
    console.error(
      `Setting NameRegistry.domainOwner ${currentOwner} → ${configuredOwner} as the registry owner ${deployer.address}...`,
    );
    await updateDomainOwner(deployerWallet, publicClient, nameRegistry as Address, configuredOwner as Address);
    console.error('Domain owner updated.');
  }
}

async function hasCode(publicClient: PublicClient, address: Address): Promise<boolean> {
  const code = await publicClient.getCode({ address });
  return code !== undefined && code !== '0x';
}

runAsScript(import.meta.url, run);
