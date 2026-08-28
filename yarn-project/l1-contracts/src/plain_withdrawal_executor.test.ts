import { EthAddress } from '@aztec/foundation/eth-address';

import { describe, expect, it, jest } from '@jest/globals';

import { OxidePortalContract } from './oxide_portal.js';
import { PlainWithdrawalExecutorContract, assertPlainWithdrawalExecutorBinding } from './plain_withdrawal_executor.js';

describe('PlainWithdrawalExecutor binding', () => {
  const setup = (
    actualPortal: EthAddress,
    actualAsset: EthAddress,
    expectedPortal: EthAddress,
    expectedAsset: EthAddress,
  ) => {
    const client = {
      readContract: jest.fn(({ functionName }: { functionName: string }) => {
        if (functionName === 'PORTAL') {
          return Promise.resolve(actualPortal.toString());
        }
        if (functionName === 'ASSET') {
          return Promise.resolve(actualAsset.toString());
        }
        if (functionName === 'UNDERLYING') {
          return Promise.resolve(expectedAsset.toString());
        }
        throw new Error(`Unexpected read ${functionName}`);
      }),
    } as any;
    return {
      executor: new PlainWithdrawalExecutorContract(client, EthAddress.random()),
      portal: new OxidePortalContract(client, expectedPortal),
    };
  };

  it('accepts the expected Portal and asset', async () => {
    const portal = EthAddress.random();
    const asset = EthAddress.random();
    const contracts = setup(portal, asset, portal, asset);

    await expect(assertPlainWithdrawalExecutorBinding(contracts.executor, contracts.portal)).resolves.toBeUndefined();
  });

  it('rejects a different Portal', async () => {
    const asset = EthAddress.random();
    const contracts = setup(EthAddress.random(), asset, EthAddress.random(), asset);

    await expect(assertPlainWithdrawalExecutorBinding(contracts.executor, contracts.portal)).rejects.toThrow(
      /pins Portal/,
    );
  });

  it('rejects a different asset', async () => {
    const portal = EthAddress.random();
    const contracts = setup(portal, EthAddress.random(), portal, EthAddress.random());

    await expect(assertPlainWithdrawalExecutorBinding(contracts.executor, contracts.portal)).rejects.toThrow(
      /pins asset/,
    );
  });
});
