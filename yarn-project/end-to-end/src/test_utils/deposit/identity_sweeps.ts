import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import {
  CANONICAL_ENTRY_POINT_V08,
  EMPTY_SIGNED_TERMS,
  type R1PublicKeyArg,
  type SipaDeployArgs,
  SipaIntent,
  type UserRecordArg,
  accountPersonalSignHash,
  buildR1InstallUserOp,
  buildSipaDeployAndSweepOperation,
  claimName,
  deployAccount,
  encodeMetadataUpdateIntentData,
  encodeMetadataUpdateProofs,
  encodeRegistrationIntentData,
  encodeRegistrationProofs,
  encodeRegistrationRecord,
  getAccountNonce,
  getUserOpHash,
  metadataUpdateDigest,
  oxideAccountPersonalSignDigest,
  predictAccountAddressLocally,
  predictSIPA,
  signDomainAuth,
  updateRegistrationController,
} from '@oxide/l1-contracts';
import { type BroadcastL1Operation, L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';
import { computeRecipientCommitment } from '@oxide/oxide-lib/recipient_commitment.js';
import { deriveRecoveryCommitment } from '@oxide/resolver-lib/resolution.js';

import {
  type Address,
  type Hex,
  type PublicClient,
  bytesToHex,
  encodeAbiParameters,
  keccak256,
  toBytes,
  zeroHash,
} from 'viem';
import { type PrivateKeyAccount, generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import { hashToScalar, privateR1KeyToPublicKey } from '../../utils.js';

/** The registry only accepts on-curve public keys, and no suite resolves these names, so a record carries the
 * secp256k1 generator. */
export const SECP256K1_G = {
  x: 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
  y: 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n,
};
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

/** Hands out the NameRegistry's domain nonces. A nonce is spent registry-wide, so every claim takes the next one. */
export class DomainNonces {
  private next = 1n;

  take(): bigint {
    return this.next++;
  }
}

/** The registry contracts that a registration or a metadata update settles through. */
export interface IdentityContracts {
  nameRegistry: Address;
  accountMetadataRegistry: Address;
  sipaFactory: Address;
  accountFactory: Address;
}

/** Everything a payer settles before funding a registration SIPA, and the sweep that the relayer runs. */
export interface RegistrationFixture {
  bootstrap: PrivateKeyAccount;
  /** The bootstrap key's 4337 account: the record's `owner` and the account the sweep deploys. */
  owner: Address;
  /** The P-256 key the sweep installs on that account. */
  r1Key: R1PublicKeyArg;
  nameHash: Hex;
  intentData: Hex;
  intentHash: Hex;
  proofs: Hex;
  sipa: Address;
  sharedSecretSalt: Fr;
  operation: BroadcastL1Operation;
}

/**
 * Builds a registration: the identity record (owner, name, metadata record), the authorizations that the sweep
 * reveals, the SIPA address that all of it commits to, and the sweep through `depositSubsidy`.
 */
export async function prepareRegistrationSipa(
  publicClient: PublicClient,
  args: {
    chainId: number;
    contracts: IdentityContracts;
    domainOwner: PrivateKeyAccount;
    nonce: bigint;
    /** The blessed RegistrationSIPA implementation. */
    implementation: Address;
    /** The table that the implementation is blessed for, and that lists `token`. */
    forwardingTable: Address;
    resolverOperator: Address;
    depositSubsidy: Address;
    operationExecutor: Address;
    token: Address;
    recoveryCommitment: Fr;
    rollupVersion: bigint;
    /** The L2 account that the record names and that the deposit's remainder bridges to. */
    recipient: AztecAddress;
    name: string;
    /** The whole fee the controller charges. */
    fee: bigint;
    beneficiary: Address;
    /** The L2 recipient of the name relay, or none. */
    namePortalRecipient?: Hex;
  },
): Promise<RegistrationFixture> {
  const { contracts, rollupVersion } = args;
  const bootstrap = privateKeyToAccount(generatePrivateKey());
  const owner = predictAccountAddressLocally(contracts.accountFactory, bootstrap.address);
  const nameHash = keccak256(toBytes(args.name));
  const record: UserRecordArg = {
    l2Address: args.recipient.toString() as Hex,
    rollupVersion,
    publicKey: SECP256K1_G,
    resolverOperator: args.resolverOperator,
  };

  // The remainder of the deposit bridges to this L2 recipient, exactly as a plain deposit's does.
  const sharedSecretSalt = Fr.random();
  const recipientCommitment = bytesToHex(
    (await computeRecipientCommitment(sharedSecretSalt, args.recipient)).toBuffer(),
  );
  const intentData = encodeRegistrationIntentData({
    owner,
    nameHash,
    record,
    fee: args.fee,
    beneficiary: args.beneficiary,
    recipientCommitment,
    namePortalRecipient: args.namePortalRecipient ?? zeroHash,
  });
  const intentHash = keccak256(intentData);

  // The address the payer funds, which the consent below names.
  const sipa = await predictSIPA(
    publicClient,
    contracts.sipaFactory,
    args.implementation,
    intentHash,
    args.recoveryCommitment.toString() as Hex,
    rollupVersion,
    false,
    args.forwardingTable,
  );

  // Consent covers the record slice, bound to this chain, this metadata registry, and the settling address. One
  // signature authorizes one address. The owner account validates it through ERC-1271, so the bootstrap key signs
  // the account's ERC-7739 PersonalSign wrapper of the digest.
  const recordData = encodeRegistrationRecord(owner, nameHash, record);
  const consentDigest = keccak256(
    encodeAbiParameters(
      [{ type: 'bytes' }, { type: 'uint256' }, { type: 'address' }, { type: 'address' }],
      [recordData, BigInt(args.chainId), contracts.accountMetadataRegistry, sipa],
    ),
  );
  const consentSig = await bootstrap.sign({ hash: accountPersonalSignHash(owner, args.chainId, consentDigest) });

  const deadline = (await publicClient.getBlock()).timestamp + 3_600n;
  const domainAuth = await signDomainAuth(args.domainOwner, {
    chainId: args.chainId,
    nameRegistry: contracts.nameRegistry,
    nameHash,
    userAddress: owner,
    nonce: args.nonce,
    deadline,
  });

  // The r1 install: the controller rebuilds this exact UserOp at sweep time, so the bootstrap key signs its hash.
  const r1Key = privateR1KeyToPublicKey(hashToScalar(`r1:${args.name}`, P256_N));
  const installOp = buildR1InstallUserOp(
    owner,
    await getAccountNonce(publicClient, CANONICAL_ENTRY_POINT_V08, owner),
    r1Key,
    '0x',
  );
  const r1Install = {
    ...r1Key,
    metadata: '0x' as Hex,
    signature: await bootstrap.sign({
      hash: await getUserOpHash(publicClient, CANONICAL_ENTRY_POINT_V08, installOp),
    }),
  };

  const proofs = encodeRegistrationProofs({
    consentSig,
    bootstrap: bootstrap.address,
    domainAuth,
    signedTerms: EMPTY_SIGNED_TERMS,
    r1Install,
  });

  const operation = buildSipaDeployAndSweepOperation({
    sipa,
    sipaFactory: contracts.sipaFactory,
    intent: SipaIntent.Registration,
    deployArgs: {
      implementation: args.implementation,
      intentHash,
      recoveryCommitment: args.recoveryCommitment.toString() as Hex,
      rollupVersion,
      resweepable: false,
      forwardingTable: args.forwardingTable,
    },
    sweepArgs: { token: args.token, relayer: args.operationExecutor, intentData, proofs },
    depositSubsidy: args.depositSubsidy,
    payoutToken: args.token,
    condition: L1OperationCondition.immediate(),
  });

  return { bootstrap, owner, r1Key, nameHash, intentData, intentHash, proofs, sipa, sharedSecretSalt, operation };
}

/** A metadata update's intent, its SIPA, and the owner's ERC-1271 consent. */
export interface SignedMetadataUpdate {
  sharedSecretSalt: Fr;
  recipientCommitment: Hex;
  intentData: Hex;
  intentHash: Hex;
  deployArgs: SipaDeployArgs;
  sipa: Address;
  signature: Hex;
}

/**
 * Builds the owner's side of a metadata update: the intent, its SIPA address, and the consent that the bootstrap key
 * of `owner` signs as the account's ERC-7739 PersonalSign wrapper. The owner must have no auth key, because the account
 * accepts the bootstrap key only then.
 */
export async function signMetadataUpdate(
  publicClient: PublicClient,
  args: {
    chainId: bigint;
    nameRegistry: Address;
    sipaFactory: Address;
    /** The blessed UpdateMetadataSIPA implementation. */
    implementation: Address;
    /** The table that the implementation is blessed for. */
    forwardingTable: Address;
    metadataRegistry: Address;
    rollupVersion: bigint;
    owner: Address;
    bootstrap: PrivateKeyAccount;
    /** The L2 account that the deposit's remainder bridges to. */
    recipient: AztecAddress;
    metadata: Hex;
    expectedStateHash: Hex;
    /** The name portal that the update notifies, and its L2 recipient. Both are zero for no notification. */
    namePortal: Address;
    namePortalRecipient: Hex;
  },
): Promise<SignedMetadataUpdate> {
  const sharedSecretSalt = Fr.random();
  const recipientCommitment = bytesToHex(
    (await computeRecipientCommitment(sharedSecretSalt, args.recipient)).toBuffer(),
  );
  const recoveryCommitment = deriveRecoveryCommitment(sharedSecretSalt, EthAddress.fromString(args.owner));
  const intentData = encodeMetadataUpdateIntentData({
    owner: args.owner,
    metadataRegistry: args.metadataRegistry,
    metadata: args.metadata,
    expectedStateHash: args.expectedStateHash,
    rollupVersion: args.rollupVersion,
    namePortal: args.namePortal,
    namePortalRecipient: args.namePortalRecipient,
    recipientCommitment,
  });
  const intentHash = keccak256(intentData);
  const deployArgs: SipaDeployArgs = {
    implementation: args.implementation,
    intentHash,
    recoveryCommitment: recoveryCommitment.toString() as Hex,
    rollupVersion: args.rollupVersion,
    resweepable: false,
    forwardingTable: args.forwardingTable,
  };
  const sipa = await predictSIPA(
    publicClient,
    args.sipaFactory,
    deployArgs.implementation,
    intentHash,
    deployArgs.recoveryCommitment,
    args.rollupVersion,
    deployArgs.resweepable,
    deployArgs.forwardingTable,
  );
  const signature = await args.bootstrap.sign({
    hash: oxideAccountPersonalSignDigest({
      chainId: args.chainId,
      account: args.owner,
      digest: metadataUpdateDigest({ chainId: args.chainId, nameRegistry: args.nameRegistry, sipa, intentData }),
    }),
  });
  return { sharedSecretSalt, recipientCommitment, intentData, intentHash, deployArgs, sipa, signature };
}

/** The sweep that deploys a signed metadata update's SIPA and sweeps it through `depositSubsidy`. */
export function buildMetadataUpdateSweep(
  update: SignedMetadataUpdate,
  args: { sipaFactory: Address; token: Address; operationExecutor: Address; depositSubsidy: Address },
): BroadcastL1Operation {
  return buildSipaDeployAndSweepOperation({
    sipa: update.sipa,
    sipaFactory: args.sipaFactory,
    intent: SipaIntent.UpdateMetadata,
    deployArgs: update.deployArgs,
    sweepArgs: {
      token: args.token,
      relayer: args.operationExecutor,
      intentData: update.intentData,
      proofs: encodeMetadataUpdateProofs(update.signature),
    },
    depositSubsidy: args.depositSubsidy,
    payoutToken: args.token,
    condition: L1OperationCondition.immediate(),
  });
}

/**
 * Deploys an Oxide account for a new bootstrap key and claims `name` for it, with the domain owner acting as the
 * registration controller. The account has no auth key, so its bootstrap key signs for it. The caller sets the real
 * controller afterwards.
 */
export async function deployNamedAccount(
  l1Client: ExtendedViemWalletClient,
  publicClient: PublicClient,
  args: { contracts: IdentityContracts; domainOwner: PrivateKeyAccount; nonce: bigint; name: string },
): Promise<{ bootstrap: PrivateKeyAccount; owner: Address; nameHash: Hex }> {
  const { contracts } = args;
  const bootstrap = privateKeyToAccount(generatePrivateKey());
  const { account: owner } = await deployAccount(l1Client, publicClient, contracts.accountFactory, bootstrap.address, {
    waitForReceipt: true,
  });
  const nameHash = keccak256(toBytes(args.name));
  await updateRegistrationController(l1Client, publicClient, contracts.nameRegistry, args.domainOwner.address);
  const domainAuth = await signDomainAuth(args.domainOwner, {
    chainId: l1Client.chain.id,
    nameRegistry: contracts.nameRegistry,
    nameHash,
    userAddress: owner,
    nonce: args.nonce,
    deadline: (await publicClient.getBlock()).timestamp + 3_600n,
  });
  await claimName(l1Client, publicClient, contracts.nameRegistry, nameHash, owner, domainAuth);
  return { bootstrap, owner, nameHash };
}

/** A stand-in 20-byte passkey credential ID, which keys the encrypted wallet key. */
export const CREDENTIAL_ID = bytesToHex(new Uint8Array(20).fill(0x11));
/** A stand-in encrypted wallet key of the real size: 62 bytes. */
export const ENCRYPTED_WALLET_KEY = bytesToHex(new Uint8Array(62).fill(0xee));
/** The rotation's gas limits. The verification covers a P-256 check in Solidity, because the rollup's L1 has no P-256
 * precompile. */
export const ROTATION_GAS_LIMITS = { verification: 400_000n, call: 400_000n };
