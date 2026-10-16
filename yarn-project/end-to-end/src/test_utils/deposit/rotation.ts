import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import {
  AccountMetadataRegistryAbi,
  CANONICAL_ENTRY_POINT_V08,
  NamePortalAbi,
  type R1PublicKeyArg,
  type SipaDeployArgs,
  SipaIntent,
  type UserOpIntent,
  type UserRecordArg,
  buildSipaDeployAndSweepOperation,
  conditionHash,
  encodeAddAuthKey,
  encodeExecuteBatch,
  encodeSetData,
  encodeUserOpIntentData,
  encodeUserOpProofs,
  getAccountNonce,
  getUserOpHash,
  packU128LimbsToBytes32,
  predictSIPA,
  readConditionHash,
  userOpOfIntent,
} from '@oxide/l1-contracts';
import type { BroadcastL1Operation, L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';
import { computeRecipientCommitment } from '@oxide/oxide-lib/recipient_commitment.js';
import { deriveRecoveryCommitment } from '@oxide/resolver-lib/resolution.js';

import {
  type Address,
  type Hex,
  type PublicClient,
  bytesToHex,
  concat,
  encodeFunctionData,
  encodeFunctionResult,
  keccak256,
  toBytes,
} from 'viem';

/** The data slot of a passkey's encrypted wallet key on the Oxide account. */
export function walletKeySlot(credentialId: Hex): Hex {
  return keccak256(concat([toBytes('obsidion.msk.envelope.v1'), credentialId]));
}

/** A rotation's intent, its SIPA, and the user operation hash that the account's signer signs. */
export interface RotationIntent {
  sharedSecretSalt: Fr;
  newRecord: UserRecordArg;
  intent: UserOpIntent;
  deployArgs: SipaDeployArgs;
  sipa: Address;
  userOpHash: Hex;
}

/** A rotation of `owner` to `recipient`: one user operation adds `passkey` and stores its encrypted wallet key. */
export async function buildRotationIntent(
  publicClient: PublicClient,
  args: {
    sipaFactory: Address;
    implementation: Address;
    forwardingTable: Address;
    metadataRegistry: Address;
    namePortal: Address;
    rollupVersion: bigint;
    owner: Address;
    /** The owner's record before the rotation. */
    record: UserRecordArg;
    recipient: AztecAddress;
    passkey: R1PublicKeyArg;
    /** The credential ID of `passkey`, which keys its encrypted wallet key. */
    credentialId: Hex;
    encryptedWalletKey: Hex;
  },
): Promise<RotationIntent> {
  const { owner, metadataRegistry, rollupVersion } = args;
  const newRecord: UserRecordArg = { ...args.record, l2Address: args.recipient.toString() as Hex };
  const sharedSecretSalt = Fr.random();
  const readRecord = encodeFunctionData({
    abi: AccountMetadataRegistryAbi,
    functionName: 'getUserRecord',
    args: [owner],
  });
  const [nonce, preconditionHash, recipientCommitment] = await Promise.all([
    getAccountNonce(publicClient, CANONICAL_ENTRY_POINT_V08, owner),
    readConditionHash(publicClient, metadataRegistry, readRecord),
    computeRecipientCommitment(sharedSecretSalt, args.recipient),
  ]);
  const intent: UserOpIntent = {
    owner,
    nonce,
    callData: encodeExecuteBatch([
      { target: owner, value: 0n, data: encodeAddAuthKey(args.passkey, '0x' /* metadata */) },
      { target: owner, value: 0n, data: encodeSetData(walletKeySlot(args.credentialId), args.encryptedWalletKey) },
      {
        target: metadataRegistry,
        value: 0n,
        data: encodeFunctionData({
          abi: AccountMetadataRegistryAbi,
          functionName: 'setUserRecord',
          args: [owner, newRecord],
        }),
      },
      {
        target: args.namePortal,
        value: 0n,
        data: encodeFunctionData({
          abi: NamePortalAbi,
          functionName: 'notify',
          args: [owner, args.recipient.toString() as Hex, rollupVersion],
        }),
      },
    ]),
    accountGasLimits: packU128LimbsToBytes32(ROTATION_VERIFICATION_GAS, ROTATION_CALL_GAS),
    precondition: {
      target: metadataRegistry,
      data: readRecord,
      resultHash: preconditionHash,
    },
    postcondition: {
      target: metadataRegistry,
      data: readRecord,
      resultHash: conditionHash(
        encodeFunctionResult({ abi: AccountMetadataRegistryAbi, functionName: 'getUserRecord', result: newRecord }),
      ),
    },
    rollupVersion,
    recipientCommitment: bytesToHex(recipientCommitment.toBuffer()),
  };
  const deployArgs: SipaDeployArgs = {
    implementation: args.implementation,
    intentHash: keccak256(encodeUserOpIntentData(intent)),
    recoveryCommitment: deriveRecoveryCommitment(sharedSecretSalt, EthAddress.fromString(owner)).toString() as Hex,
    rollupVersion,
    resweepable: false,
    forwardingTable: args.forwardingTable,
  };
  const sipa = await predictSIPA(
    publicClient,
    args.sipaFactory,
    deployArgs.implementation,
    deployArgs.intentHash,
    deployArgs.recoveryCommitment,
    rollupVersion,
    deployArgs.resweepable,
    deployArgs.forwardingTable,
  );
  const userOpHash = await getUserOpHash(publicClient, CANONICAL_ENTRY_POINT_V08, userOpOfIntent(intent));
  return { sharedSecretSalt, newRecord, intent, deployArgs, sipa, userOpHash };
}

/** The operation that deploys and sweeps a signed rotation's SIPA. */
export function buildRotationSweep(
  rotation: RotationIntent,
  signature: Hex,
  args: {
    sipaFactory: Address;
    token: Address;
    operationExecutor: Address;
    depositSubsidy: Address;
    condition: L1OperationCondition;
  },
): BroadcastL1Operation {
  return buildSipaDeployAndSweepOperation({
    sipa: rotation.sipa,
    sipaFactory: args.sipaFactory,
    intent: SipaIntent.UserOp,
    deployArgs: rotation.deployArgs,
    sweepArgs: {
      token: args.token,
      relayer: args.operationExecutor,
      intentData: encodeUserOpIntentData(rotation.intent),
      proofs: encodeUserOpProofs(signature),
    },
    depositSubsidy: args.depositSubsidy,
    payoutToken: args.token,
    condition: args.condition,
  });
}

// The verification covers a P-256 check in Solidity, because the rollup's L1 has no P-256 precompile.
const ROTATION_VERIFICATION_GAS = 400_000n;
const ROTATION_CALL_GAS = 400_000n;
