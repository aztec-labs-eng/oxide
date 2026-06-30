import { type NoirCompiledContract, loadContractArtifact } from '@aztec/aztec.js/abi';
import { NO_FROM } from '@aztec/aztec.js/account';
import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { SponsoredFeePaymentMethod } from '@aztec/aztec.js/fee/testing';
import { Fr } from '@aztec/aztec.js/fields';
import { createAztecNodeClient, waitForNode } from '@aztec/aztec.js/node';
import { type AccountManager, ContractInitializationStatus } from '@aztec/aztec.js/wallet';
import { createLogger } from '@aztec/foundation/log';
import { getContractClassFromArtifact } from '@aztec/stdlib/contract';
import type { TxHash } from '@aztec/stdlib/tx';
import { EmbeddedWallet } from '@aztec/wallets/embedded';

import { SIPABroadcasterContract } from '@oxide/noir-contracts.js/SIPABroadcaster';

import sponsoredFpcJson from '../artifacts/sponsored_fpc_v4.2.0.json' with { type: 'json' };
import type { SipaBroadcasterConfig } from './config.js';
import type { ResolutionRecord } from './resolver_store.js';

/**
 * Broadcasts a funded SIPA to L2 such that both the relayers and the recipient are able to find it.
 */
export class SipaBroadcaster {
  private readonly log = createLogger('oxide:resolver:sipa-broadcaster');
  private wallet?: EmbeddedWallet;
  private account?: AccountManager;
  private paymentMethod?: SponsoredFeePaymentMethod;
  private initPromise?: Promise<void>;

  constructor(private readonly config: SipaBroadcasterConfig) {}

  private async init(): Promise<void> {
    const node = createAztecNodeClient(this.config.aztecNodeUrl);
    await waitForNode(node);
    const info = await node.getNodeInfo();
    const wallet = await EmbeddedWallet.create(node, { ephemeral: true, pxe: { proverEnabled: info.realProofs } });

    // TODO(benesjan): We use SponsoredFPC here. What should we use in production? Will we need to bridge juice?
    // The deployed SponsoredFPC's class predates the noir-contracts bundled here, so register the on-chain
    // instance with the pinned 4.2.0 artifact — deriving from the current artifact yields a different, unfunded
    // address. Assert the class still matches so a future redeploy can't silently diverge.
    const fpcArtifact = loadContractArtifact(sponsoredFpcJson as NoirCompiledContract);
    const fpcClass = await getContractClassFromArtifact(fpcArtifact);
    const fpcInstance = await node.getContract(this.config.sponsoredFpcAddress);
    if (!fpcInstance) {
      throw new Error(`SponsoredFPC instance not registered at ${this.config.sponsoredFpcAddress}`);
    }
    if (!fpcInstance.currentContractClassId.equals(fpcClass.id)) {
      throw new Error('Pinned SponsoredFPC artifact class id does not match on-chain class id.');
    }
    await wallet.registerContract(fpcInstance, fpcArtifact);
    this.paymentMethod = new SponsoredFeePaymentMethod(this.config.sponsoredFpcAddress);

    const account = await wallet.createSchnorrAccount(
      Fr.fromString(this.config.accountSecret),
      Fr.fromString(this.config.accountSalt),
    );

    // If the SchnorrAccount was not yet initialized we'll initialize it.
    // TODO(benesjan): In prod we will most likely just want to error out here if the resolver's account was not
    // initialized.
    const { initializationStatus } = await wallet.getContractMetadata(account.address);
    if (initializationStatus !== ContractInitializationStatus.INITIALIZED) {
      this.log.info(`deploying resolver L2 account ${account.address} (sponsored)`);
      const deployMethod = await account.getDeployMethod();
      // NO_FROM: the account self-deploys, so its constructor must set the signing key before the entrypoint reads it.
      await deployMethod.send({ from: NO_FROM, fee: { paymentMethod: this.paymentMethod } });
    }

    // Register the SIPABroadcaster contract in resolver's wallet.
    const broadcasterInstance = await node.getContract(this.config.sipaBroadcasterAddress);
    if (!broadcasterInstance) {
      throw new Error(`SIPABroadcaster not registered at ${this.config.sipaBroadcasterAddress}`);
    }
    await wallet.registerContract(broadcasterInstance, SIPABroadcasterContract.artifact);

    this.wallet = wallet;
    this.account = account;
  }

  private ensureInit(): Promise<void> {
    return (this.initPromise ??= this.init());
  }

  /** Returns the L2 tx hash so the watcher can later prune the record once the tx finalizes. */
  async broadcast(record: ResolutionRecord): Promise<TxHash> {
    await this.ensureInit();
    const broadcaster = SIPABroadcasterContract.at(this.config.sipaBroadcasterAddress, this.wallet!);
    const { receipt } = await broadcaster.methods
      .broadcast_sipa(
        AztecAddress.fromString(record.recipientL2Address),
        Fr.fromString(record.sharedSecret),
        EthAddress.fromString(record.recoveryAddress),
        EthAddress.fromString(record.depositPool),
        EthAddress.fromString(record.depositFeeStore),
      )
      .send({ from: this.account!.address, fee: { paymentMethod: this.paymentMethod! } });
    this.log.info(`broadcast sipa ${record.sipa}`);
    return receipt.txHash;
  }
}
