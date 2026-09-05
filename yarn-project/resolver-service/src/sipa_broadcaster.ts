import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { type AztecNode, waitForNode } from '@aztec/aztec.js/node';
import { getFeeJuiceBalance } from '@aztec/aztec.js/utils';
import { type AccountManager, ContractInitializationStatus } from '@aztec/aztec.js/wallet';
import type { EthAddress } from '@aztec/foundation/eth-address';
import { createLogger } from '@aztec/foundation/log';
import type { TxHash } from '@aztec/stdlib/tx';
import { EmbeddedWallet } from '@aztec/wallets/embedded';

import { encodeDepositIntentData, encodeIntentPayload } from '@oxide/l1-contracts';
import { SIPABroadcasterContract } from '@oxide/noir-contracts.js/SIPABroadcaster';
import { deriveSchnorrSigningKey } from '@oxide/oxide-client/account_keys.js';
import { createNodeClient } from '@oxide/oxide-lib/aztec_node_client.js';
import { type SipaIntentBroadcaster, packIntentPayload } from '@oxide/oxide-lib/intent_payload.js';

import { keccak256 } from 'viem';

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

  constructor(
    private readonly config: SipaBroadcasterConfig,
    /** The deposit implementation serving a rollup version. Per version, because the implementation is what fixes
     *  the pool a clone settles into, so a record must be broadcast against its own version's. */
    private readonly depositSIPAImplementationFor: (rollupVersion: bigint) => Promise<EthAddress>,
  ) {}

  private async init(): Promise<void> {
    const node = createNodeClient({ url: this.config.aztecNodeUrl, apiKey: this.config.aztecNodeApiKey });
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
    // A CCIP resolution's deposit intent is the recipient commitment alone, with no proofs. The SIPA address commits
    // to the intent hash carried as two big-endian u128 limbs; the opaque payload rides the broadcast for the sweep.
    const intentData = encodeDepositIntentData(record.recipientCommitment);
    const intentHash = BigInt(keccak256(intentData));
    const depositSIPAImplementation = await this.depositSIPAImplementationFor(record.rollupVersion);
    const { tier, bytesLen, fields } = packIntentPayload(
      Buffer.from(encodeIntentPayload(intentData, '0x').slice(2), 'hex'),
    );
    const broadcaster: SipaIntentBroadcaster = SIPABroadcasterContract.at(
      this.config.sipaBroadcasterAddress,
      this.wallet!,
    );
    const { receipt } = await broadcaster.methods[tier.method](
      AztecAddress.fromStringUnsafe(record.recipientL2Address),
      Fr.fromString(record.sharedSecretSalt),
      intentHash >> 128n,
      intentHash & ((1n << 128n) - 1n),
      depositSIPAImplementation,
      record.recoveryAddress,
      record.depositPool,
      record.depositFeeStore,
      true, // CCIP resolutions always produce resweepable SIPAs.
      bytesLen,
      fields,
    ).send({ from: this.account!.address });
    this.log.info(`broadcast sipa ${record.sipa}`);
    return receipt.txHash;
  }
}
