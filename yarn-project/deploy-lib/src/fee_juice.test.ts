import { ContractInitializationStatus } from '@aztec/aztec.js/wallet';

import { beforeEach, describe, expect, it, jest } from '@jest/globals';

const FJ = 10n ** 18n;
let l2Balance = 0n;
const bridgeTokensPublic = jest.fn((_to: unknown, amount: bigint, _mint: boolean) =>
  Promise.resolve({ claimAmount: amount, claimSecret: '0x01', messageHash: '0x02', messageLeafIndex: 3n }),
);
const sendTx = jest.fn((_payload: unknown, _opts: unknown) =>
  Promise.resolve({ receipt: { txHash: '0xabc', blockNumber: 7 } }),
);
const deploySend = jest.fn(() => Promise.resolve({ receipt: { txHash: '0xdef', blockNumber: 8 } }));

jest.unstable_mockModule('@aztec/aztec.js/utils', () => ({ getFeeJuiceBalance: () => Promise.resolve(l2Balance) }));
jest.unstable_mockModule('@aztec/aztec.js/ethereum', () => ({
  L1FeeJuicePortalManager: { new: () => Promise.resolve({ bridgeTokensPublic }) },
}));
jest.unstable_mockModule('@aztec/aztec.js/messaging', () => ({ waitForL1ToL2MessageReady: () => Promise.resolve() }));
jest.unstable_mockModule('@aztec/aztec.js/fee', () => ({
  FeeJuicePaymentMethodWithClaim: class {
    getExecutionPayload = () => Promise.resolve('claim-payload');
  },
}));

const fj = await import('./fee_juice.js');
type FeeJuicePendingClaim = import('./fee_juice.js').FeeJuicePendingClaim;
type Opts = Parameters<typeof fj.ensureAccountFunded>[4];

const { INITIALIZED, UNINITIALIZED } = ContractInitializationStatus;
const PENDING = { claimAmount: '1', claimSecret: '0x01', messageHash: '0x02', messageLeafIndex: '3' };
const ALIAS = { bridgeAmount: fj.ALIAS_FEE_JUICE_BRIDGE_AMOUNT, minBalance: fj.ALIAS_FEE_JUICE_MIN_BALANCE };

async function fund(
  balance: bigint,
  init: boolean,
  status: ContractInitializationStatus,
  opts: Opts,
  pending?: FeeJuicePendingClaim,
) {
  l2Balance = balance * FJ;
  const claims = { location: 'memory', claim: pending };
  const store = {
    location: claims.location,
    get: () => Promise.resolve(claims.claim),
    set: (c: FeeJuicePendingClaim) => Promise.resolve(void (claims.claim = c)),
    clear: () => Promise.resolve(void (claims.claim = undefined)),
  };
  const account = {
    address: 'recipient',
    hasInitializer: () => Promise.resolve(init),
    getDeployMethod: () => Promise.resolve({ send: deploySend }),
  };
  const ctx = {
    node: { getNodeInfo: () => Promise.resolve({ l1ContractAddresses: { feeJuiceAddress: '0xfee' } }) },
    wallet: { getContractMetadata: () => Promise.resolve({ initializationStatus: status }), sendTx },
    l1Client: { account: { address: '0xdeployer' }, readContract: () => Promise.resolve(1000n * FJ) },
  };
  await fj.ensureAccountFunded('acct', account as never, ctx as never, store, opts);
  return claims.claim;
}

describe('ensureAccountFunded', () => {
  let logs: string[];
  beforeEach(() => {
    jest.clearAllMocks();
    logs = [];
    jest.spyOn(console, 'log').mockImplementation((line: string) => void logs.push(line));
  });

  it.each([47n, 50n, 100n])('topUp bridges and claims for a deployed account at %i FJ', async balance => {
    expect(await fund(balance, true, INITIALIZED, { bridgeAmount: 100n * FJ, topUp: true })).toBeUndefined();
    expect(bridgeTokensPublic).toHaveBeenCalledWith('recipient', 100n * FJ, false);
    expect(sendTx).toHaveBeenCalledWith('claim-payload', { from: 'recipient' });
  });

  it('topUp resumes a pending claim without a new bridge', async () => {
    expect(await fund(100n, true, INITIALIZED, { topUp: true }, PENDING)).toBeUndefined();
    expect(bridgeTokensPublic).not.toHaveBeenCalled();
    expect(sendTx).toHaveBeenCalledTimes(1);
  });

  it('only warns for a deployed account below 50 FJ without topUp', async () => {
    await fund(47n, true, INITIALIZED, {});
    expect(bridgeTokensPublic).not.toHaveBeenCalled();
    expect(sendTx).not.toHaveBeenCalled();
    expect(logs.some(line => line.includes(`WARNING: balance is below ${50n * FJ}`))).toBe(true);
  });

  it.each([
    [47n, 1],
    [50n, 0],
  ])('deploys an uninitialized account at %i FJ with %i bridges', async (balance, bridges) => {
    await fund(balance, true, UNINITIALIZED, {});
    expect(bridgeTokensPublic).toHaveBeenCalledTimes(bridges);
    expect(deploySend).toHaveBeenCalledTimes(1);
  });

  it.each([
    [10n, 0],
    [0n, 1],
  ])('funds an alias at %i FJ with %i bridges', async (balance, bridges) => {
    await fund(balance, false, UNINITIALIZED, ALIAS);
    expect(bridgeTokensPublic).toHaveBeenCalledTimes(bridges);
    expect(sendTx).toHaveBeenCalledTimes(bridges);
  });
});
