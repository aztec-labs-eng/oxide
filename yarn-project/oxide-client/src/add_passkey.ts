import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import {
  type AddPasskeyIntent,
  AddPasskeySIPAAbi,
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
  readAccountMetadataRegistry,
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

/** An add-passkey intent, its SIPA, and the user operation hash that the account's signer signs. */
export interface AddPasskeySipa {
  sharedSecretSalt: Fr;
  newRecord: UserRecordArg;
  intent: AddPasskeyIntent;
  deployArgs: SipaDeployArgs;
  sipa: Address;
  userOpHash: Hex;
}

/**
 * An add-passkey SIPA of `owner`: one user operation adds the `add` passkey and points the record to `recipient`. The
 * operation writes the record to the metadata registry and notifies the name portal that `implementation` names.
 */
export async function buildAddPasskeySipa(
  publicClient: PublicClient,
  args: {
    sipaFactory: Address;
    implementation: Address;
    forwardingTable: Address;
    rollupVersion: bigint;
    owner: Address;
    /** The owner's record before the passkey addition. */
    record: UserRecordArg;
    recipient: AztecAddress;
    add: { passkey: R1PublicKeyArg; credentialId: Hex; encryptedWalletKey: Hex };
  },
): Promise<AddPasskeySipa> {
  const { owner, rollupVersion } = args;
  if (args.record.rollupVersion !== rollupVersion) {
    throw new Error(
      `The record names rollup version ${args.record.rollupVersion}, but the passkey addition names ${rollupVersion}`,
    );
  }
  if (args.recipient.isZero()) {
    throw new Error('A passkey addition needs a recipient that is not zero');
  }
  const newRecord: UserRecordArg = { ...args.record, l2Address: args.recipient.toString() as Hex };
  const sharedSecretSalt = Fr.random();
  const [nonce, recipientCommitment, sipaTargets] = await Promise.all([
    getAccountNonce(publicClient, CANONICAL_ENTRY_POINT_V08, owner),
    computeRecipientCommitment(sharedSecretSalt, args.recipient),
    readSipaTargets(publicClient, args.implementation),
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
  const [sipa, userOpHash] = await Promise.all([
    predictSIPA(
      publicClient,
      args.sipaFactory,
      deployArgs.implementation,
      deployArgs.intentHash,
      deployArgs.recoveryCommitment,
      rollupVersion,
      deployArgs.resweepable,
      deployArgs.forwardingTable,
    ),
    getUserOpHash(publicClient, CANONICAL_ENTRY_POINT_V08, buildAddPasskeyUserOp(intent, sipaTargets)),
  ]);
  return { sharedSecretSalt, newRecord, intent, deployArgs, sipa, userOpHash };
}

/** The operation that deploys and sweeps a signed add-passkey SIPA. */
export function buildAddPasskeySweep(
  addition: AddPasskeySipa,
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
    sipa: addition.sipa,
    sipaFactory: args.sipaFactory,
    intent: SipaIntent.AddPasskey,
    deployArgs: addition.deployArgs,
    sweepArgs: {
      token: args.token,
      relayer: args.operationExecutor,
      intentData: encodeAddPasskeyIntentData(addition.intent),
      proofs: encodeAddPasskeyProofs(signature),
    },
    depositSubsidy: args.depositSubsidy,
    payoutToken: args.token,
    condition: args.condition,
  });
}

/** The metadata registry that the AddPasskey SIPA `implementation` writes and the name portal that it notifies. */
async function readSipaTargets(
  publicClient: PublicClient,
  implementation: Address,
): Promise<{ metadataRegistry: Address; namePortal: Address }> {
  const [nameRegistry, namePortal] = await Promise.all([
    publicClient.readContract({ address: implementation, abi: AddPasskeySIPAAbi, functionName: 'NAME_REGISTRY' }),
    publicClient.readContract({ address: implementation, abi: AddPasskeySIPAAbi, functionName: 'NAME_PORTAL' }),
  ]);
  const metadataRegistry = await readAccountMetadataRegistry(publicClient, nameRegistry);
  return { metadataRegistry, namePortal };
}

/** The user operation that the SIPA submits for `intent`, without its signature. */
function buildAddPasskeyUserOp(
  intent: AddPasskeyIntent,
  targets: { metadataRegistry: Address; namePortal: Address },
): PackedUserOperation {
  return {
    sender: intent.owner,
    nonce: intent.nonce,
    initCode: '0x',
    callData: encodeExecuteBatch([
      { target: intent.owner, value: 0n, data: encodeAddAuthKey(intent.key, intent.metadata) },
      ...recordUpdateCalls({
        owner: intent.owner,
        metadataRegistry: targets.metadataRegistry,
        writeData: encodeSetUserRecord(intent.owner, intent.record),
        namePortal: targets.namePortal,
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

// The call gas limit is about 1.5 times the gas that a passkey addition used in a test: the add (141k), the record
// write and the name portal notification (122k).
const CALL_GAS = 400_000n;

/** The version of the passkey metadata format. */
const PASSKEY_METADATA_VERSION: Hex = '0x01';
/** The domain tag of a credential ID hash in passkey metadata. */
const CREDENTIAL_ID_TAG = stringToHex('oxide.passkey.credential-id.v1');
