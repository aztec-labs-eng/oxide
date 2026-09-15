import { type ExtendedViemWalletClient, type ViemClient, isExtendedClient } from '@aztec/ethereum/types';
import { Buffer32 } from '@aztec/foundation/buffer';
import { Fr } from '@aztec/foundation/curves/bn254';
import { memoize } from '@aztec/foundation/decorators';
import { EthAddress } from '@aztec/foundation/eth-address';

import {
  type GetContractReturnType,
  type Hex,
  type Log,
  type TransactionReceipt,
  decodeEventLog,
  getContract,
} from 'viem';

import { CertManagerAbi } from './abis/CertManager.js';
import { NitroValidatorAbi } from './abis/NitroValidator.js';
import { TeeRegistryAbi } from './artifacts.js';
import { TeeRegistryEventsAbi } from './events.js';
import { type ContractWriteResult, type WriteOptions, maybeWaitForReceipt } from './write_receipt.js';

/** The secp256k1 signing key and the encryption key an enclave binds to at registration. */
export interface TeeRegistryKeys {
  pubKeyX: Buffer32;
  pubKeyY: Buffer32;
  encPubKeyX: Buffer32;
  encPubKeyY: Buffer32;
}

/** A decoded `TeeRegistry.TEEAdded` log. */
export interface TeeRegistryTeeAddedEvent {
  tee: EthAddress;
  pubKeyX: Buffer32;
  pubKeyY: Buffer32;
  encPubKeyX: Buffer32;
  encPubKeyY: Buffer32;
  messageKey: Fr;
  leafIndex: bigint;
}

/** TS Wrapper around TeeRegistry.sol */
export class TeeRegistryContract {
  public readonly address: EthAddress;
  private readonly registry: GetContractReturnType<typeof TeeRegistryAbi, ViemClient>;
  private certManager?: GetContractReturnType<typeof CertManagerAbi, ViemClient>;
  private nitroValidator?: GetContractReturnType<typeof NitroValidatorAbi, ViemClient>;

  constructor(
    public readonly client: ViemClient,
    address: Hex | EthAddress,
  ) {
    if (address instanceof EthAddress) {
      address = address.toString();
    }
    this.address = EthAddress.fromString(address);
    this.registry = getContract({ address, abi: TeeRegistryAbi, client });
  }

  getContract(): GetContractReturnType<typeof TeeRegistryAbi, ViemClient> {
    return this.registry;
  }

  getWriteContract(): GetContractReturnType<typeof TeeRegistryAbi, ExtendedViemWalletClient> {
    return getContract({ address: this.address.toString(), abi: TeeRegistryAbi, client: this.writeClient() });
  }

  // ─── immutables / constants ────────────────────────────────────────────────────────────────

  @memoize
  async getCertManager(): Promise<EthAddress> {
    return EthAddress.fromString(await this.registry.read.TEE_CERT_MANAGER());
  }
  @memoize
  async getNitroValidator(): Promise<EthAddress> {
    return EthAddress.fromString(await this.registry.read.TEE_NITRO_VALIDATOR());
  }
  /** The single `keccak256(PCR0)` this registry accepts; fixed at construction. */
  @memoize
  async getPcr0Hash(): Promise<Buffer32> {
    return Buffer32.fromString(await this.registry.read.PCR0_HASH());
  }

  // ─── TEE keys ──────────────────────────────────────────────────────────────────────────────

  async getTeeKeys(tee: EthAddress): Promise<TeeRegistryKeys> {
    const [pubKeyX, pubKeyY, encPubKeyX, encPubKeyY] = await this.registry.read.$teeKeys([tee.toString()]);
    return {
      pubKeyX: Buffer32.fromString(pubKeyX),
      pubKeyY: Buffer32.fromString(pubKeyY),
      encPubKeyX: Buffer32.fromString(encPubKeyX),
      encPubKeyY: Buffer32.fromString(encPubKeyY),
    };
  }

  isTeeRegistered(tee: EthAddress): Promise<boolean> {
    return this.registry.read.isTeeRegistered([tee.toString()]);
  }

  // ─── writes ────────────────────────────────────────────────────────────────────────────────

  async verifyTeeCACert(
    cert: Buffer,
    parentCertHash: Buffer32,
    options: WriteOptions = {},
  ): Promise<ContractWriteResult> {
    return await this.writeToRegistry(
      cw => cw.verifyTeeCACert([`0x${cert.toString('hex')}`, parentCertHash.toString() as Hex]),
      options,
    );
  }

