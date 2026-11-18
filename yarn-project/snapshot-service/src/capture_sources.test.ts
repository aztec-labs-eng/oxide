import { L1ContractsNames } from '@aztec/ethereum/l1-contract-addresses';
import { EthAddress } from '@aztec/foundation/eth-address';
import { jsonStringify } from '@aztec/foundation/json-rpc';
import { makeBackoff } from '@aztec/foundation/retry';
import { AztecAddress } from '@aztec/stdlib/aztec-address';

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import { InboxMessageScanner, createCaptureSources } from './capture_sources.js';

const NODE_URL = 'https://node.test';
const L1_RPC_URL = 'https://l1.test';
const API_KEY = 'secret-key-value';
const L1_RPC_URL_WITH_KEY = `https://l1.test/v3/${API_KEY}`;

// An empty batch answer makes the first node read fail, so the wiring stops before it reads L1.
const emptyAnswer = (): Promise<Response> => answer([]);

function answer(body: unknown): Promise<Response> {
  const text = jsonStringify(body);
  return Promise.resolve({
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'application/json' : null) },
    text: () => Promise.resolve(text),
    json: () => Promise.resolve(JSON.parse(text)),
  } as unknown as Response);
}

// The node reports chain 31337, and the L1 RPC reports chain 1.
function mismatchedChains(url: unknown, init?: RequestInit): Promise<Response> {
  const request = JSON.parse(init!.body as string);
  if (url !== NODE_URL) {
    return answer({ jsonrpc: '2.0', id: request.id, result: '0x1' });
  }
  const nodeInfo = {
    nodeVersion: 'test',
    l1ChainId: 31337,
    rollupVersion: 1,
    l1ContractAddresses: Object.fromEntries(L1ContractsNames.map(name => [name, EthAddress.ZERO])),
    protocolContractAddresses: {
      classRegistry: AztecAddress.ZERO,
      feeJuice: AztecAddress.ZERO,
      instanceRegistry: AztecAddress.ZERO,
      multiCallEntrypoint: AztecAddress.ZERO,
    },
    realProofs: false,
    txsLimits: { gas: { daGas: 0, l2Gas: 0 } },
  };
  return answer([].concat(request).map((call: { id: number }) => ({ jsonrpc: '2.0', id: call.id, result: nodeInfo })));
}

describe('createCaptureSources', () => {
  let fetchSpy: jest.SpiedFunction<typeof fetch>;

  beforeEach(() => {
    fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(emptyAnswer);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  async function nodeRequest(nodeApiKey?: string): Promise<{ headers: Record<string, string>; error: unknown }> {
    const error = await createCaptureSources(NODE_URL, L1_RPC_URL, nodeApiKey).catch((err: unknown) => err);
    expect(fetchSpy.mock.calls[0][0]).toBe(NODE_URL);
    const headers = (fetchSpy.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    return { headers, error };
  }

  it('sends the node api key as an x-api-key header', async () => {
    const { headers, error } = await nodeRequest(API_KEY);

    expect(headers['x-api-key']).toBe(API_KEY);
    expect(String(error)).not.toContain(API_KEY);
  });

  it('sends no api key header without a key', async () => {
    const { headers } = await nodeRequest();

    expect(Object.keys(headers).map(name => name.toLowerCase())).not.toContain('x-api-key');
  });

  it('names no L1 RPC URL when the chains differ, because the URL can hold a key', async () => {
    fetchSpy.mockImplementation(mismatchedChains);

    const error = await createCaptureSources(NODE_URL, L1_RPC_URL_WITH_KEY).catch((err: unknown) => err);

    expect(String(error)).toContain('L1 RPC reports chain id 1, but the node reports 31337');
    expect(String(error)).not.toContain('l1.test');
  });
});

describe('InboxMessageScanner', () => {
  type Inbox = ConstructorParameters<typeof InboxMessageScanner>[0];
  type Logs = Awaited<ReturnType<Inbox['getMessageSentEvents']>>;

  const log = (index: bigint) => ({ args: { index }, l1BlockNumber: index }) as unknown as Logs[number];

  it('reads a page again after the L1 RPC fails once', async () => {
    const getMessageSentEvents = jest
      .fn<Inbox['getMessageSentEvents']>()
      .mockRejectedValueOnce(new Error('HTTP 429'))
      .mockResolvedValueOnce([log(1n)]);
    const scanner = new InboxMessageScanner({ getMessageSentEvents }, () => makeBackoff([0]));

    const messages = await scanner.getMessages(100n, 200n);

    expect(messages.map(message => message.index)).toEqual([1n]);
    expect(getMessageSentEvents).toHaveBeenCalledTimes(2);
  });

  it('stops when the L1 RPC keeps failing', async () => {
    const getMessageSentEvents = jest.fn<Inbox['getMessageSentEvents']>().mockRejectedValue(new Error('HTTP 429'));
    const scanner = new InboxMessageScanner({ getMessageSentEvents }, () => makeBackoff([0]));

    await expect(scanner.getMessages(100n, 200n)).rejects.toThrow('HTTP 429');
    expect(getMessageSentEvents).toHaveBeenCalledTimes(2);
  });
});
