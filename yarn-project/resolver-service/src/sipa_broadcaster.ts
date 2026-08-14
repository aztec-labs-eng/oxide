import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { type AztecNode, createAztecNodeClient, waitForNode } from '@aztec/aztec.js/node';
import { getFeeJuiceBalance } from '@aztec/aztec.js/utils';
import { type AccountManager, ContractInitializationStatus } from '@aztec/aztec.js/wallet';
import { createLogger } from '@aztec/foundation/log';
import type { TxHash } from '@aztec/stdlib/tx';
import { EmbeddedWallet } from '@aztec/wallets/embedded';

import { SIPABroadcasterContract } from '@oxide/noir-contracts.js/SIPABroadcaster';
import { deriveSchnorrSigningKey } from '@oxide/oxide-client/account_keys.js';

import type { SipaBroadcasterConfig } from './config.js';
import type { ResolutionRecord } from './resolver_store.js';

/**
 * Broadcasts a funded SIPA to L2 such that both the relayers and the recipient are able to find it.
 * Every broadcast is paid from the resolver account's own fee-juice balance, bridged by the cutover.
 */
export class SipaBroadcaster {
  private readonly log = createLogger('oxide:resolver:sipa-broadcaster');
  private wallet?: EmbeddedWallet;
  private account?: AccountManager;
  private node?: AztecNode;
  private initPromise?: Promise<void>;

  constructor(private readonly config: SipaBroadcasterConfig) {}

  private async init(): Promise<void> {
    const node = createAztecNodeClient(this.config.aztecNodeUrl);
    await waitForNode(node);
    const info = await node.getNodeInfo();
    const wallet = await EmbeddedWallet.create(node, { ephemeral: true, pxe: { proverEnabled: info.realProofs } });

    const accountSecret = Fr.fromString(this.config.accountSecret);
    const account = await wallet.createSchnorrAccount(
      accountSecret,
      Fr.fromString(this.config.accountSalt),
      deriveSchnorrSigningKey(accountSecret),
    );

    // The resolver cutover deploys the account and bridges it fee juice; the service never does.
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
    this.node = node;
  }

  private ensureInit(): Promise<void> {
    return (this.initPromise ??= this.init());
  }

  /** Fee-juice balance of the broadcast account, in base units. Initializes the wallet on first call. */
  async feeJuiceBalance(): Promise<bigint> {
    await this.ensureInit();
    return getFeeJuiceBalance(this.account!.address, this.node!);
  }

  /** Returns the L2 tx hash so the watcher can later prune the record once the tx finalizes. */
  async broadcast(record: ResolutionRecord): Promise<TxHash> {
    await this.ensureInit();
    const broadcaster = SIPABroadcasterContract.at(this.config.sipaBroadcasterAddress, this.wallet!);
    const { receipt } = await broadcaster.methods
      .broadcast_sipa(
        AztecAddress.fromStringUnsafe(record.recipientL2Address),
        Fr.fromString(record.sharedSecretSalt),
        record.recoveryAddress,
        record.depositPool,
        record.depositFeeStore,
        true, // CCIP resolutions always produce resweepable SIPAs.
      )
      .send({ from: this.account!.address });
    this.log.info(`broadcast sipa ${record.sipa}`);
    return receipt.txHash;
  }
}
