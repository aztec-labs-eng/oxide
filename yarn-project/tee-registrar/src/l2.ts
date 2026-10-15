import { Fr } from '@aztec-labs/aztec.js/fields';
import { waitForL1ToL2MessageReady } from '@aztec-labs/aztec.js/messaging';
import { createAztecNodeClient } from '@aztec-labs/aztec.js/node';
import { type JsonRpcFetch, makeFetch } from '@aztec-labs/foundation/json-rpc/client';

import type { L2MessagePort } from './registrar.js';

const MESSAGE_TIMEOUT_SECONDS = 10 * 60;

function aztecNode(url: string) {
  const apiKey = process.env.AZTEC_NODE_API_KEY?.trim();
  if (!apiKey) return createAztecNodeClient(url);
  const base = makeFetch([1, 2, 3], false);
  const authenticated: JsonRpcFetch = (host, body, headers, noRetry) =>
    base(host, body, { ...headers, 'x-api-key': apiKey }, noRetry);
  return createAztecNodeClient(url, { fetch: authenticated });
}

/** Reads the L2 that receives the TeeRegistry's registration messages. It sends no L2 transaction. */
export class L2MessageAdapter implements L2MessagePort {
  private readonly node: ReturnType<typeof createAztecNodeClient>;

  constructor(
    nodeUrl: string,
    private readonly l1ChainId: number,
    private readonly rollupVersion: string,
  ) {
    this.node = aztecNode(nodeUrl);
  }

  async assertTopology(): Promise<void> {
    const info = await this.node.getNodeInfo();
    if (info.l1ChainId !== this.l1ChainId || String(info.rollupVersion) !== this.rollupVersion) {
      throw new Error('Aztec node serves another L2 than the TeeRegistry');
    }
  }

  async waitForCheckpointedMessage(messageKey: string): Promise<void> {
    const ready = await waitForL1ToL2MessageReady(this.node, Fr.fromHexString(messageKey), {
      timeoutSeconds: MESSAGE_TIMEOUT_SECONDS,
      chainTip: 'checkpointed',
    });
    if (!ready) throw new Error(`registration message ${messageKey} is not in a checkpointed L2 block`);
  }
}