  async verifyTeeClientCert(
    cert: Buffer,
    parentCertHash: Buffer32,
    options: WriteOptions = {},
  ): Promise<ContractWriteResult> {
    return await this.writeToRegistry(
      cw => cw.verifyTeeClientCert([`0x${cert.toString('hex')}`, parentCertHash.toString() as Hex]),
      options,
    );
  }

  async verifyTeeAttestationHash(attestationTbs: Buffer, options: WriteOptions = {}): Promise<ContractWriteResult> {
    return await this.writeToRegistry(
      cw => cw.verifyTeeAttestationHash([`0x${attestationTbs.toString('hex')}`]),
      options,
    );
  }

  async verifyTeeAttestationSig(
    attestationTbsKeccak: Buffer32,
    signature: Buffer,
    leafCertHash: Buffer32,
    options: WriteOptions = {},
  ): Promise<ContractWriteResult> {
    return await this.writeToRegistry(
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

  async registerTee(
    attestationTbs: Buffer,
    signature: Buffer,
    pubKeyX: Buffer32,
    pubKeyY: Buffer32,
    encPubKeyX: Buffer32,
    encPubKeyY: Buffer32,
    options: WriteOptions = {},
  ): Promise<
    {
      event: TeeRegistryTeeAddedEvent | undefined;
    } & ContractWriteResult
  > {
    const base = await this.writeToRegistry(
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
    const event = base.receipt ? TeeRegistryContract.parseTeeAddedEvent(base.receipt, this.address) : undefined;
    return { ...base, event };
  }

  // ─── event decoding ────────────────────────────────────────────────────────────────────────

  static parseTeeAddedEvent(
    receipt: Pick<TransactionReceipt, 'logs'>,
    registryAddress?: EthAddress,
  ): TeeRegistryTeeAddedEvent | undefined {
    const wanted = registryAddress?.toString().toLowerCase();
    for (const log of receipt.logs) {
      if (wanted && log.address.toLowerCase() !== wanted) {
        continue;
      }
      const decoded = TeeRegistryContract.tryDecodeTeeAdded(log);
      if (decoded) {
        return decoded;
      }
    }
    return undefined;
  }

  private static tryDecodeTeeAdded(log: Log): TeeRegistryTeeAddedEvent | undefined {
    try {
      const decoded = decodeEventLog({
        abi: TeeRegistryEventsAbi,
        eventName: 'TEEAdded',
        topics: log.topics,
        data: log.data,
      });
      return {
        tee: EthAddress.fromString(decoded.args.tee),
        pubKeyX: Buffer32.fromString(decoded.args.pubKeyX),
        pubKeyY: Buffer32.fromString(decoded.args.pubKeyY),
        encPubKeyX: Buffer32.fromString(decoded.args.encPubKeyX),
        encPubKeyY: Buffer32.fromString(decoded.args.encPubKeyY),
        messageKey: Fr.fromHexString(decoded.args.messageKey),
        leafIndex: decoded.args.index,
      };
    } catch {
      // Topic didn't match `TEEAdded` — fall through.
      return undefined;
    }
  }

  private async certManagerContract(): Promise<GetContractReturnType<typeof CertManagerAbi, ViemClient>> {
    this.certManager ??= getContract({
      address: (await this.getCertManager()).toString(),
      abi: CertManagerAbi,
      client: this.client,
    });
    return this.certManager;
  }

  private async nitroValidatorContract(): Promise<GetContractReturnType<typeof NitroValidatorAbi, ViemClient>> {
    this.nitroValidator ??= getContract({
      address: (await this.getNitroValidator()).toString(),
      abi: NitroValidatorAbi,
      client: this.client,
    });
    return this.nitroValidator;
  }

  // ─── wallet plumbing ───────────────────────────────────────────────────────────────────────

  private writeClient(): ExtendedViemWalletClient {
    if (!isExtendedClient(this.client)) {
      throw new Error('TeeRegistryContract: this method requires an ExtendedViemWalletClient');
    }
    return this.client;
  }

  private async writeToRegistry(
    func: (
      contractWrite: GetContractReturnType<typeof TeeRegistryAbi, ExtendedViemWalletClient>['write'],
    ) => Promise<Hex>,
    options: WriteOptions = {},
  ): Promise<ContractWriteResult> {
    const txHash = await func(this.getWriteContract().write);
    return maybeWaitForReceipt(this.writeClient(), txHash, options);
  }
}
