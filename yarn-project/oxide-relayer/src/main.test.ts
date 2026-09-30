import { EthAddress } from '@aztec/foundation/eth-address';

import { describe, expect, it } from '@jest/globals';

import { assertSimulateV1Supported, readPayoutToken, readUnderlyingToken } from './main.js';

const READ_RPC_URL = 'https://eth-mainnet.example.com/v2/secret-api-key';

function clientAnsweringWith(outcome: Promise<unknown>) {
  return { simulateBlocks: () => outcome } as unknown as Parameters<typeof assertSimulateV1Supported>[0];
}

describe('assertSimulateV1Supported', () => {
  it('passes when the read RPC answers the probe', async () => {
    await expect(
      assertSimulateV1Supported(clientAnsweringWith(Promise.resolve([{ calls: [] }])), READ_RPC_URL),
    ).resolves.toBeUndefined();
  });

  it('fails startup on a method-not-found error, naming the host but not the URL', async () => {
    const error = Object.assign(new Error('the method eth_simulateV1 does not exist/is not available'), {
      code: -32601,
    });
    await expect(assertSimulateV1Supported(clientAnsweringWith(Promise.reject(error)), READ_RPC_URL)).rejects.toThrow(
      'l1-operations mode needs a read RPC that supports eth_simulateV1; eth-mainnet.example.com answered: ' +
        'the method eth_simulateV1 does not exist/is not available',
    );
    await expect(
      assertSimulateV1Supported(clientAnsweringWith(Promise.reject(error)), READ_RPC_URL),
    ).rejects.not.toThrow('secret-api-key');
  });

  it('fails startup on a plain-text HTTP error', async () => {
    await expect(
      assertSimulateV1Supported(
        clientAnsweringWith(Promise.reject(new Error('HTTP request failed. Status: 403 only core evm requests'))),
        READ_RPC_URL,
      ),
    ).rejects.toThrow('eth-mainnet.example.com answered: HTTP request failed. Status: 403 only core evm requests');
  });
});

describe('readPayoutToken', () => {
  const executor = EthAddress.random();
  const asset = EthAddress.random();
  const portalUnderlying = EthAddress.random();

  /** Answers `ASSET()` on the executor and `decimals()` on every other address. */
  function fakeClient(decimals: number, executorAsset: EthAddress = asset) {
    return {
      readContract: ({ address, functionName }: { address: string; functionName: string }) => {
        if (EthAddress.fromString(address).equals(executor)) {
          expect(functionName).toBe('ASSET');
          return Promise.resolve(executorAsset.toString());
        }
        expect(functionName).toBe('decimals');
        expect(EthAddress.fromString(address).equals(executorAsset)).toBe(true);
        return Promise.resolve(decimals);
      },
    } as unknown as Parameters<typeof readPayoutToken>[0];
  }

  it('returns an 18-decimal withdrawal executor asset', async () => {
    await expect(readPayoutToken(fakeClient(18), executor)).resolves.toEqual(asset);
  });

  it('returns the executor asset, not the portal underlying, when the two differ', async () => {
    const portal = EthAddress.random();
    const client = {
      readContract: ({ address, functionName }: { address: string; functionName: string }) => {
        if (functionName === 'decimals') {
          return Promise.resolve(18);
        }
        const answer = EthAddress.fromString(address).equals(portal) ? portalUnderlying : asset;
        return Promise.resolve(answer.toString());
      },
    } as unknown as Parameters<typeof readPayoutToken>[0];
    const payoutToken = await readPayoutToken(client, executor);
    expect(payoutToken).toEqual(asset);
    expect(payoutToken.equals(portalUnderlying)).toBe(false);
  });

  it('fails startup on a withdrawal executor asset with other decimals', async () => {
    await expect(readPayoutToken(fakeClient(6), executor)).rejects.toThrow(
      `withdrawal executor asset ${asset.toString()} has 6 decimals; the relayer prices payouts as 18-decimal USD`,
    );
  });
});

describe('readUnderlyingToken', () => {
  const underlying = EthAddress.random();
  const portal = { getUnderlying: () => Promise.resolve(underlying) };
  const clientWithDecimals = (decimals: number) =>
    ({ readContract: () => Promise.resolve(decimals) }) as unknown as Parameters<typeof readUnderlyingToken>[0];

  it('returns an 18-decimal portal underlying and reads only that token', async () => {
    const read: string[] = [];
    const client = {
      readContract: ({ address, functionName }: { address: string; functionName: string }) => {
        read.push(`${functionName}@${EthAddress.fromString(address).toString()}`);
        return Promise.resolve(18);
      },
    } as unknown as Parameters<typeof readUnderlyingToken>[0];
    await expect(readUnderlyingToken(client, portal)).resolves.toEqual(underlying);
    expect(read).toEqual([`decimals@${underlying.toString()}`]);
  });

  it('fails startup on a portal underlying with other decimals', async () => {
    await expect(readUnderlyingToken(clientWithDecimals(6), portal)).rejects.toThrow(
      `portal underlying ${underlying.toString()} has 6 decimals; the relayer prices payouts as 18-decimal USD`,
    );
  });
});
