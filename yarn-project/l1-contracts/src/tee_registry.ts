import { MULTI_CALL_3_ADDRESS } from '@aztec/ethereum/contracts';
import { type ExtendedViemWalletClient, type ViemClient, isExtendedClient } from '@aztec/ethereum/types';
import { Buffer32 } from '@aztec/foundation/buffer';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';

import { type GetContractReturnType, type Hex, getContract } from 'viem';

import { CertManagerAbi } from './abis/CertManager.js';
import { NitroValidatorAbi } from './abis/NitroValidator.js';
import { TeeRegistryAbi } from './artifacts.js';
import { type ContractWriteResult, type WriteOptions, maybeWaitForReceipt } from './write_receipt.js';

export interface TEEKeys {
  pubKeyX: Buffer32;
  pubKeyY: Buffer32;
  encPubKeyX: Buffer32;
  encPubKeyY: Buffer32;
}

export class TeeRegistryContract {
  public readonly address: EthAddress;
  private readonly registry: GetContractReturnType<typeof TeeRegistryAbi, ViemClient>;
  private certManager?: GetContractReturnType<typeof CertManagerAbi, ViemClient>;
  private nitroValidator?: GetContractReturnType<typeof NitroValidatorAbi, ViemClient>;

  constructor(
    public readonly client: ViemClient,
    address: Hex | EthAddress,
  ) {
    this.address = address instanceof EthAddress ? address : EthAddress.fromString(address);
    this.registry = getContract({ address: this.address.toString(), abi: TeeRegistryAbi, client });
  }

  async getPcr0Hash(): Promise<Buffer32> {
    const pcr0Hash = await this.registry.read.PCR0_HASH();
    return Buffer32.fromString(pcr0Hash);
  }

  isTeeRegistered(tee: EthAddress): Promise<boolean> {
    return this.registry.read.isTeeRegistered([tee.toString()]);
  }

  /**
   * The tee's registration message and keys, read in one call so that both come from the same block. Throws if the
   * tee is not registered.
   */
  async getRegistration(tee: EthAddress): Promise<{ messageKey: Fr; leafIndex: bigint; keys: TEEKeys }> {
    const registry = { address: this.address.toString(), abi: TeeRegistryAbi } as const;
    const [[messageKey, leafIndex], [pubKeyX, pubKeyY, encPubKeyX, encPubKeyY]] = await this.client.multicall({
      contracts: [
        { ...registry, functionName: '$registrationMessages', args: [tee.toString()] },
        { ...registry, functionName: '$teeKeys', args: [tee.toString()] },
      ],
      allowFailure: false,
      multicallAddress: MULTI_CALL_3_ADDRESS,
    });
    if (BigInt(messageKey) === 0n) {
      throw new Error(`TEE ${tee} is not registered on TeeRegistry ${this.address}`);
    }
    return {
      messageKey: Fr.fromHexString(messageKey),
      leafIndex,
      keys: {
        pubKeyX: Buffer32.fromString(pubKeyX),
        pubKeyY: Buffer32.fromString(pubKeyY),
        encPubKeyX: Buffer32.fromString(encPubKeyX),
        encPubKeyY: Buffer32.fromString(encPubKeyY),
      },
    };
  }

  async getRegistrationMessage(tee: EthAddress): Promise<{ messageKey: Fr; leafIndex: bigint }> {
    const [messageKey, leafIndex] = await this.registry.read.$registrationMessages([tee.toString()]);
    if (BigInt(messageKey) === 0n) {
      throw new Error(`TEE ${tee} is not registered on TeeRegistry ${this.address}`);
    }
    return { messageKey: Fr.fromHexString(messageKey), leafIndex };
  }

  verifyTeeCACert(cert: Buffer, parentCertHash: Buffer32, options: WriteOptions = {}): Promise<ContractWriteResult> {
    return this.write(
      cw => cw.verifyTeeCACert([`0x${cert.toString('hex')}`, parentCertHash.toString() as Hex]),
      options,
    );
  }

  verifyTeeClientCert(
    cert: Buffer,
    parentCertHash: Buffer32,
    options: WriteOptions = {},
  ): Promise<ContractWriteResult> {
    return this.write(
      cw => cw.verifyTeeClientCert([`0x${cert.toString('hex')}`, parentCertHash.toString() as Hex]),
      options,
    );
  }

  verifyTeeAttestationHash(attestationTbs: Buffer, options: WriteOptions = {}): Promise<ContractWriteResult> {
    return this.write(cw => cw.verifyTeeAttestationHash([`0x${attestationTbs.toString('hex')}`]), options);
  }

  verifyTeeAttestationSig(
    attestationTbsKeccak: Buffer32,
    signature: Buffer,
    leafCertHash: Buffer32,
    options: WriteOptions = {},
  ): Promise<ContractWriteResult> {
    return this.write(
      cw =>
        cw.verifyTeeAttestationSig([
          attestationTbsKeccak.toString() as Hex,
          `0x${signature.toString('hex')}`,
          leafCertHash.toString() as Hex,
        ]),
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
    pubKeyX: Buffer32,
    pubKeyY: Buffer32,
    encPubKeyX: Buffer32,
    encPubKeyY: Buffer32,
    options: WriteOptions = {},
  ): Promise<ContractWriteResult> {
    return this.write(
      cw =>
        cw.registerTee([
          `0x${attestationTbs.toString('hex')}`,
          `0x${signature.toString('hex')}`,
          pubKeyX.toString() as Hex,
          pubKeyY.toString() as Hex,
          encPubKeyX.toString() as Hex,
          encPubKeyY.toString() as Hex,
        ]),
      options,
    );
  }

  private async certManagerContract(): Promise<GetContractReturnType<typeof CertManagerAbi, ViemClient>> {
    this.certManager ??= getContract({
      address: await this.registry.read.TEE_CERT_MANAGER(),
      abi: CertManagerAbi,
      client: this.client,
    });
    return this.certManager;
  }

  private async nitroValidatorContract(): Promise<GetContractReturnType<typeof NitroValidatorAbi, ViemClient>> {
    this.nitroValidator ??= getContract({
      address: await this.registry.read.TEE_NITRO_VALIDATOR(),
      abi: NitroValidatorAbi,
      client: this.client,
    });
    return this.nitroValidator;
  }

  private async write(
    func: (
      contractWrite: GetContractReturnType<typeof TeeRegistryAbi, ExtendedViemWalletClient>['write'],
    ) => Promise<Hex>,
    options: WriteOptions,
  ): Promise<ContractWriteResult> {
    if (!isExtendedClient(this.client)) {
      throw new Error('TeeRegistryContract: writes require an ExtendedViemWalletClient');
    }
    const { write } = getContract({ address: this.address.toString(), abi: TeeRegistryAbi, client: this.client });
    const txHash = await func(write);
    return await maybeWaitForReceipt(this.client, txHash, options);
  }
}
