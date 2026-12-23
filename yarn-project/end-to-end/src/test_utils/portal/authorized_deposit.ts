// A portal that takes authorized deposits: a `DepositAuth` contract with a stub credentials contract behind tier 0, the
// portal that names this `DepositAuth`, and a `TestDepositor` that authorizes and deposits in one L1 call.
import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { deployL1Contract } from '@aztec-labs/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import {
  type DepositEvent,
  OxidePortalAbi,
  OxidePortalContract,
  RollupCheckpointLog,
  TestDepositorAbi,
  TestDepositorBytecode,
  type WriteOptions,
} from '@oxide/l1-contracts';
import { writeWithGasLimit } from '@oxide/l1-contracts/write_receipt.js';
import { DepositAuthContract } from '@oxide/noir-contracts.js/DepositAuth';
import { StubCredentialsContract } from '@oxide/noir-contracts.js/StubCredentials';
import type { AuthorizationWitness, CheckpointLogReader } from '@oxide/oxide-client/authorization_witness.js';
import { authorizationWitnessToAbi } from '@oxide/oxide-client/verified_deposit.js';
import type { DepositAuthorization, DepositAuthorizationDomain } from '@oxide/oxide-lib/authorization.js';

import type { Hex, TransactionReceipt } from 'viem';

import type { Portal } from './portal.js';
import { type PortalFactory, TX_AMOUNT_CAP } from './portal_factory.js';

/** The tier that the fixture adds. Its policy is policy 0 of the stub credentials contract. */
export const VERIFIED_TIER = 0;

/** The limit of {@link VERIFIED_TIER} at the portal: the largest amount of one authorized deposit. */
export const VERIFIED_TIER_LIMIT = 4n * TX_AMOUNT_CAP;

export interface AuthorizedDeposit {
  /** The operations and the balances of the portal and its L2 token. */
  portal: Portal;
  /** Gives a credential to its caller. No proof is checked. */
  credentials: StubCredentialsContract;
  depositAuth: DepositAuthContract;
  /** The sender, the recipient and the network of an authorization message to the portal. */
  authorizationDomain: DepositAuthorizationDomain;
  /** The depositor that authorizes a deposit and deposits in one L1 call. It holds the minted tokens. */
  testDepositor: EthAddress;
  /** The L1 reads that `computeAuthorizationWitness` needs. */
  checkpointLog: CheckpointLogReader;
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

// The portal's errors pass through `TestDepositor`. With them in the ABI, viem names the error of a revert.
const TEST_DEPOSITOR_ABI = [...TestDepositorAbi, ...OxidePortalAbi.filter(item => item.type === 'error')];

/**
 * Authorizes a deposit with `authorization` and deposits `amount` in one L1 transaction, through a `TestDepositor`.
 * The authorization must name the `TestDepositor` as its depositor, and the `TestDepositor` must hold `amount` of the
 * portal's token.
 *
 * Returns the parts of the deposit, in order. The portal sends one deposit message for each part, and the recipient
 * stores each part on L2.
 */
export async function depositThroughTestDepositor(
  portal: OxidePortalContract,
  args: {
    testDepositor: EthAddress;
    authorization: DepositAuthorization;
    witness: AuthorizationWitness;
    amount: bigint;
  },
  options: Pick<WriteOptions, 'gas'> = {},
): Promise<{ parts: DepositEvent[]; txHash: Hex; receipt: TransactionReceipt }> {
  const { testDepositor, authorization, witness, amount } = args;
  const client = portal.client;
  if (!('writeContract' in client) || !client.account) {
    throw new Error('depositThroughTestDepositor: the portal needs a wallet client with an account');
  }
  const underlying = await portal.getUnderlying();
  const result = await writeWithGasLimit(
    client,
    {
      address: testDepositor.toString(),
      abi: TEST_DEPOSITOR_ABI,
      functionName: 'authorizeAndDeposit',
      args: [
        portal.address.toString(),
        underlying.toString(),
        authorization.recipientCommitment.toString(),
        authorization.maxAmount,
        authorization.deadline,
        authorizationWitnessToAbi(witness),
        amount,
      ],
    },
    { ...options, waitForReceipt: true },
  );
  // The write waits for the receipt, so the result has it.
  const receipt = result.receipt!;
  return { parts: OxidePortalContract.parseDepositEvents(receipt, portal.address), txHash: result.txHash, receipt };
}

/**
 * Deploys a portal that takes authorized deposits, through `factory`.
 *
 * - On Aztec: the stub credentials contract, `DepositAuth` with `owner` as its owner, and tier {@link VERIFIED_TIER}
 *   with the limit {@link VERIFIED_TIER_LIMIT} at the portal.
 * - On L1: the portal that names this `DepositAuth`, and a `TestDepositor` that holds `mintAmount` of the portal's
 *   underlying token.
 */
export async function deployAuthorizedDeposit(
  factory: PortalFactory,
  { owner, mintAmount }: { owner: AztecAddress; mintAmount: bigint },
): Promise<AuthorizedDeposit> {
  const { rollupSetup } = factory;
  const { logger, wallet, deployL1ContractsValues } = rollupSetup.context;
  const { l1Client, l1ContractAddresses, rollupVersion } = deployL1ContractsValues;

  logger.info('Deploying the stub credentials contract and DepositAuth');
  const { contract: credentials } = await StubCredentialsContract.deploy(wallet).send({ from: owner });
  const { contract: depositAuth } = await DepositAuthContract.deploy(wallet, owner).send({ from: owner });
  await depositAuth.methods
    // eslint-disable-next-line camelcase
    .add_tier(VERIFIED_TIER, { credentials: credentials.address, policy_id: 0 })
    .send({ from: owner });

  const portal = await factory.deployPortal({ depositAuth: depositAuth.address });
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
    testDepositor: await deployTestDepositor(l1Client, portal.token, mintAmount),
    checkpointLog: new RollupCheckpointLog(l1Client, l1ContractAddresses.rollupAddress.toString()),
  };
}
