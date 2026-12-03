import { Buffer32 } from '@aztec-labs/foundation/buffer';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import {
  type Account,
  type Chain,
  type ContractFunctionArgs,
  type ContractFunctionName,
  type GetContractReturnType,
  type Hex,
  type PublicActions,
  type PublicClient,
  type Transport,
  type WalletClient,
  getContract,
} from 'viem';

import { CertManagerAbi } from './abis/CertManager.js';
import { NitroValidatorAbi } from './abis/NitroValidator.js';
import { TeeRegistryAbi } from './artifacts.js';
import { type ContractWriteResult, type WriteOptions, writeWithGasLimit } from './write_receipt.js';

/** One key that `TeeRegistry` stores for a TEE. The same shape as `ITeeRegistry.EnclaveKey`. */
export interface RegisteredEnclaveKey {
  role: number;
  algorithm: number;
  key: Buffer;
}

/** The roles `TeeRegistry` stores one key for, in order. Mirrors `ENCLAVE_KEY_ROLE_*`. */
const ENCLAVE_KEY_ROLES = [1, 2, 3] as const;

/**
 * A TEE's ID on `TeeRegistry`. For a secp256k1 L1 signing key it is the key's Ethereum address, left-padded to 32
 * bytes.
 */
export type TeeId = Buffer32 | EthAddress;

function teeIdHex(teeId: TeeId): Hex {
  return (teeId instanceof EthAddress ? Buffer32.fromBuffer(teeId.toBuffer32()) : teeId).toString() as Hex;
}

export class TeeRegistryContract {
  public readonly address: EthAddress;
  private readonly registry: GetContractReturnType<typeof TeeRegistryAbi, TeeRegistryContract['client']>;
  private certManager?: GetContractReturnType<typeof CertManagerAbi, TeeRegistryContract['client']>;
  private nitroValidator?: GetContractReturnType<typeof NitroValidatorAbi, TeeRegistryContract['client']>;

  constructor(
    public readonly client: PublicClient | (WalletClient<Transport, Chain, Account> & PublicActions),
    address: Hex | EthAddress,
  ) {
    this.address = address instanceof EthAddress ? address : EthAddress.fromString(address);
    this.registry = getContract({ address: this.address.toString(), abi: TeeRegistryAbi, client });
  }

  async getPcr0Hash(): Promise<Buffer32> {
    const pcr0Hash = await this.registry.read.PCR0_HASH();
    return Buffer32.fromString(pcr0Hash);
  }

  isTeeRegistered(teeId: TeeId): Promise<boolean> {
    return this.registry.read.isTeeRegistered([teeIdHex(teeId)]);
  }

  /** The registration message's leaf index and the keys the registry stores, in role order. */
  async getRegistration(teeId: TeeId): Promise<{ leafIndex: bigint; keys: RegisteredEnclaveKey[] }> {
    const [{ leafIndex }, ...keys] = await Promise.all([
      this.getRegistrationMessage(teeId),
      ...ENCLAVE_KEY_ROLES.map(async role => {
        const [algorithm, key] = await this.registry.read.teeKey([teeIdHex(teeId), role]);
        return { role, algorithm, key: Buffer.from(key.slice(2), 'hex') };
      }),
    ]);
    return { leafIndex, keys };
  }

  async getRegistrationMessage(teeId: TeeId): Promise<{ messageKey: Fr; leafIndex: bigint }> {
    const [messageKey, leafIndex] = await this.registry.read.$registrationMessages([teeIdHex(teeId)]);
    if (BigInt(messageKey) === 0n) {
      throw new Error(`TEE ${teeId} is not registered on TeeRegistry ${this.address}`);
    }
    return { messageKey: Fr.fromHexString(messageKey), leafIndex };
  }

  verifyTeeCACert(cert: Buffer, parentCertHash: Buffer32, options: WriteOptions = {}): Promise<ContractWriteResult> {
    return this.write('verifyTeeCACert', [`0x${cert.toString('hex')}`, parentCertHash.toString() as Hex], options);
  }

