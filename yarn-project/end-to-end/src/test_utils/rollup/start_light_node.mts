import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { getPublicClient } from '@aztec-labs/ethereum/client';
import { RollupContract, TempCheckpointLogField } from '@aztec-labs/ethereum/contracts';
import { CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { createNamespacedSafeJsonRpcServer, startHttpRpcServer } from '@aztec-labs/foundation/json-rpc/server';
import { AztecNodeApiSchema } from '@aztec-labs/stdlib/interfaces/client';

import { once } from 'node:events';
import { toHex } from 'viem';
import { foundry } from 'viem/chains';

import { startLightL1 } from './light_node/l1.js';
import { createLightNode } from './light_node/node.js';

const addresses = process.argv.slice(2).map(value => AztecAddress.fromStringUnsafe(value));
const disconnected = once(process, 'disconnect');
const l1 = await startLightL1();

try {
  const l1Url = l1.url;
  const client = getPublicClient({ l1RpcUrls: [l1Url], l1ChainId: foundry.id });
  const rollup = new RollupContract(client, l1.fixture.addresses.rollupAddress);
  const slotsPerEpoch = BigInt(await rollup.getEpochDuration());
  const settleCheckpoint = l1.settleCheckpoint.bind(l1);
  l1.settleCheckpoint = async (checkpoint, ...args) => {
    // The light node puts each checkpoint in its own epoch. Store the L1 slot for that epoch.
    const slot = await rollup.getTempCheckpointLogStorageSlot(
      CheckpointNumber.fromBigInt(checkpoint),
      TempCheckpointLogField.SlotNumber,
    );
    await l1.chain.setStorageAt(rollup.address, slot, toHex(checkpoint * slotsPerEpoch, { size: 32 }));
    await settleCheckpoint(checkpoint, ...args);
  };

  const light = await createLightNode(l1, undefined, addresses);
  try {
    const rpc = createNamespacedSafeJsonRpcServer({ aztec: [light.node, AztecNodeApiSchema] } as never, {
      maxBodySizeBytes: '50mb',
    });
    const server = await startHttpRpcServer(rpc, { host: '127.0.0.1', port: 0 });
    try {
      if (process.connected) {
        process.send?.({ nodeUrl: `http://127.0.0.1:${server.port}`, l1Url });
      }
      await disconnected;
    } finally {
      server.close();
    }
  } finally {
    await light.stop();
  }
} finally {
  await l1.close();
}
