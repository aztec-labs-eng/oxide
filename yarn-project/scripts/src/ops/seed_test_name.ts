import { createEthereumChain } from '@aztec/ethereum/chain';
import { AztecAddress } from '@aztec/stdlib/aztec-address';

import { parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { DeploymentEnvState } from '@oxide/deploy-lib/deployment_env_state.js';
import { withL1PriorityFee } from '@oxide/deploy-lib/l1_fees.js';
import {
  type UserArg,
  buildNameClaimTypedData,
  readLatestResolver,
  readResolverOperator,
  readUserAddress,
  registerUser,
  updateRegistrationController,
} from '@oxide/l1-contracts';
import { Secp256k1Point } from '@oxide/resolver-lib/secp256k1_point.js';

import {
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  http,
  keccak256,
  parseAbi,
  toBytes,
  zeroAddress,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { namehash } from 'viem/ens';

import { runAsScript } from '../lib/entrypoint.js';

/**
 * Seeds one registered name on a deployed env, for a resolver-latency measurement that needs a real name to
 * resolve. This is a TEST-ONLY bypass, not a registration flow: the AccountRegistry only creates records
 * through its `registrationController`, which production drives via a funded registration SIPA — this
 * script briefly re-blesses the deployer EOA as a stand-in controller (the same trick the resolution e2e
 * uses), registers the name directly, then restores the real registration controller. Requires deploy-role
 * secret access (`portal-deployer-key`, `domain-owner-key`).
 *
 *   ops:seed-test-name --deployment-env dev --alias oxide-latency-probe
 *   ops:seed-test-name --deployment-env dev --restore-only   (recovery: a prior run died mid-flight)
 *
 * Idempotent: a re-run skips registration when the name already resolves, and always restores the real
 * controller on the way out (even on failure).
 */

// Deterministic user public key and L2 address, reused from the resolution e2e fixtures
// (`end-to-end/src/test_utils/name_resolution.ts`) so repeated runs resolve the same record.
const USER_PUBLIC_KEY = new Secp256k1Point(
  0x88e2ddeb04657dbd0edadf9c1f98da3b3895faa1f00527934dd35d17542ffe9bn,
  0x1e7640d7737e24e36d208effb77e86affe670a9a497aa7fb52bf4e687a17fff4n,
);
const ROLLUP_VERSION = 7n;

const RESOLVE_ABI = parseAbi(['function resolve(bytes name, bytes data) view returns (bytes)']);
const ADDR_RESOLVER_ABI = parseAbi(['function addr(bytes32 node) view returns (address)']);

export async function run(): Promise<void> {
  const deploymentEnv = parseDeploymentEnvFlag(process.argv);
  const alias = parseStringFlag(process.argv, 'alias');
  const restoreOnly = process.argv.includes('--restore-only');
  if (!restoreOnly && !alias) {
    throw new Error('usage: ops:seed-test-name --deployment-env <env> --alias <alias> [--restore-only]');
  }

  const state = DeploymentEnvState.forDeploymentEnv(deploymentEnv);
  const contracts = await state.getContracts();
  if (!contracts) {
    throw new Error('no deployment-env contracts recorded — run the deployment-env deploy first.');
  }
  if (!contracts.registrationController) {
    throw new Error(
      'no registrationController recorded on this deployment env — nothing to restore to. Re-deploy the ' +
        'deployment-env L1 step first.',
    );
  }
  const registry = contracts.accountRegistry as Address;
  const realController = contracts.registrationController as Address;

  const [ensDomain, chainId, l1RpcUrl, deployerKey, domainOwnerKey, resolverRecordOwnerKey] = await Promise.all([
    state.ensDomain(),
    state.chainId(),
    state.l1RpcUrl(),
    state.deployerKey(),
    state.domainOwnerKey(),
    state.resolverRecordOwnerKey(),
  ]);
  // Test-only stand-in resolver operator. `resolver_signup.ts` creates the deployment env's single
  // ResolverOperator record, keyed by the resolver-record-owner key's address — reuse it here so the
  // measurement's resolve request has a real, gateway-serving operator behind the name.
  const resolverOperator = privateKeyToAccount(resolverRecordOwnerKey as Hex).address;

  const chain = withL1PriorityFee(createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo);
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl), ccipRead: false });
  const deployer = privateKeyToAccount(deployerKey as Hex);
  const domainOwner = privateKeyToAccount(domainOwnerKey as Hex);
  const deployerWallet = createWalletClient({ account: deployer, chain, transport: http(l1RpcUrl) });

  // The registry's `Ownable` owner is the deployment-env deployer (see `deployment_env_l1.ts`), so
  // `updateRegistrationController` is signed with the same key already loaded above. Assert this holds
  // rather than silently registering with the wrong signer.
  const owner = (await publicClient.readContract({
    address: registry,
    abi: parseAbi(['function owner() view returns (address)']),
    functionName: 'owner',
  })) as Address;
  if (owner.toLowerCase() !== deployer.address.toLowerCase()) {
    throw new Error(
      `registry owner (${owner}) is not the deployer key (${deployer.address}) — this script assumes the ` +
        `deployment-env deployer key is also the registry's Ownable owner.`,
    );
  }

  if (restoreOnly) {
    await restoreController(deployerWallet, publicClient, registry, realController);
    console.log(`Restored registrationController to ${realController}.`);
    return;
  }

  const name = `${alias}.${ensDomain}`;
  const nameHash = namehash(name);
  const existing = await readUserAddress(publicClient, registry, nameHash);
  if (existing !== zeroAddress) {
    console.log(`'${name}' is already registered to ${existing} — skipping registration.`);
    await printResolveInfo(publicClient, registry, nameHash, resolverOperator);
    return;
  }

  // A fresh, deterministic user address derived from the alias, so re-running with the same alias always
  // targets the same record (idempotent) without persisting a key anywhere.
  const userAddress = privateKeyToAccount(keccak256(toBytes(`oxide:seed-test-name:${alias}`))).address;

  try {
    // Bless the deployer as the stand-in registration controller — mirrors
    // `registerResolverOperatorAndUser` in the resolution e2e fixtures.
    await updateRegistrationController(deployerWallet, publicClient, registry, deployer.address);

    const userRecord: UserArg = {
      nameHash,
      l2Address: AztecAddress.fromBigIntUnsafe(
        0x0ead00000000000000000000000000000000000000000000000000000000bee0n,
      ).toString() as Hex,
      rollupVersion: ROLLUP_VERSION,
      publicKey: USER_PUBLIC_KEY.toCoordinates(),
      resolverOperator,
      resolver: zeroAddress, // ignored: registration stamps the registry's latest module
    };
    const deadline = (await publicClient.getBlock()).timestamp + 1_000n;
    const domainNonce = BigInt(Date.now());
    const domainAuth = {
      nonce: domainNonce,
      deadline,
      signature: await domainOwner.signTypedData(
        buildNameClaimTypedData({
          chainId: Number(chainId),
          accountRegistry: registry,
          nameHash,
          userAddress,
          nonce: domainNonce,
          deadline,
        }),
      ),
    };

    console.error(`Registering '${name}' (owner ${userAddress}) via stand-in controller ${deployer.address}...`);
    await registerUser(deployerWallet, publicClient, registry, userAddress, userRecord, domainAuth);
    console.error('Registration confirmed.');
  } finally {
    // Always restore the real registration controller, even on a partial failure above — the stand-in
    // bless must never outlive this script.
    await restoreController(deployerWallet, publicClient, registry, realController);
  }

  console.log(`nameHash=${nameHash}`);
  console.log(`userAddress=${userAddress}`);
  await printResolveInfo(publicClient, registry, nameHash, resolverOperator);
}