  verifyTeeClientCert(
    cert: Buffer,
    parentCertHash: Buffer32,
    options: WriteOptions = {},
  ): Promise<ContractWriteResult> {
    return this.write('verifyTeeClientCert', [`0x${cert.toString('hex')}`, parentCertHash.toString() as Hex], options);
  }

  verifyTeeAttestationHash(attestationTbs: Buffer, options: WriteOptions = {}): Promise<ContractWriteResult> {
    return this.write('verifyTeeAttestationHash', [`0x${attestationTbs.toString('hex')}`], options);
  }

  verifyTeeAttestationSig(
    attestationTbsKeccak: Buffer32,
    signature: Buffer,
    leafCertHash: Buffer32,
    options: WriteOptions = {},
  ): Promise<ContractWriteResult> {
    return this.write(
      'verifyTeeAttestationSig',
      [attestationTbsKeccak.toString() as Hex, `0x${signature.toString('hex')}`, leafCertHash.toString() as Hex],
      options,
    );
  }

  /** Whether the cert manager already caches a verified entry for this cert (keyed by keccak256(cert)). */
  async isTeeCertStaged(certHash: Buffer32): Promise<boolean> {
    const cm = await this.certManagerContract();
    return (await cm.read.verified([certHash.toString() as Hex])) !== '0x';
  }

  async isTeeAttestationHashStaged(attestationTbsKeccak: Buffer32): Promise<boolean> {
    const nv = await this.nitroValidatorContract();
    return (await nv.read.attestationSha384([attestationTbsKeccak.toString() as Hex])) !== '0x';
  }

  async isTeeAttestationSigStaged(attestationTbsKeccak: Buffer32): Promise<boolean> {
    const nv = await this.nitroValidatorContract();
    return BigInt(await nv.read.verifiedAttestationLeaf([attestationTbsKeccak.toString() as Hex])) !== 0n;
  }

  /** The certs and the attestation must already be staged in the registry's `CertManager` and `NitroValidator`. */
  registerTee(
    attestationTbs: Buffer,
    signature: Buffer,
    keys: readonly RegisteredEnclaveKey[],
    options: WriteOptions = {},
  ): Promise<ContractWriteResult> {
    return this.write(
      'registerTee',
      [
        `0x${attestationTbs.toString('hex')}`,
        `0x${signature.toString('hex')}`,
        keys.map(({ role, algorithm, key }) => ({ role, algorithm, key: `0x${key.toString('hex')}` as Hex })),
      ],
      options,
    );
  }

  private async certManagerContract(): Promise<
    GetContractReturnType<typeof CertManagerAbi, TeeRegistryContract['client']>
  > {
    this.certManager ??= getContract({
      address: await this.registry.read.TEE_CERT_MANAGER(),
      abi: CertManagerAbi,
      client: this.client,
    });
    return this.certManager;
  }

  private async nitroValidatorContract(): Promise<
    GetContractReturnType<typeof NitroValidatorAbi, TeeRegistryContract['client']>
  > {
    this.nitroValidator ??= getContract({
      address: await this.registry.read.TEE_NITRO_VALIDATOR(),
      abi: NitroValidatorAbi,
      client: this.client,
    });
    return this.nitroValidator;
  }

  private write<functionName extends ContractFunctionName<typeof TeeRegistryAbi, 'nonpayable'>>(
    functionName: functionName,
    args: ContractFunctionArgs<typeof TeeRegistryAbi, 'nonpayable', functionName>,
    options: WriteOptions,
  ): Promise<ContractWriteResult> {
    if (!('writeContract' in this.client) || !this.client.account) {
      throw new Error('TeeRegistryContract: this method requires a wallet client with an account');
    }
    return writeWithGasLimit(
      this.client,
      { address: this.address.toString(), abi: TeeRegistryAbi, functionName, args },
      options,
    );
  }
}
