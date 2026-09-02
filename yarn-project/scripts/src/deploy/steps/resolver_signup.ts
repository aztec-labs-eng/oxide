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

import { type Address, type Hex, createPublicClient, createWalletClient, hexToBytes, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { runAsScript } from '../../lib/entrypoint.js';
import type { StepOpts } from '../cli_args.js';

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
 * When a domain-owner multisig is configured (`--domain-owner-multisig 0x…` or the shared `domain-owner-multisig`
 * SSM param), the step then sets `NameRegistry.domainOwner` to it as the NameRegistry owner (the deployer key).
 * Idempotent on the current domainOwner.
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

  const multisig = parseStringFlag(process.argv, 'domain-owner-multisig') ?? (await state.getDomainOwnerMultisig());
  if (multisig) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(multisig)) {
      throw new Error(`domain-owner-multisig '${multisig}' is not a 20-byte 0x address.`);
    }
    const currentOwner = await readDomainOwner(publicClient, nameRegistry as Address);
    const hotOwner = privateKeyToAccount((await state.domainOwnerKey()) as Hex);
    if (currentOwner.toLowerCase() === multisig.toLowerCase()) {
      console.log(`NameRegistry.domainOwner already at the multisig (${multisig}); skipping transfer.`);
    } else if (currentOwner.toLowerCase() !== hotOwner.address.toLowerCase()) {
      throw new Error(
        `NameRegistry.domainOwner is ${currentOwner}, neither the hot signing EOA (${hotOwner.address}) nor the ` +
          `configured multisig (${multisig}) — refusing to guess; set it by hand.`,
      );
    } else {
      // `updateDomainOwner` is NameRegistry-owner gated; the deployer owns the NameRegistry.
      const deployer = privateKeyToAccount((await state.deployerKey()) as Hex);
      const deployerWallet = createWalletClient({ account: deployer, chain, transport: http(l1RpcUrl) });
      console.error(`Setting NameRegistry.domainOwner ${hotOwner.address} → ${multisig}...`);
      await updateDomainOwner(deployerWallet, publicClient, nameRegistry as Address, multisig as Address);
      console.error('Domain owner updated.');
    }
  }
}

runAsScript(import.meta.url, run);
