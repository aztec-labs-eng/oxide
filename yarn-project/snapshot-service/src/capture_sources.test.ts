import { makeBackoff } from '@aztec-labs/foundation/retry';

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import { InboxMessageScanner, createCaptureSources } from './capture_sources.js';

const NODE_URL = 'https://node.test';
const L1_RPC_URL = 'https://l1.test';
const API_KEY = 'secret-key-value';

// An empty batch answer makes the first node read fail, so the wiring stops before it reads L1.
const emptyAnswer = (): Promise<Response> =>
  Promise.resolve({
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: { get: () => null },
    text: () => Promise.resolve('[]'),
    json: () => Promise.resolve([]),
  } as unknown as Response);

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
