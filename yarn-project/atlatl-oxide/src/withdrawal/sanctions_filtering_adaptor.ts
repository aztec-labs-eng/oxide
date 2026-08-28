import { EthAddress } from '@aztec/foundation/eth-address';

import {
  BuildPortalCalldataResult,
  DecodedMessage,
  DiscoveredMessage,
  ObservedTx,
  PortalAdaptor,
  TxRef,
  WithdrawalPortalContext,
} from '@atlatl/atlatl-js/withdrawal_processor/index.js';

export class SanctionsFilteringAdaptor implements PortalAdaptor {
  constructor(
    private readonly adaptor: PortalAdaptor,
    private readonly isCompliant: (address: EthAddress) => Promise<boolean>,
  ) {}

  decodeMessages(tx: ObservedTx, portal: WithdrawalPortalContext): DecodedMessage[] {
    return this.adaptor.decodeMessages(tx, portal);
  }

  async buildPortalCalldata(
    tx: TxRef,
    message: DiscoveredMessage,
    portalContext: WithdrawalPortalContext,
  ): Promise<BuildPortalCalldataResult> {
    let compliant: boolean;
    try {
      compliant = await this.isCompliant(message.l1Recipient);
    } catch (error: any) {
      // A failed screening call (e.g. a network error) is transient — retry rather than drop the job.
      return { status: 'retry', reason: `Sanctions screening failed: ${error.message}` };
    }
    // A non-compliant recipient errors out so the job is dropped.
    if (!compliant) {
      return { status: 'error', reason: `Recipient ${message.l1Recipient} failed sanctions screening` };
    }
    return await this.adaptor.buildPortalCalldata(tx, message, portalContext);
  }
}
