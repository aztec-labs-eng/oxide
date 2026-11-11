import { EthAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';

import { encodePlainWithdrawalPayload } from '@oxide/oxide-lib/plain_withdrawal_executor.js';
import type { WithdrawalFinalizationData } from '@oxide/oxide-lib/withdrawal_finalization_data.js';

import { describe, expect, it } from '@jest/globals';

import type { L1OperationBroadcaster } from './broadcaster_calls.js';
import { buildFinalizationRequestOperation } from './withdrawal_finalization_request.js';

const finalizationData: WithdrawalFinalizationData = {
  executor: EthAddress.random(),
  amount: 1000n,
  proverTip: 100n,
  randomness: Fr.random(),
  withdrawalSignature: { sLo: Fr.ONE, sHi: Fr.ONE, rLo: Fr.ONE, rHi: Fr.ONE },
  userPayload: encodePlainWithdrawalPayload({ recipient: EthAddress.random(), relayerTip: 3n }),
};
const broadcaster = {} as L1OperationBroadcaster;

describe('buildFinalizationRequestOperation', () => {
  it('targets the portal when no target is set', () => {
    const portal = EthAddress.random();
    const operation = buildFinalizationRequestOperation(
      { broadcaster, portal, payoutToken: EthAddress.random() },
      finalizationData,
    );
    expect(operation.target.equals(portal)).toBe(true);
  });

  it('targets the contract that forwards the withdrawal to the portal when it is set', () => {
    const target = EthAddress.random();
    const operation = buildFinalizationRequestOperation(
      { broadcaster, portal: EthAddress.random(), target, payoutToken: EthAddress.random() },
      finalizationData,
    );
    expect(operation.target.equals(target)).toBe(true);
  });
});
