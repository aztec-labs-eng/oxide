import { type ExtendedViemWalletClient, type ViemClient, isExtendedClient } from '@aztec/ethereum/types';
import type { Buffer32 } from '@aztec/foundation/buffer';
import { EthAddress } from '@aztec/foundation/eth-address';

import { type Hex, getContract } from 'viem';

import { TeeRegistryAbi } from './artifacts.js';
import { type ContractWriteResult, type WriteOptions, maybeWaitForReceipt } from './write_receipt.js';

/** TS wrapper around `TeeRegistry.sol`. */
export class TeeRegistryContract {
  public readonly address: EthAddress;

  constructor(
    public readonly client: ViemClient,
    address: Hex | EthAddress,
  ) {
    this.address = address instanceof EthAddress ? address : EthAddress.fromString(address);
  }

  isTeeRegistered(tee: EthAddress): Promise<boolean> {
    const { read } = getContract({ address: this.address.toString(), abi: TeeRegistryAbi, client: this.client });
    return read.isTeeRegistered([tee.toString()]);
  }

  /** The certs and the attestation must already be staged in the registry's `CertManager` and `NitroValidator`. */
  async registerTee(
    attestationTbs: Buffer,
    signature: Buffer,
    pubKeyX: Buffer32,
    pubKeyY: Buffer32,
    encPubKeyX: Buffer32,
    encPubKeyY: Buffer32,
    options: WriteOptions = {},
  ): Promise<ContractWriteResult> {
    if (!isExtendedClient(this.client)) {
      throw new Error('TeeRegistryContract: registerTee requires an ExtendedViemWalletClient');
    }
    const { write } = getContract({ address: this.address.toString(), abi: TeeRegistryAbi, client: this.client });
    const txHash = await write.registerTee([
      `0x${attestationTbs.toString('hex')}`,
      `0x${signature.toString('hex')}`,
      pubKeyX.toString() as Hex,
      pubKeyY.toString() as Hex,
      encPubKeyX.toString() as Hex,
      encPubKeyY.toString() as Hex,
    ]);
    return await maybeWaitForReceipt(this.client as ExtendedViemWalletClient, txHash, options);
  }
}
