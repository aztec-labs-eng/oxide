// A deposit into a verified portal. An account sends an authorization from `DepositAuth` on Aztec. The depositor that
// the authorization names authorizes the deposit on the portal on L1, with a witness from `computeAuthorizationWitness`,
// and deposits in the same transaction. See `engineering-design-docs/verified_portal.md`.
import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import type { ContractFunctionInteraction, SendInteractionOptions } from '@aztec-labs/aztec.js/contracts';
import type { Fr } from '@aztec-labs/aztec.js/fields';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { TxHash } from '@aztec-labs/stdlib/tx';

import {
  type DepositEvent,
  OxidePortalContract,
  TestDepositorAbi,
  VerifiedOxidePortalAbi,
  type WriteOptions,
} from '@oxide/l1-contracts';
import { writeWithGasLimit } from '@oxide/l1-contracts/write_receipt.js';
import type { DepositAuthorization } from '@oxide/oxide-lib/authorization.js';
import { computeRecipientCommitment } from '@oxide/oxide-lib/recipient_commitment.js';

import type { Hex, TransactionReceipt } from 'viem';

import type { AuthorizationWitness } from './authorization_witness.js';

/** The part of the `DepositAuth` bindings that this module calls. */
export interface DepositAuthHandle {
  methods: {
    authorize(
      user: AztecAddress,
      portal: EthAddress,
      depositor: EthAddress,
      salt: Fr,
      tier: number,
      held: number,
      deadline: bigint,
    ): Pick<ContractFunctionInteraction, 'send'>;
    get_limit(tier: number, portal: EthAddress): Pick<ContractFunctionInteraction, 'simulate'>;
  };
}

export interface AuthorizeArgs {
  /** The account that holds the credential. Each deposit of the authorization goes to this account. */
  user: AztecAddress;
  /** The verified portal that receives the authorization. */
  portal: EthAddress;
  /** The L1 address that deposits. */
  depositor: EthAddress;
  /** The shared secret salt of the recipient commitment. The account needs it to store each deposit. */
  salt: Fr;
  /** The tier whose limit at the portal is the largest amount of one deposit. */
  tier: number;
  /** The tier of the credential that `user` holds. */
  held: number;
  /** The time, in Unix seconds, after which the portal rejects the authorization. At most the credential's expiry. */
  deadline: bigint;
}

/**
 * Sends one authorization to `portal` and returns what the depositor gives to the portal on L1.
 *
 * `DepositAuth` does not check the sender. The wallet that sends the transaction must hold the credential note of
 * `user`. If the sender is not `user`, add `user` to `additionalScopes`.
 */
export async function authorize(
  depositAuth: DepositAuthHandle,
  args: AuthorizeArgs,
  sendOptions: SendInteractionOptions,
): Promise<{ authorization: DepositAuthorization; txHash: TxHash }> {
  const { user, portal, depositor, salt, tier, held, deadline } = args;
  // A limit cannot change after the owner sets it, so the value read here is the value in the message.
  const { result: limit } = await depositAuth.methods.get_limit(tier, portal).simulate({ from: sendOptions.from });
  const { receipt } = await depositAuth.methods
    .authorize(user, portal, depositor, salt, tier, held, deadline)
    .send(sendOptions);
  return {
    authorization: {
      depositor,
      recipientCommitment: await computeRecipientCommitment(salt, user),
      maxAmount: BigInt(limit),
      deadline,
    },
    txHash: receipt.txHash,
  };
}

/** The witness as the `MessageRootLib.Witness` argument of an L1 call. */
export function authorizationWitnessToAbi(witness: AuthorizationWitness) {
  return {
    fromOutbox: witness.fromOutbox,
    checkpointNumber: witness.checkpointNumber,
    epoch: witness.epoch,
    numCheckpointsInEpoch: witness.numCheckpointsInEpoch,
    leafIndex: witness.leafIndex,
    path: witness.path.map(sibling => sibling.toString()),
  };
}

// The portal's errors pass through `TestDepositor`. With them in the ABI, viem names the error of a revert.
const TEST_DEPOSITOR_ABI = [...TestDepositorAbi, ...VerifiedOxidePortalAbi.filter(item => item.type === 'error')];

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
