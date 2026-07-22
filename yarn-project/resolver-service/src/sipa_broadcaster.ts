import { type NoirCompiledContract, loadContractArtifact } from '@aztec/aztec.js/abi';
import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { SponsoredFeePaymentMethod } from '@aztec/aztec.js/fee/testing';
import { Fr } from '@aztec/aztec.js/fields';
import { createAztecNodeClient, waitForNode } from '@aztec/aztec.js/node';
import { type AccountManager, ContractInitializationStatus } from '@aztec/aztec.js/wallet';
import { createLogger } from '@aztec/foundation/log';
import { SponsoredFPCContract } from '@aztec/noir-contracts.js/SponsoredFPC';
import type { TxHash } from '@aztec/stdlib/tx';
import { EmbeddedWallet } from '@aztec/wallets/embedded';

import { SIPABroadcasterContract } from '@oxide/noir-contracts.js/SIPABroadcaster';
import { deriveSchnorrSigningKey } from '@oxide/oxide-client/account_keys.js';

import { readFileSync } from 'node:fs';

import type { SipaBroadcasterConfig } from './config.js';
import type { ResolutionRecord } from './resolver_store.js';

/**
 * Broadcasts a funded SIPA to L2 such that both the relayers and the recipient are able to find it.
 */
export class SipaBroadcaster {
  private readonly log = createLogger('oxide:resolver:sipa-broadcaster');
  private wallet?: EmbeddedWallet;
  private account?: AccountManager;
  /** Undefined when no SponsoredFPC is configured — txs then pay from the account's own fee-juice balance. */
  private paymentMethod?: SponsoredFeePaymentMethod;
  private initPromise?: Promise<void>;

  constructor(private readonly config: SipaBroadcasterConfig) {}

  private async init(): Promise<void> {
    const node = createAztecNodeClient(this.config.aztecNodeUrl);
    await waitForNode(node);
    const info = await node.getNodeInfo();
    const wallet = await EmbeddedWallet.create(node, { ephemeral: true, pxe: { proverEnabled: info.realProofs } });

    if (this.config.sponsoredFpcAddress) {
      const fpcInstance = await node.getContract(this.config.sponsoredFpcAddress);
      if (!fpcInstance) {
        throw new Error(`SponsoredFPC instance not registered at ${this.config.sponsoredFpcAddress}`);
      }
      const fpcArtifact = this.config.sponsoredFpcArtifactPath
        ? loadContractArtifact(
            JSON.parse(readFileSync(this.config.sponsoredFpcArtifactPath, 'utf8')) as NoirCompiledContract,
          )
        : SponsoredFPCContract.artifact;
      await wallet.registerContract(fpcInstance, fpcArtifact);
      this.paymentMethod = new SponsoredFeePaymentMethod(this.config.sponsoredFpcAddress);
    }

    const accountSecret = Fr.fromString(this.config.accountSecret);
    const account = await wallet.createSchnorrAccount(
      accountSecret,
      Fr.fromString(this.config.accountSalt),
      deriveSchnorrSigningKey(accountSecret),
    );

    // The resolver cutover deploys (and on fee-juice envs funds) the account; the service never does.
    const { initializationStatus } = await wallet.getContractMetadata(account.address);
    if (initializationStatus !== ContractInitializationStatus.INITIALIZED) {
      throw new Error(`resolver L2 account ${account.address} is not deployed — run the resolver cutover first`);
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
        AztecAddress.fromStringUnsafe(record.recipientL2Address),
        Fr.fromString(record.sharedSecret),
        EthAddress.fromString(record.recoveryAddress),
        EthAddress.fromString(record.depositPool),
        EthAddress.fromString(record.depositFeeStore),
        true, // CCIP resolutions always produce resweepable SIPAs.
      )
      .send({ from: this.account!.address, fee: { paymentMethod: this.paymentMethod } });
    this.log.info(`broadcast sipa ${record.sipa}`);
    return receipt.txHash;
  }
}
