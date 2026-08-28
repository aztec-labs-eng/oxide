import { describe, expect, it } from '@jest/globals';

import { startHealthServer } from './health_server.js';

describe('watcher health server', () => {
  it('reports readiness from the watcher heartbeat condition', async () => {
    let ready = false;
    const running = await startHealthServer('127.0.0.1', 0, () => Promise.resolve(ready));
    const url = `http://127.0.0.1:${running.port}`;
    try {
      const unavailable = await fetch(`${url}/health`);
      expect(unavailable.status).toBe(503);
      expect(await unavailable.json()).toEqual({ status: 'unavailable' });

      ready = true;
      const healthy = await fetch(`${url}/health`);
      expect(healthy.status).toBe(200);
      expect(await healthy.json()).toEqual({ status: 'ok' });

      const missing = await fetch(`${url}/missing`);
      expect(missing.status).toBe(404);
    } finally {
      await running.close();
    }
  });
});
