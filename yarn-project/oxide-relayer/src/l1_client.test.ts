import { describe, expect, it, jest } from '@jest/globals';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { createRoutingTransport } from './l1_client.js';

/** A JSON-RPC stub that records the methods it serves and answers every request with a canned result. */
function makeRpcStub(result: unknown) {
  const methods: string[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => (body += chunk));
    req.on('end', () => {
      const parsed = JSON.parse(body);
      methods.push(parsed.method);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result }));
    });
  });
  return {
    methods,
    start: () =>
      new Promise<string>(resolve =>
        server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)),
      ),
    stop: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

describe('createRoutingTransport', () => {
  jest.setTimeout(15_000);

  it('routes eth_sendRawTransaction to the submission RPC and everything else to the L1 RPC', async () => {
    const l1 = makeRpcStub('0x1');
    const submission = makeRpcStub('0xsubmitted');
    const [l1Url, submissionUrl] = await Promise.all([l1.start(), submission.start()]);
    try {
      const transport = createRoutingTransport(l1Url, submissionUrl)({ chain: undefined });

      const blockNumber = await transport.request({ method: 'eth_blockNumber' });
      const gasPrice = await transport.request({ method: 'eth_gasPrice' });
      const sent = await transport.request({ method: 'eth_sendRawTransaction', params: ['0x00'] });

      expect(blockNumber).toBe('0x1');
      expect(gasPrice).toBe('0x1');
      expect(sent).toBe('0xsubmitted');
      expect(l1.methods).toEqual(['eth_blockNumber', 'eth_gasPrice']);
      expect(submission.methods).toEqual(['eth_sendRawTransaction']);
    } finally {
      await Promise.all([l1.stop(), submission.stop()]);
    }
  });
});
