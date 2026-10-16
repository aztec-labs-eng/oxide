/**
 * TS side of `noir-projects/passkey_test_account_contract`: the test-only stand-in for the wallet's passkey account.
 *
 * The account derives its P-256 passkey from the account secret ({@link StubPasskeySigner.fromSecret}), so a
 * `(secret, salt)` pair is all that has to be persisted. The passkey is committed in the `immutables_hash` of the
 * address preimage with the recipe the refund circuits open, so notes and deposits of this account can be refunded
 * with a passkey authorization. An account with co-signers commits the set of its passkey and theirs instead.
 */
import { DefaultAccountContract } from '@aztec-labs/accounts/defaults';
import type { AuthWitnessProvider } from '@aztec-labs/aztec.js/account';
import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { ContractFunctionInteraction } from '@aztec-labs/aztec.js/contracts';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { deriveKeys } from '@aztec-labs/aztec.js/keys';
import { AccountManager, type Wallet } from '@aztec-labs/aztec.js/wallet';
import { Ecdsa } from '@aztec-labs/foundation/crypto/ecdsa';
import { AuthWitness } from '@aztec-labs/stdlib/auth-witness';
import {
  CompleteAddress,
  type ContractInstanceWithAddress,
  getContractInstanceFromInstantiationParams,
} from '@aztec-labs/stdlib/contract';
import type { TxHash } from '@aztec-labs/stdlib/tx';
import { type AccountType, EmbeddedWallet } from '@aztec-labs/wallets/embedded';

import { PasskeyTestAccountContractArtifact } from '@oxide/noir-contracts.js/PasskeyTestAccount';
import type { SpendMetadata } from '@oxide/oxide-client/token_operations_collector.js';
import {
  computePasskeyImmutablesHash,
  computePasskeySetImmutablesHash,
  passkeySetSlots,
} from '@oxide/oxide-lib/account_address.js';
import { MAX_ACCOUNT_PASSKEYS } from '@oxide/oxide-lib/oxide_constants.gen.js';
import type { RefundOwner } from '@oxide/oxide-lib/refund_authorization.js';

import { StubPasskeySigner } from './stub_passkey_signer.js';

/** The passkey of the test account with `secret`. Deterministic, so nothing but the secret has to be persisted. */
export function derivePasskeyTestSigner(secret: Fr): StubPasskeySigner {
  return StubPasskeySigner.fromSecret(secret);
}

/** The `immutables_hash` of an account with `signer` alone, or with the passkey set `passkeySet`. */
function computeTestAccountImmutablesHash(signer: StubPasskeySigner, passkeySet: Fr[] | undefined): Promise<Fr> {
  return passkeySet ? computePasskeySetImmutablesHash(passkeySet) : computePasskeyImmutablesHash(signer.publicKey);
}

/** The P-256 private scalar as the 32-byte buffer `Ecdsa` consumes. */
function privateKeyBytes(signer: StubPasskeySigner): Buffer {
  return Buffer.from(signer.privateScalar.toString(16).padStart(64, '0'), 'hex');
}

/**
 * `AccountContract` of the passkey test account. Initializerless: the passkey lives in the `immutables_hash`, and
 * {@link storePasskeyInPxe} puts it in the PXE capsule the contract reads.
 */
export class PasskeyTestAccountContract extends DefaultAccountContract {
  /** `passkeySet` holds the slots of the account's passkey set; absent for an account with one passkey. */
  constructor(
    private readonly signer: StubPasskeySigner,
    private readonly passkeySet?: Fr[],
  ) {
    super();
  }

  getContractArtifact() {
    return Promise.resolve(PasskeyTestAccountContractArtifact);
  }

  getInitializationFunctionAndArgs() {
    return Promise.resolve(undefined);
  }

  override getImmutablesHash(): Promise<Fr> {
    return computeTestAccountImmutablesHash(this.signer, this.passkeySet);
  }

  getAuthWitnessProvider(_address: CompleteAddress): AuthWitnessProvider {
    return new PasskeyTestAuthWitnessProvider(this.signer);
  }
}

/**
 * Signs `sha256(messageHash)` with the passkey, as `EcdsaRAccount` does: `Ecdsa.constructSignature` hashes the
 * message with sha256 and the contract's `is_valid_impl` verifies against `sha256::digest(outer_hash)`.
 */
class PasskeyTestAuthWitnessProvider implements AuthWitnessProvider {
  constructor(private readonly signer: StubPasskeySigner) {}

  async createAuthWit(messageHash: Fr): Promise<AuthWitness> {
    const signature = await new Ecdsa('secp256r1').constructSignature(
      messageHash.toBuffer(),
      privateKeyBytes(this.signer),
    );
    return new AuthWitness(messageHash, [...signature.r, ...signature.s]);
  }
}

/** Everything a test knows about one passkey test account. */
export interface PasskeyTestAccountData {
  secret: Fr;
  salt: Fr;
  address: AztecAddress;
  signer: StubPasskeySigner;
  /** The other passkeys the account commits. Empty for an account with one passkey. */
  coSigners: StubPasskeySigner[];
  /** The slots of the account's passkey set, when it has co-signers. */
  passkeySet?: Fr[];
  /** The contract instance the address derives from. */
  instance: ContractInstanceWithAddress;
  /** The handle the refund flows take. */
  account: RefundOwner;
}

