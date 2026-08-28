import { createEthereumChain } from '@aztec/ethereum/chain';

import { parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import {
  DeploymentEnvState,
  PLACEHOLDER_DEPOSIT_POOL,
  PLACEHOLDER_RESOLVER_OPERATOR_L2_ADDRESS,
  ccipGatewayUrl,
} from '@oxide/deploy-lib/deployment_env_state.js';
import {
  readDomainOwner,
  readLatestResolver,
  readOperatorPublicKey,
  readResolverOperator,
  transferDomainOwnership,
  updateOperatorPublicKey,
  updateResolverOperator,
} from '@oxide/l1-contracts';
import { secp256k1 } from '@oxide/resolver-lib/libsecp256k1.js';
import { Secp256k1Point } from '@oxide/resolver-lib/secp256k1_point.js';

import { type Address, type Hex, createPublicClient, createWalletClient, hexToBytes, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { deriveBn254KeyPair } from '../../lib/bn254_keys.js';
import { runAsScript } from '../../lib/entrypoint.js';
import type { StepOpts } from '../cli_args.js';

/**
 * Creates the deployment env's single resolver record, owned by the resolver-record-owner key. The record's
 * `oxidePortal` and `l2Address` are sentinel placeholders — `updateResolverOperator` only requires them
 * non-zero and never dereferences them before a version exists. Every version deploy re-points the
 * record to its real portal and L2 publishing account at cutover (another `updateResolverOperator` call);
 * the publishing account is version-scoped, so it is not known here.
 *
 * `url` is the CCIP gateway template (deployment-env-stable), `depositFeeStore` is the deployment-env-shared store, and
 * the record's BN254 key pair (A1, A2) derives from the `resolver-bn254-key` scalar. Idempotent: a no-op once a record
 * exists for the owner. The step then sets the operator's circuit key (the secp256k1 public point of
 * `resolver-circuit-key`) on the registry's latest resolution module, where circuit-era state lives; also idempotent.
 *
 * When a domain-owner multisig is configured (`--domain-owner-multisig 0x…` or the shared
 * `domain-owner-multisig` SSM param), the step then hands `AccountRegistry.domainOwner` from the hot
 * signing EOA to it. Idempotent on the current domainOwner.
 *
 * NOTE: `domainOwner` also gates `AccountRegistry.setSIPAResolver`. Until the handover runs, the resolution
 * pointer is guarded by the hot NameClaim signing key — a compromise of that key can re-point resolution at a
 * malicious module. Treat the pointer accordingly on any environment holding real funds.
 */
export async function run(opts?: StepOpts): Promise<void> {
  const deploymentEnv = opts?.deploymentEnv ?? parseDeploymentEnvFlag(process.argv);
  const state = DeploymentEnvState.forDeploymentEnv(deploymentEnv);

  const [registry, depositFeeStore] = await Promise.all([state.getAccountRegistry(), state.getDepositFeeStore()]);
  if (!registry || !depositFeeStore) {
    throw new Error(
      'no deployment-env AccountRegistry / DepositFeeStore recorded — run the deployment-env contracts step first.',
    );
  }
  const [chainId, l1RpcUrl, recordOwnerKey, circuitKey, bn254Key, serviceBase] = await Promise.all([
    state.chainId(),
    state.l1RpcUrl(),
    state.resolverRecordOwnerKey(),
    state.resolverCircuitKey(),
    state.resolverBn254Key(),
    state.resolverServiceUrl(),
  ]);

  const chain = createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo;
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl), ccipRead: false });
  const owner = privateKeyToAccount(recordOwnerKey as Hex);
  const wallet = createWalletClient({ account: owner, chain, transport: http(l1RpcUrl) });

  const existing = await readResolverOperator(publicClient, registry as Address, owner.address);
  if (existing.url && existing.url.length > 0) {
    console.log(`Resolver record for ${owner.address} already exists (url=${existing.url}).`);
  } else {
    // The registry record carries the operator's BN254 key pair (A1, A2), both from the SIPA v2 scalar; the
    // registry enforces `e(A1, g2) = e(g1, A2)` on the write.
    const url = ccipGatewayUrl(serviceBase);

    console.error(`Signing up resolver ${owner.address}: url=${url} feeStore=${depositFeeStore} (placeholder pool)`);
    await updateResolverOperator(wallet, publicClient, registry as Address, {
      ...deriveBn254KeyPair(bn254Key as Hex),
      l2Address: PLACEHOLDER_RESOLVER_OPERATOR_L2_ADDRESS as Hex,
      url,
      oxidePortal: PLACEHOLDER_DEPOSIT_POOL as Address,
      depositFeeStore: depositFeeStore as Address,
    });
    console.error('Resolver signup confirmed.');
  }

  // The circuit key lives on the resolution module, not the registry: the public point resolveWithProof binds the
  // proof's resolver key to. Idempotent on the stored key; must be re-run against any future module the registry
  // rolls to.
  const sipaResolver = await readLatestResolver(publicClient, registry as Address);
  const circuitPublicKey = Secp256k1Point.fromSec1(secp256k1.publicKeyCreate(hexToBytes(circuitKey as Hex), false));
  const storedCircuitKey = await readOperatorPublicKey(publicClient, sipaResolver, owner.address);
  const { x, y } = circuitPublicKey.toCoordinates();
  if (storedCircuitKey.x === x && storedCircuitKey.y === y) {
    console.log(`Operator circuit key already set on resolver module ${sipaResolver}.`);
  } else {
    console.error(`Setting operator circuit key on resolver module ${sipaResolver}...`);
    await updateOperatorPublicKey(wallet, publicClient, sipaResolver, { x, y });
    console.error('Operator circuit key confirmed.');
  }

  const multisig = parseStringFlag(process.argv, 'domain-owner-multisig') ?? (await state.getDomainOwnerMultisig());
  if (multisig) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(multisig)) {
      throw new Error(`domain-owner-multisig '${multisig}' is not a 20-byte 0x address.`);
    }
    const currentOwner = await readDomainOwner(publicClient, registry as Address);
    const hotOwner = privateKeyToAccount((await state.domainOwnerKey()) as Hex);
    if (currentOwner.toLowerCase() === multisig.toLowerCase()) {
      console.log(`AccountRegistry.domainOwner already at the multisig (${multisig}); skipping transfer.`);
    } else if (currentOwner.toLowerCase() !== hotOwner.address.toLowerCase()) {
      throw new Error(
        `AccountRegistry.domainOwner is ${currentOwner}, neither the hot signing EOA (${hotOwner.address}) nor the ` +
          `configured multisig (${multisig}) — refusing to guess; transfer it by hand.`,
      );
    } else {
      const hotWallet = createWalletClient({ account: hotOwner, chain, transport: http(l1RpcUrl) });
      console.error(`Transferring AccountRegistry.domainOwner ${hotOwner.address} → ${multisig}...`);
      await transferDomainOwnership(hotWallet, publicClient, registry as Address, multisig as Address);
      console.error('Domain ownership transferred.');
    }
  }
}

runAsScript(import.meta.url, run);
