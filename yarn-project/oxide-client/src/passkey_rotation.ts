import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import {
  type AddPasskeyIntent,
  CANONICAL_ENTRY_POINT_V08,
  type PackedUserOperation,
  type R1PublicKeyArg,
  type SipaDeployArgs,
  SipaIntent,
  type UserRecordArg,
  buildSipaDeployAndSweepOperation,
  encodeAddAuthKey,
  encodeAddPasskeyIntentData,
  encodeAddPasskeyProofs,
  encodeExecuteBatch,
  encodeSetUserRecord,
  getAccountNonce,
  getAuthKeys,
  getUserOpHash,
  packU128LimbsToBytes32,
  predictSIPA,
} from '@oxide/l1-contracts';
import type { BroadcastL1Operation, L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';
import { computeRecipientCommitment } from '@oxide/oxide-lib/recipient_commitment.js';
import { deriveRecoveryCommitment } from '@oxide/oxide-lib/sipa_recovery.js';

import { type Address, type Hex, type PublicClient, bytesToHex, concat, keccak256, stringToHex } from 'viem';

import { USER_OP_VERIFICATION_GAS, recordUpdateCalls } from './record_update.js';

/**
 * A passkey's auth key metadata: version (1 byte) ‖ keccak256(tag ‖ credential ID) ‖ encrypted wallet key. The
 * account's original passkey has empty metadata.
 */
export function passkeyMetadata(credentialId: Hex, encryptedWalletKey: Hex): Hex {
  return concat([metadataPrefix(credentialId), encryptedWalletKey]);
}

/**
 * The auth key of `owner` whose metadata names `credentialId`, or undefined when none does. A key removal can move the
 * key to another index, so read the index again before each signature.
 */
export async function findPasskey(
  publicClient: PublicClient,
  owner: Address,
  credentialId: Hex,
): Promise<{ index: bigint; passkey: R1PublicKeyArg; encryptedWalletKey: Hex } | undefined> {
  const prefix = metadataPrefix(credentialId);
  const authKeys = await getAuthKeys(publicClient, owner);
  const index = authKeys.findIndex(({ metadata }) => metadata.toLowerCase().startsWith(prefix));
  if (index < 0) {
    return undefined;
  }
  const { key, metadata } = authKeys[index];
  return { index: BigInt(index), passkey: key, encryptedWalletKey: `0x${metadata.slice(prefix.length)}` };
}

/** A rotation's intent, its SIPA, and the user operation hash that the account's signer signs. */
export interface RotationIntent {
  sharedSecretSalt: Fr;
  newRecord: UserRecordArg;
  intent: AddPasskeyIntent;
  deployArgs: SipaDeployArgs;
  sipa: Address;
  userOpHash: Hex;
}

/** A rotation of `owner` to `recipient`: one user operation adds the `add` passkey and points the record to `recipient`. */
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
    add: { passkey: R1PublicKeyArg; credentialId: Hex; encryptedWalletKey: Hex };
  },
): Promise<RotationIntent> {
  const { owner, rollupVersion } = args;
  const newRecord: UserRecordArg = { ...args.record, l2Address: args.recipient.toString() as Hex };
  const sharedSecretSalt = Fr.random();
  const [nonce, recipientCommitment] = await Promise.all([
    getAccountNonce(publicClient, CANONICAL_ENTRY_POINT_V08, owner),
    computeRecipientCommitment(sharedSecretSalt, args.recipient),
  ]);
  const intent: AddPasskeyIntent = {
    rollupVersion,
    recipientCommitment: bytesToHex(recipientCommitment.toBuffer()),
    owner,
    nonce,
    accountGasLimits: packU128LimbsToBytes32(USER_OP_VERIFICATION_GAS, CALL_GAS),
    record: newRecord,
    namePortalRecipient: args.recipient.toString() as Hex,
    key: args.add.passkey,
    metadata: passkeyMetadata(args.add.credentialId, args.add.encryptedWalletKey),
  };
  const deployArgs: SipaDeployArgs = {
    implementation: args.implementation,
    intentHash: keccak256(encodeAddPasskeyIntentData(intent)),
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
  const userOpHash = await getUserOpHash(publicClient, CANONICAL_ENTRY_POINT_V08, userOpOf(intent, args));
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
    intent: SipaIntent.AddPasskey,
    deployArgs: rotation.deployArgs,
    sweepArgs: {
      token: args.token,
      relayer: args.operationExecutor,
      intentData: encodeAddPasskeyIntentData(rotation.intent),
      proofs: encodeAddPasskeyProofs(signature),
    },
    depositSubsidy: args.depositSubsidy,
    payoutToken: args.token,
    condition: args.condition,
  });
}

/** The user operation that the SIPA submits for `intent`, without its signature. */
function userOpOf(
  intent: AddPasskeyIntent,
  args: { metadataRegistry: Address; namePortal: Address },
): PackedUserOperation {
  return {
    sender: intent.owner,
    nonce: intent.nonce,
    initCode: '0x',
    callData: encodeExecuteBatch([
      { target: intent.owner, value: 0n, data: encodeAddAuthKey(intent.key, intent.metadata) },
      ...recordUpdateCalls({
        owner: intent.owner,
        metadataRegistry: args.metadataRegistry,
        writeData: encodeSetUserRecord(intent.owner, intent.record),
        namePortal: args.namePortal,
        namePortalRecipient: intent.namePortalRecipient,
        rollupVersion: intent.rollupVersion,
      }),
    ]),
    accountGasLimits: intent.accountGasLimits,
    preVerificationGas: 0n,
    gasFees: `0x${'00'.repeat(32)}`,
    paymasterAndData: '0x',
    signature: '0x',
  };
}

/** The metadata version and the credential ID hash, which start a passkey's metadata. */
function metadataPrefix(credentialId: Hex): Hex {
  return concat([PASSKEY_METADATA_VERSION, keccak256(concat([CREDENTIAL_ID_TAG, credentialId]))]);
}

// The call gas limit is about 1.5 times the gas that a rotation used in a test: the add (141k), the record write and
// the name portal notification (122k).
const CALL_GAS = 400_000n;

/** The version of the passkey metadata format. */
const PASSKEY_METADATA_VERSION: Hex = '0x01';
/** The domain tag of a credential ID hash in passkey metadata. */
const CREDENTIAL_ID_TAG = stringToHex('oxide.passkey.credential-id.v1');