/**
 * Derive the passkey test account with `secret` and `salt`, without touching a wallet. With `coSigners`, the account
 * commits the set of its own passkey and theirs.
 */
export async function getPasskeyTestAccountData(
  secret: Fr,
  salt: Fr,
  coSigners: StubPasskeySigner[] = [],
): Promise<PasskeyTestAccountData> {
  const signer = derivePasskeyTestSigner(secret);
  const passkeySet = coSigners.length
    ? passkeySetSlots(await Promise.all([signer, ...coSigners].map(s => computePasskeyImmutablesHash(s.publicKey))))
    : undefined;
  const { publicKeys } = await deriveKeys(secret);
  const instance = await getContractInstanceFromInstantiationParams(PasskeyTestAccountContractArtifact, {
    salt,
    publicKeys,
    immutablesHash: await computeTestAccountImmutablesHash(signer, passkeySet),
  });
  return {
    secret,
    salt,
    address: instance.address,
    signer,
    coSigners,
    passkeySet,
    instance,
    account: {
      address: instance.address,
      publicKeys,
      instance: {
        contractClassId: instance.originalContractClassId,
        salt: instance.salt,
        initializationHash: instance.initializationHash,
        deployer: instance.deployer,
      },
      authorizer: { kind: 'passkey', signer, passkeySet },
    },
  };
}

/** `count` passkey test accounts with random secrets and salts. */
export function generatePasskeyTestAccounts(count: number): Promise<PasskeyTestAccountData[]> {
  return Promise.all(Array.from({ length: count }, () => getPasskeyTestAccountData(Fr.random(), Fr.random())));
}

/**
 * Run the utility `constructor` so the PXE holds the passkey and the slots of the passkey set in the capsule
 * `is_valid_impl` reads. The contract refuses a passkey that the instance's `immutables_hash` does not commit to.
 */
export async function storePasskeyInPxe(
  wallet: Wallet,
  address: AztecAddress,
  signer: StubPasskeySigner,
  passkeySet?: Fr[],
): Promise<void> {
  const constructorAbi = PasskeyTestAccountContractArtifact.functions.find(f => f.name === 'constructor');
  if (!constructorAbi) {
    throw new Error('PasskeyTestAccount artifact has no `constructor` function');
  }
  const { x, y } = signer.publicKey;
  const slots = passkeySet ?? Array.from({ length: MAX_ACCOUNT_PASSKEYS }, () => Fr.ZERO);
  await new ContractFunctionInteraction(wallet, address, constructorAbi, [[...x], [...y], slots]).simulate({
    from: address,
  });
}

/**
 * The spend metadata the TEE needs for a note or deposit that a passkey test account owns. Replaces
 * `oxide-client`'s `buildSpendMetadata`, which derives the address preimage of a Schnorr account.
 */
export async function buildPasskeyTestSpendMetadata(
  account: Pick<PasskeyTestAccountData, 'secret' | 'instance'>,
  creationTxHash: TxHash,
): Promise<SpendMetadata> {
  const keys = await deriveKeys(account.secret);
  return {
    creationTxHash,
    ownerAddressPreimage: await CompleteAddress.fromSecretKeyAndInstance(account.secret, account.instance),
    masterNullifierHidingKey: keys.masterNullifierHidingSecretKey,
  };
}

/**
 * The account type the wallet DB records a passkey test account under. The stored signing key is the passkey's
 * private scalar. The `ecdsasecp256r1` stub account then produces auth witnesses of the right shape for kernelless
 * simulation.
 */
const PASSKEY_TEST_ACCOUNT_TYPE: AccountType = 'ecdsasecp256r1';

/**
 * `EmbeddedWallet` whose `ecdsasecp256r1` accounts are passkey test accounts. The scripts create every alias
 * account through {@link createPasskeyTestAccount}, so the upstream `EcdsaRAccount` is never used here.
 */
export class PasskeyTestEmbeddedWallet extends EmbeddedWallet {
  /** Create the passkey test account with `secret` and `salt` and record it in the wallet DB. */
  createPasskeyTestAccount(secret: Fr, salt: Fr, alias?: string): Promise<AccountManager> {
    const signer = derivePasskeyTestSigner(secret);
    return this.createAndStoreAccount(alias ?? '', PASSKEY_TEST_ACCOUNT_TYPE, secret, salt, privateKeyBytes(signer));
  }

  protected override async createAccountInternal(
    type: AccountType,
    secret: Fr,
    salt: Fr,
    signingKey: Buffer,
  ): Promise<AccountManager> {
    if (type !== PASSKEY_TEST_ACCOUNT_TYPE) {
      return super.createAccountInternal(type, secret, salt, signingKey);
    }
    const signer = StubPasskeySigner.fromPrivateKey(BigInt(`0x${signingKey.toString('hex')}`));
    const contract = new PasskeyTestAccountContract(signer);
    const accountManager = await AccountManager.create(this, secret, contract, { salt });
    const instance = accountManager.getInstance();
    if (!(await this.pxe.getContractInstance(instance.address))) {
      await this.registerContract(instance, await contract.getContractArtifact(), secret);
      await storePasskeyInPxe(this, instance.address, signer);
    }
    return accountManager;
  }
}
