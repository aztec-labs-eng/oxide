import {
  type DomainAuthArg,
  type UserRecordArg,
  accountPersonalSignHash,
  buildNameClaimTypedData,
  consentDigest,
  encodeRegistrationIntentData,
  encodeRegistrationRecord,
  predictSIPALocally,
} from '@oxide/l1-contracts';

import { type Address, type Hex, type PrivateKeyAccount, keccak256 } from 'viem';

/** The intent bytes and the two off-chain authorizations a registration-by-deposit sweep reveals. */
export interface RegistrationByDepositAuth {
  /** The intent the registration SIPA commits to:
   *  `abi.encode(recordData, fee, beneficiary, recipientCommitment, namePortalRecipient)`. */
  registrationData: Hex;
  /** The owner's consent over the record (not the payment routing): the bootstrap key's signature over the account's
   *  ERC-7739 PersonalSign wrapper of the consent digest, which the account verifies through ERC-1271. */
  consentSig: Hex;
  /** The NameClaim the domain owner signed, binding `(nameHash, owner)` under a single-use nonce. */
  domainAuth: DomainAuthArg;
  /** The registration SIPA the consent binds. The router must deploy this exact address. */
  sipa: Address;
}

/** Build the registration intent plus both signatures for `RegistrationRouter.register`. */
export async function buildRegistrationByDepositAuth(args: {
  chainId: bigint;
  /** The permanent NameRegistry the NameClaim's EIP-712 domain binds. */
  nameRegistry: Address;
  /** The metadata registry the consent digest binds, matching `RegistrationController._consentDigest`. */
  metadataRegistry: Address;
  /** The record's owner: the user's predicted 4337 account (the consent's bootstrap key must predict it). */
  owner: Address;
  nameHash: Hex;
  record: UserRecordArg;
  /** The exact fee the sweep pays. It must equal the controller's schedule. */
  fee: bigint;
  /** The allowlisted funder the fee goes to. It is irrelevant when `fee` is zero. */
  beneficiary: Address;
  recipientCommitment: Hex;
  /** The L2 address the name portal notifies; zero skips the notification. */
  namePortalRecipient: Hex;
  /** The factory the registration SIPA is cloned from, and the implementation blessed for the pool. */
  sipaFactory: Address;
  implementation: Address;
  /** The SIPA's own deploy arguments. The recovery commitment binds the salt and the account whose passkey recovers. */
  recoveryCommitment: Hex;
  rollupVersion: bigint;
  resweepable: boolean;
  bootstrap: PrivateKeyAccount;
  domainOwner: PrivateKeyAccount;
  nonce: bigint;
  deadline: bigint;
}): Promise<RegistrationByDepositAuth> {
  const { chainId, nameRegistry, metadataRegistry, owner, nameHash, record, nonce, deadline } = args;
  const recordData = encodeRegistrationRecord(owner, nameHash, record);
  const registrationData = encodeRegistrationIntentData({
    owner,
    nameHash,
    record,
    fee: args.fee,
    beneficiary: args.beneficiary,
    recipientCommitment: args.recipientCommitment,
    namePortalRecipient: args.namePortalRecipient,
  });
  // The SIPA commits to the intent, and the consent is not part of it, so the address resolves before signing.
  const sipa = predictSIPALocally(args.sipaFactory, {
    implementation: args.implementation,
    intentHash: keccak256(registrationData),
    recoveryCommitment: args.recoveryCommitment,
    rollupVersion: args.rollupVersion,
    resweepable: args.resweepable,
  });
  const consentSig = await args.bootstrap.sign({
    hash: accountPersonalSignHash(owner, Number(chainId), consentDigest(recordData, chainId, metadataRegistry, sipa)),
  });
  const signature = await args.domainOwner.signTypedData(
    buildNameClaimTypedData({ chainId, nameRegistry, nameHash, userAddress: owner, nonce, deadline }),
  );
  return { registrationData, consentSig, domainAuth: { nonce, deadline, signature }, sipa };
}
