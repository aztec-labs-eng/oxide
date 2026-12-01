import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';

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

import { VerifiedPortalFactoryAbi } from './artifacts.js';
import { OxidePortalContract } from './oxide_portal.js';
import { type ContractWriteResult, type WriteOptions, maybeWaitForReceipt } from './write_receipt.js';

/** The per-portal values that the address of a verified portal commits to. */
export type VerifiedPortalArgs = {
  underlying: EthAddress;
  txAmountCap: bigint;
  /** The `DepositAuth` contract on Aztec. The portal accepts only the authorizations that this contract sends. */
  depositAuth: AztecAddress;
};

export class VerifiedPortalFactoryContract {
  public readonly address: EthAddress;
  private readonly factory: GetContractReturnType<
    typeof VerifiedPortalFactoryAbi,
    VerifiedPortalFactoryContract['client']
  >;

  constructor(
    public readonly client: PublicClient | (WalletClient<Transport, Chain, Account> & PublicActions),
    address: Hex | EthAddress,
  ) {
    this.address = address instanceof EthAddress ? address : EthAddress.fromString(address);
    this.factory = getContract({ address: this.address.toString(), abi: VerifiedPortalFactoryAbi, client });
  }

  /** The address `deployPortal` gives a portal with these values. */
  async predictPortalAddress(args: VerifiedPortalArgs): Promise<EthAddress> {
    const portal = await this.factory.read.predictPortalAddress([
      args.underlying.toString(),
      args.txAmountCap,
      args.depositAuth.toString(),
    ]);
    return EthAddress.fromString(portal);
  }

  /**
   * Deploys a verified portal. The result wraps it as an `OxidePortalContract`, because a verified portal has every
   * function of `IOxidePortal` with the same arguments.
   */
  async deployPortal(
    args: VerifiedPortalArgs,
    l2Token: AztecAddress,
    options: WriteOptions = {},
  ): Promise<{ portal: OxidePortalContract } & ContractWriteResult> {
    const client = this.writeClient();
    const portal = await this.predictPortalAddress(args);
    const { write } = getContract({ address: this.address.toString(), abi: VerifiedPortalFactoryAbi, client });
    const txHash = await write.deployPortal(
      [args.underlying.toString(), l2Token.toString(), args.txAmountCap, args.depositAuth.toString()],
      options.gas === undefined ? {} : { gas: options.gas },
    );
    const result = await maybeWaitForReceipt(client, txHash, options);
    return { ...result, portal: new OxidePortalContract(client, portal) };
  }

  private writeClient() {
    if (!('writeContract' in this.client) || !this.client.account) {
      throw new Error('VerifiedPortalFactoryContract: this method requires a wallet client with an account');
    }
    return this.client;
  }
}