/** Restore the registry's real registration controller, skipping the write if it is already restored. */
async function restoreController(
  deployerWallet: WalletClient,
  publicClient: PublicClient,
  registry: Address,
  realController: Address,
): Promise<void> {
  const current = (await publicClient.readContract({
    address: registry,
    abi: parseAbi(['function registrationController() view returns (address)']),
    functionName: 'registrationController',
  })) as Address;
  if (current.toLowerCase() === realController.toLowerCase()) {
    return;
  }
  await updateRegistrationController(deployerWallet, publicClient, registry, realController);
}

/** Print the ready-to-use CCIP resolve request the measurement harness sends: `sender` is the registry's
 *  latest resolver module, `data` is the EIP-3668 `resolve(bytes,bytes)` calldata wrapping `addr(nameHash)`,
 *  matching what the gateway's `decodeNameHash` expects. */
async function printResolveInfo(
  publicClient: PublicClient,
  registry: Address,
  nameHash: Hex,
  resolverOperator: Address,
): Promise<void> {
  const sender = await readLatestResolver(publicClient, registry);
  const innerCalldata = encodeFunctionData({ abi: ADDR_RESOLVER_ABI, functionName: 'addr', args: [nameHash] });
  const resolveCalldata = encodeFunctionData({
    abi: RESOLVE_ABI,
    functionName: 'resolve',
    args: ['0x' as Hex, innerCalldata],
  });
  console.log(`resolve sender=${sender}`);
  console.log(`resolve data=${resolveCalldata}`);

  const record = await readResolverOperator(publicClient, registry, resolverOperator);
  if (record.url) {
    console.log(`gateway url=${record.url}`);
  }
}

runAsScript(import.meta.url, run);
