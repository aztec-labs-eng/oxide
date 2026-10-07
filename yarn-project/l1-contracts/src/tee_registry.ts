import type { Buffer32 } from '@aztec-labs/foundation/buffer';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import {
  type Account,
  type Chain,
  type GetContractReturnType,
  type Hex,
  type PublicActions,
  type PublicClient,
  type Transport,
  type WalletClient,
  getContract,
} from 'viem';

import { TeeRegistryAbi } from './artifacts.js';
import { type ContractWriteResult, type WriteOptions, maybeWaitForReceipt } from './write_receipt.js';

export class TeeRegistryContract {
  public readonly address: EthAddress;
  private readonly registry: GetContractReturnType<typeof TeeRegistryAbi, TeeRegistryContract['client']>;

  constructor(
    public readonly client: PublicClient | (WalletClient<Transport, Chain, Account> & PublicActions),
    address: Hex | EthAddress,
  ) {
    this.address = address instanceof EthAddress ? address : EthAddress.fromString(address);
    this.registry = getContract({ address: this.address.toString(), abi: TeeRegistryAbi, client });
  }

  isTeeRegistered(tee: EthAddress): Promise<boolean> {
    return this.registry.read.isTeeRegistered([tee.toString()]);
  }

  async getRegistrationMessage(tee: EthAddress): Promise<{ messageKey: Fr; leafIndex: bigint }> {
    const [messageKey, leafIndex] = await this.registry.read.$registrationMessages([tee.toString()]);
    if (BigInt(messageKey) === 0n) {
      throw new Error(`TEE ${tee} is not registered on TeeRegistry ${this.address}`);
    }
    return { messageKey: Fr.fromHexString(messageKey), leafIndex };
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
    if (!('writeContract' in this.client) || !this.client.account) {
      throw new Error('TeeRegistryContract: registerTee requires a wallet client with an account');
    }
    const client = this.client;
    const { write } = getContract({ address: this.address.toString(), abi: TeeRegistryAbi, client });
    const txHash = await write.registerTee([
      `0x${attestationTbs.toString('hex')}`,
      `0x${signature.toString('hex')}`,
      pubKeyX.toString() as Hex,
      pubKeyY.toString() as Hex,
      encPubKeyX.toString() as Hex,
      encPubKeyY.toString() as Hex,
    ]);
    return await maybeWaitForReceipt(client, txHash, options);
  }
}
