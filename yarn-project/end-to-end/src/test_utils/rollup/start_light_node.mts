import { getPublicClient } from '@aztec-labs/ethereum/client';
import { RollupContract, TempCheckpointLogField } from '@aztec-labs/ethereum/contracts';
import { CheckpointNumber } from '@aztec-labs/foundation/branded-types';

import { once } from 'node:events';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { type Hex, toHex } from 'viem';
import { foundry } from 'viem/chains';

interface LightL1 {
  fixture: { addresses: { rollupAddress: Hex } };
  chain: { setStorageAt(address: Hex, slot: bigint, value: Hex): Promise<void> };
  settleCheckpoint(checkpoint: bigint, archive: bigint, outHash: bigint, timestamp: number): Promise<void>;
}

const [, , sdkPath, ...addresses] = process.argv;
const require = createRequire(join(sdkPath, 'package.json'));
const { AztecAddress } = (await import(
  pathToFileURL(require.resolve('@aztec-labs/aztec.js/addresses')).href
)) as typeof import('@aztec-labs/aztec.js/addresses');
const { startWorld } = (await import(pathToFileURL(join(sdkPath, 'test/lightnode/world.ts')).href)) as {
  startWorld(options: {
    funded: InstanceType<typeof AztecAddress>[];
  }): Promise<{ nodeUrl: string; l1Url: string; l1: LightL1; stop(): Promise<void> }>;
};
const disconnected = once(process, 'disconnect');
const world = await startWorld({ funded: addresses.map(address => AztecAddress.fromStringUnsafe(address)) });

try {
  const { l1, l1Url } = world;
  const client = getPublicClient({ l1RpcUrls: [l1Url], l1ChainId: foundry.id });
  const rollup = new RollupContract(client, l1.fixture.addresses.rollupAddress);
  const slotsPerEpoch = BigInt(await rollup.getEpochDuration());
  const settleCheckpoint = l1.settleCheckpoint.bind(l1);
  l1.settleCheckpoint = async (checkpoint, ...args) => {
    // The light node puts each checkpoint in its own epoch. Store the L1 slot for that epoch.
    const slot = await rollup.getTempCheckpointLogStorageSlot(
      CheckpointNumber(Number(checkpoint)),
      TempCheckpointLogField.SlotNumber,
    );
    await l1.chain.setStorageAt(rollup.address, slot, toHex(checkpoint * slotsPerEpoch, { size: 32 }));
    await settleCheckpoint(checkpoint, ...args);
  };
  if (process.connected) {
    process.send?.({ nodeUrl: world.nodeUrl, l1Url: world.l1Url });
  }
  await disconnected;
} finally {
  await world.stop();
}
