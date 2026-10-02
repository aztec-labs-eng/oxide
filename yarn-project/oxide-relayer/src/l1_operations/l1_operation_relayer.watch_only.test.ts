import { AztecAddress } from '@aztec/aztec.js/addresses';
import type { AztecNode } from '@aztec/aztec.js/node';
import { EthAddress } from '@aztec/foundation/eth-address';

import { afterEach, describe, expect, it, jest } from '@jest/globals';
import type { PublicClient } from 'viem';

import type { ChainlinkPriceOracle } from '../price_oracle/chainlink_price_oracle.js';
import type { StateStore } from '../state/types.js';
import { L1OperationRelayer } from './l1_operation_relayer.js';
import { L1OperationSyncer } from './l1_operation_syncer.js';
import type { WithdrawalCompletion } from './withdrawal_completion.js';

afterEach(() => {
  jest.restoreAllMocks();
});

describe('watch-only L1 operation relayer', () => {
  it('runs discovery without a sanctions list or transaction queue', async () => {
    const sync = jest.spyOn(L1OperationSyncer.prototype, 'runOnce').mockResolvedValue({ discovered: 1, markedPending: 0 });
    const relayer = L1OperationRelayer.create({
      node: {} as AztecNode,
      publicClient: {} as PublicClient,
      store: {} as StateStore,
      broadcaster: AztecAddress.fromStringUnsafe(`0x${'11'.repeat(32)}`),
      payoutTokens: [EthAddress.ZERO],
      watchedTokens: [],
      l1OperationsSubmission: { retryBackoffMs: 1_000, maxPendingAgeMs: 10_000 },
      withdrawalCompletion: {} as WithdrawalCompletion,
      priceOracle: {} as ChainlinkPriceOracle,
      disableExecution: true,
    });

    await expect(relayer.runOnce()).resolves.toBeUndefined();
    expect(sync).toHaveBeenCalledTimes(1);
  });
});
