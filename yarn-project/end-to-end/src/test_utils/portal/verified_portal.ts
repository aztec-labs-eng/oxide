// A verified portal next to a base portal of the same version. The two portals share the TeeRegistry, the refund
// verifiers, the underlying token and the registered TEE signer of the version. The verified portal has its own L2
// token, a `DepositAuth` contract with a stub credentials contract behind tier 0, and a `TestDepositor`.
import { RollupAbi } from '@aztec-foundation/l1-artifacts/RollupAbi';
import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { deployL1Contract } from '@aztec-labs/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import { TestDepositorAbi, TestDepositorBytecode } from '@oxide/l1-contracts';
import { DepositAuthContract } from '@oxide/noir-contracts.js/DepositAuth';
import { StubCredentialsContract } from '@oxide/noir-contracts.js/StubCredentials';
import type { CheckpointLogReader } from '@oxide/oxide-client/authorization_witness.js';
import type { DepositAuthorizationDomain } from '@oxide/oxide-lib/authorization.js';

import { getContract } from 'viem';

import type { RollupRoot } from '../rollup/rollup_setup.js';
import type { Portal } from './portal.js';
import { type PortalFactory, TX_AMOUNT_CAP } from './portal_factory.js';

/** The tier that the fixture adds. Its policy is policy 0 of the stub credentials contract. */
export const VERIFIED_TIER = 0;

/** The limit of {@link VERIFIED_TIER} at the verified portal: the largest amount of one deposit. */
export const VERIFIED_TIER_LIMIT = 4n * TX_AMOUNT_CAP;

export interface VerifiedPortal {
  /** The operations and the balances of the verified portal and its L2 token. */
  portal: Portal;
  /** Gives a credential to its caller. No proof is checked. */
  credentials: StubCredentialsContract;
  depositAuth: DepositAuthContract;
  /** The sender, the recipient and the network of an authorization message to the verified portal. */
  authorizationDomain: DepositAuthorizationDomain;
  /** The depositor that authorizes a deposit and deposits in one L1 call. It holds the minted tokens. */
  testDepositor: EthAddress;
  /** The L1 reads that `computeAuthorizationWitness` needs. */
  checkpointLog: CheckpointLogReader;
}

/** The checkpoint log of the rollup, read from L1. */
function checkpointLogReader(root: RollupRoot): CheckpointLogReader {
  const { l1Client, l1ContractAddresses } = root.context.deployL1ContractsValues;
  // The `RollupContract` wrapper of `@aztec-labs/ethereum` drops `outHash` from a checkpoint, so read the contract.
  const rollup = getContract({
    address: l1ContractAddresses.rollupAddress.toString(),
    abi: RollupAbi,
    client: l1Client,
  });
  return {
    getProvenCheckpointNumber: () => rollup.read.getProvenCheckpointNumber(),
    getPendingCheckpointNumber: () => rollup.read.getPendingCheckpointNumber(),
    getCheckpointOutHash: async checkpointNumber =>
      Fr.fromHexString((await rollup.read.getCheckpoint([checkpointNumber])).outHash),
  };
}

/** Deploys a `TestDepositor` and mints `mintAmount` of `token` to it. */
export async function deployTestDepositor(
  l1Client: ExtendedViemWalletClient,
  token: Portal['token'],
  mintAmount: bigint,
): Promise<EthAddress> {
  const { address } = await deployL1Contract(l1Client, TestDepositorAbi, TestDepositorBytecode, []);
  await l1Client.waitForTransactionReceipt({ hash: await token.write.mint([address.toString(), mintAmount]) });
  return address;
}

/**
 * Deploys a verified portal into the version of `base`, a portal that `factory` deployed.
 *
 * - On Aztec: the stub credentials contract, `DepositAuth` with `owner` as its owner, and tier {@link VERIFIED_TIER}
 *   with the limit {@link VERIFIED_TIER_LIMIT} at the portal.
 * - On L1: the portal for the underlying token of `base`, and a `TestDepositor` that holds `mintAmount` of that token.
 */
export async function deployVerifiedPortal(
  factory: PortalFactory,
  base: Portal,
  { owner, mintAmount }: { owner: AztecAddress; mintAmount: bigint },
): Promise<VerifiedPortal> {
  const { rollupSetup } = factory;
  const { logger, wallet, deployL1ContractsValues } = rollupSetup.context;
  const { l1Client, rollupVersion } = deployL1ContractsValues;

  logger.info('Deploying the stub credentials contract and DepositAuth');
  const { contract: credentials } = await StubCredentialsContract.deploy(wallet).send({ from: owner });
  const { contract: depositAuth } = await DepositAuthContract.deploy(wallet, owner).send({ from: owner });
  // eslint-disable-next-line camelcase
  await depositAuth.methods.add_tier({ credentials: credentials.address, policy_id: 0 }).send({ from: owner });

  const portal = await factory.deployVerifiedPortal(base, { depositAuth: depositAuth.address, owner });
  const l1Portal = portal.portal.address;
  await depositAuth.methods.set_limit(VERIFIED_TIER, l1Portal, VERIFIED_TIER_LIMIT).send({ from: owner });

  return {
    portal,
    credentials,
    depositAuth,
    authorizationDomain: {
      depositAuth: depositAuth.address,
      l1Portal,
      l1ChainId: BigInt(l1Client.chain.id),
      rollupVersion: BigInt(rollupVersion),
    },
    testDepositor: await deployTestDepositor(l1Client, base.token, mintAmount),
    checkpointLog: checkpointLogReader(rollupSetup),
  };
}
