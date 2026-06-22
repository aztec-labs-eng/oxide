import { NO_FROM } from '@aztec/aztec.js/account';
import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { getContractInstanceFromInstantiationParams } from '@aztec/aztec.js/contracts';
import { SponsoredFeePaymentMethod } from '@aztec/aztec.js/fee/testing';
import { Fr } from '@aztec/aztec.js/fields';
import { createAztecNodeClient, waitForNode } from '@aztec/aztec.js/node';
import { type AccountManager, ContractInitializationStatus } from '@aztec/aztec.js/wallet';
import { SPONSORED_FPC_SALT } from '@aztec/constants';
import { createLogger } from '@aztec/foundation/log';
import { SponsoredFPCContract } from '@aztec/noir-contracts.js/SponsoredFPC';
import { EmbeddedWallet } from '@aztec/wallets/embedded';

import { PublisherContract } from '@oxide/noir-contracts.js/Publisher';

import type { Hex } from 'viem';

import type { PublisherConfig } from './config.js';
import type { ResolutionRecord } from './resolver_store.js';

/**
 * Publishes a funded resolution to L2 such that both the relayers and the recipient are able to find the SIPA.
 */
export class ResolutionPublisher {
  private readonly log = createLogger('oxide:resolver:publisher');
  private wallet?: EmbeddedWallet;
  private account?: AccountManager;
  private paymentMethod?: SponsoredFeePaymentMethod;
  private initPromise?: Promise<void>;

  constructor(private readonly config: PublisherConfig) {}

  private async init(): Promise<void> {
    const node = createAztecNodeClient(this.config.aztecNodeUrl);
    await waitForNode(node);
    const info = await node.getNodeInfo();
    const wallet = await EmbeddedWallet.create(node, { ephemeral: true, pxe: { proverEnabled: info.realProofs } });

    const fpcInstance = await getContractInstanceFromInstantiationParams(SponsoredFPCContract.artifact, {
      salt: new Fr(SPONSORED_FPC_SALT),
    });
    await wallet.registerContract(fpcInstance, SponsoredFPCContract.artifact);
    this.paymentMethod = new SponsoredFeePaymentMethod(AztecAddress.fromString(this.config.sponsoredFpcAddress));

    const account = await wallet.createSchnorrAccount(
      Fr.fromString(this.config.accountSecret),
      Fr.fromString(this.config.accountSalt),
    );
    const { initializationStatus } = await wallet.getContractMetadata(account.address);
    if (initializationStatus !== ContractInitializationStatus.INITIALIZED) {
      this.log.info(`deploying resolver L2 account ${account.address} (sponsored)`);
      const deployMethod = await account.getDeployMethod();
      // NO_FROM: the account self-deploys, so its constructor must set the signing key before the entrypoint reads it.
      await deployMethod.send({ from: NO_FROM, fee: { paymentMethod: this.paymentMethod } });
    }

    const publisherInstance = await node.getContract(AztecAddress.fromString(this.config.publisherAddress));
    if (!publisherInstance) {
      throw new Error(`Publisher not registered at ${this.config.publisherAddress}`);
    }
    await wallet.registerContract(publisherInstance, PublisherContract.artifact);

    this.wallet = wallet;
    this.account = account;
  }

  private ensureInit(): Promise<void> {
    return (this.initPromise ??= this.init());
  }

  /** Returns the L2 tx hash so the watcher can later prune the record once the tx finalizes. */
  // TODO(benesjan): Try to BatchCall multiple of these?
  async publish(record: ResolutionRecord): Promise<Hex> {
    await this.ensureInit();
    const publisher = PublisherContract.at(AztecAddress.fromString(this.config.publisherAddress), this.wallet!);
    const { receipt } = await publisher.methods
      .publish_resolution(
        AztecAddress.fromString(record.recipientL2Address),
        Fr.fromString(record.sharedSecret),
        EthAddress.fromString(record.recoveryAddress),
        EthAddress.fromString(record.depositPool),
        EthAddress.fromString(record.subsidyManager),
      )
      .send({ from: this.account!.address, fee: { paymentMethod: this.paymentMethod! } });
    this.log.info(`published resolution for sipa ${record.sipa}`);
    return receipt.txHash.toString() as Hex;
  }
}
