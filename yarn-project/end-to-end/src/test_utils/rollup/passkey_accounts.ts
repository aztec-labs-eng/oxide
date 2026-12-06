// Passkey test accounts for the e2e suites. The refund circuits authorize a refund with the P-256 passkey the
// account address commits to, so every account that holds notes or deposits in these suites is a
// `PasskeyTestAccount` (see `noir-projects/passkey_test_account_contract`) instead of a Schnorr account.
import type { InitialAccountData } from '@aztec-labs/accounts/testing';
import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { GrumpkinScalar } from '@aztec-labs/aztec.js/fields';
import type { EndToEndContext } from '@aztec-labs/end-to-end/fixtures/utils.js';
import { deriveKeys } from '@aztec-labs/stdlib/keys';
import type { TxHash } from '@aztec-labs/stdlib/tx';

import {
  PasskeyTestAccountContract,
  type PasskeyTestAccountData,
  buildPasskeyTestSpendMetadata,
  storePasskeyInPxe,
} from '@oxide/deploy-lib/passkey_test_account/index.js';
import type { SpendMetadata } from '@oxide/oxide-client/token_operations_collector.js';
import type { RefundOwner } from '@oxide/oxide-lib/migration_signature.js';

/**
 * The shape upstream `setup()` takes in `additionallyFundedAccounts`. Upstream reads only `address` from these
 * entries to fund them at genesis; the Schnorr `signingKey` is a placeholder a passkey test account never uses.
 */
export function toGenesisFundedAccount(account: PasskeyTestAccountData): InitialAccountData {
  return {
    secret: account.secret,
    salt: account.salt,
    signingKey: GrumpkinScalar.random(),
    address: account.address,
  };
}

/**
 * Create the (genesis-funded) passkey test accounts in the suite's wallet. Like upstream
 * `createFundedInitializerlessAccounts`: no deployment tx, the wallet registers the instance and stores the passkey
 * in the PXE, so the accounts are usable at once.
 */
export async function createFundedPasskeyTestAccounts(
  wallet: EndToEndContext['wallet'],
  accounts: PasskeyTestAccountData[],
): Promise<void> {
  for (const { secret, salt, signers, passkeySet, address } of accounts) {
    const [signer] = signers;
    // The `ecdsasecp256r1` type picks the ECDSA stub for kernelless-override simulation; the stub's auth witnesses
    // have the same 64-byte shape as the passkey account's.
    const manager = await wallet.createAccount({
      secret,
      salt,
      type: 'ecdsasecp256r1',
      contract: new PasskeyTestAccountContract(signer, passkeySet),
    });
    if (!manager.address.equals(address)) {
      throw new Error(`Wallet derived ${manager.address} for passkey test account ${address}`);
    }
    await storePasskeyInPxe(wallet, address, signer, passkeySet);
  }
}

/** The funded passkey test account at `address`, or throw. */
export function findPasskeyTestAccount(
  accounts: PasskeyTestAccountData[],
  address: AztecAddress,
): PasskeyTestAccountData {
  const entry = accounts.find(a => a.address.equals(address));
  if (!entry) {
    throw new Error(`No passkey test account for ${address}`);
  }
  return entry;
}

/**
 * The L2 recipient arguments of a deposit refund to the funded account at `address`: its passkey handle and its master
 * nullifier hiding key. Spread into the `refundFrozenDeposits` / `refundUnprocessedDeposit` args.
 */
export async function passkeyRefundRecipient(
  accounts: PasskeyTestAccountData[],
  address: AztecAddress,
): Promise<{ l2Recipient: RefundOwner; l2RecipientMasterNullifierHidingKey: GrumpkinScalar }> {
  const entry = findPasskeyTestAccount(accounts, address);
  const { masterNullifierHidingSecretKey } = await deriveKeys(entry.secret);
  return { l2Recipient: entry.account, l2RecipientMasterNullifierHidingKey: masterNullifierHidingSecretKey };
}

/** Spend metadata of a note or deposit that the funded account at `owner` holds. */
export function passkeySpendMetadata(
  accounts: PasskeyTestAccountData[],
  owner: AztecAddress,
  creationTxHash: TxHash,
): Promise<SpendMetadata> {
  return buildPasskeyTestSpendMetadata(findPasskeyTestAccount(accounts, owner), creationTxHash);
}
