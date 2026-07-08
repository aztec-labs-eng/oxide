import { EthAddress } from '@aztec/foundation/eth-address';

import {
  BuildProcessDataResult,
  DecodedMessage,
  ObservedTx,
  PortalAdaptor,
  PortalContext,
  TxRef,
} from '@atlatl/atlatl-js/withdrawal_processor/index.js';

export class SanctionsFilteringAdaptor implements PortalAdaptor {
  constructor(
    private readonly adaptor: PortalAdaptor,
    private readonly isCompliant: (address: EthAddress) => Promise<boolean>,
  ) {}

  async decodeMessages(tx: ObservedTx, portal: PortalContext): Promise<DecodedMessage[]> {
    const messages = await this.adaptor.decodeMessages(tx, portal);

    const filtered = [];
    for (const message of messages) {
      if (await this.isCompliant(message.l1Recipient)) {
        filtered.push(message);
      }
    }
    return filtered;
  }

  async buildProcessData(
    tx: TxRef,
    withdrawalIndex: number,
    portalContext: PortalContext,
  ): Promise<BuildProcessDataResult> {
    return await this.adaptor.buildProcessData(tx, withdrawalIndex, portalContext);
  }
}
