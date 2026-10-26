import { afterEach, describe, expect, it } from '@jest/globals';
import type { ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { ProtocolError, type ProtocolVersion } from './protocol.js';
import { RunnerCallError, RunnerClient } from './runner_client.js';
import { type RunnerHandlers, serveRunner } from './runner_server.js';

const HELLO = {
  protocol: 1 as const,
  oxideCommit: 'a'.repeat(40),
  aztecVersion: '5.2.0',
  migrationKinds: ['inter-rollup' as const],
  recoveryKinds: ['frozen-notes' as const],
  maxNotesPerRefund: 10,
  readPaths: ['live-node' as const],
};

function fail(): Promise<never> {
  return Promise.reject(new Error('not used'));
}

const handlers: RunnerHandlers = {
  hello: (_, protocol) => Promise.resolve({ ...HELLO, protocol }),
  start: fail,
  seed: fail,
  freeze: () => Promise.reject(new Error('RollupStillCanonical')),
  capture: fail,
  detectWithdrawals: fail,
  buildRecovery: fail,
  shutdown: () => Promise.resolve({}),
};

describe('serveRunner', () => {
  async function serve(lines: string[]) {
    const input = new PassThrough();
    const output = new PassThrough();
    const written: string[] = [];
    output.on('data', chunk => written.push(...String(chunk).split('\n').filter(Boolean)));
    const served = serveRunner(handlers, { input, output, log: () => {} });
    for (const line of lines) {
      input.write(`${line}\n`);
    }
    input.end();
    const outcome = await served.then(
      () => 'resolved',
      (err: Error) => err.message,
    );
    return { outcome, responses: written.map(line => JSON.parse(line)) };
  }

  it('answers each request and stops after shutdown', async () => {
    const { outcome, responses } = await serve([
      '{"protocol":1,"id":1,"method":"hello","params":{}}',
      '{"protocol":1,"id":2,"method":"freeze","params":{"portal":"dai"}}',
      '{"protocol":1,"id":3,"method":"shutdown","params":{}}',
      '{"protocol":1,"id":4,"method":"hello","params":{}}',
    ]);
    expect(outcome).toBe('resolved');
    expect(responses).toEqual([
      { protocol: 1, id: 1, ok: true, result: HELLO },
      { protocol: 1, id: 2, ok: false, error: { message: expect.stringContaining('RollupStillCanonical') } },
      { protocol: 1, id: 3, ok: true, result: {} },
    ]);
  });

  it('answers each request in its own version', async () => {
    const { outcome, responses } = await serve([
      '{"protocol":1,"id":1,"method":"hello","params":{}}',
      '{"protocol":2,"id":2,"method":"hello","params":{}}',
      '{"protocol":2,"id":3,"method":"freeze","params":{"portal":"dai"}}',
      '{"protocol":2,"id":4,"method":"shutdown","params":{}}',
    ]);
    expect(outcome).toBe('resolved');
    expect(responses.map(r => [r.id, r.protocol, r.result?.protocol])).toEqual([
      [1, 1, 1],
      [2, 2, 2],
      [3, 2, undefined],
      [4, 2, undefined],
    ]);
  });

  it('answers a malformed request with an error and stops', async () => {
    const { outcome, responses } = await serve(['{"protocol":1,"id":1,"method":"hello","params":{"x":1}}']);
    expect(outcome).toMatch(/params of hello/);
    expect(responses).toEqual([{ protocol: 1, id: 0, ok: false, error: { message: expect.any(String) } }]);
  });

  it('fails when the host closes the stream before shutdown', async () => {
    const { outcome } = await serve(['{"protocol":1,"id":1,"method":"hello","params":{}}']);
    expect(outcome).toMatch(/before it sent shutdown/);
  });

  it('refuses to send a result that breaks its own schema', async () => {
    const broken: RunnerHandlers = { ...handlers, hello: () => Promise.resolve({ ...HELLO, oxideCommit: 'main' }) };
    const input = new PassThrough();
    const output = new PassThrough();
    const written: string[] = [];
    output.on('data', chunk => written.push(String(chunk)));
    const served = serveRunner(broken, { input, output, log: () => {} });
    input.end('{"protocol":1,"id":1,"method":"hello","params":{}}\n');
    await expect(served).rejects.toThrow(/before it sent shutdown/);
    expect(JSON.parse(written.join(''))).toMatchObject({ id: 1, ok: false });
  });
});

// A runner written by hand in plain JavaScript, so these tests check the client against the wire format and not
// against the library's own server. FAKE_MODE picks how it misbehaves.
const FAKE_RUNNER = `
const fs = require('node:fs');
const out = fs.createWriteStream('', { fd: 3 });
const mode = process.env.FAKE_MODE;
const hello = ${JSON.stringify(HELLO)};
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { protocol, id, method } = JSON.parse(line);
  console.log('fake runner got', method, 'in protocol', protocol);
  const send = message => out.write(JSON.stringify({ ...message, protocol }) + '\\n');
  if (mode === 'garbage') { out.write('not json\\n'); return; }
  if (mode === 'exit') { process.exit(3); }
  if (mode === 'hang') { return; }
  if (mode === 'wrong-id') { send({ protocol: 1, id: id + 1, ok: true, result: hello }); return; }
  if (mode === 'bad-result') { send({ protocol: 1, id, ok: true, result: { ...hello, oxideCommit: 'main' } }); return; }
  if (mode === 'wrong-version') { out.write(JSON.stringify({ protocol: 2, id, ok: true, result: hello }) + '\\n'); return; }
  if (method === 'shutdown') {
    send({ protocol: 1, id, ok: true, result: {} });
    out.end(() => process.exit(mode === 'dirty-exit' ? 1 : 0));
    return;
  }
  send({ protocol: 1, id, ok: true, result: { ...hello, protocol } });
});
`;

describe('RunnerClient', () => {
  let dir: string;
  let client: RunnerClient | undefined;

  afterEach(async () => {
    await client?.kill();
    client = undefined;
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function start(mode: string, protocol: ProtocolVersion = 1) {
    dir = await mkdtemp(join(tmpdir(), 'migration-runner-test-'));
    const logFile = join(dir, 'runner.log');
    client = await RunnerClient.spawn(
      {
        command: [process.execPath, '-e', FAKE_RUNNER],
        cwd: dir,
        env: { FAKE_MODE: mode },
        logFile,
        label: `fake-${mode}`,
      },
      protocol,
    );
    return { client, logFile };
  }

  it('calls the runner, keeps its log, and checks a clean exit', async () => {
    const { client, logFile } = await start('good');
    expect(await client.call('hello', {}, { timeoutMs: 10_000 })).toEqual(HELLO);
    await client.shutdown({ timeoutMs: 10_000 });
    expect(await readFile(logFile, 'utf8')).toContain('fake runner got hello in protocol 1');
  });

  it.each([
    ['garbage', /not JSON/],
    ['exit', /exited with code 3/],
    ['hang', /did not complete within 500 ms/],
    ['wrong-id', /expected response 1 to hello, got 2/],
    ['bad-result', /result of hello is malformed/],
    ['wrong-version', /expected the response to hello in protocol 1, got 2/],
  ])('fails closed when the runner sends %s', async (mode, message) => {
    const { client } = await start(mode);
    await expect(client.call('hello', {}, { timeoutMs: 500 })).rejects.toThrow(message);
    await expect(client.call('hello', {}, { timeoutMs: 500 })).rejects.toThrow(message);
  });

  it('rejects the call, and keeps the host running, when a write to the runner fails', async () => {
    const { client } = await start('hang');
    const call = client.call('hello', {}, { timeoutMs: 10_000 });
    const stdin = (client as unknown as { child: ChildProcess }).child.stdin!;
    stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    await expect(call).rejects.toThrow(/could not write to the runner: write EPIPE/);
  });

  it('fails when the runner exits with an error after shutdown', async () => {
    const { client } = await start('dirty-exit');
    await expect(client.shutdown({ timeoutMs: 10_000 })).rejects.toThrow(/did not exit cleanly.*code 1/);
  });

  it('sends every request in the protocol that it was started with', async () => {
    const { client, logFile } = await start('good', 2);
    expect(await client.call('hello', {}, { timeoutMs: 10_000 })).toEqual({ ...HELLO, protocol: 2 });
    await client.shutdown({ timeoutMs: 10_000 });
    const log = await readFile(logFile, 'utf8');
    expect(log).toContain('fake runner got hello in protocol 2');
    expect(log).toContain('fake runner got shutdown in protocol 2');
  });

  it('refuses a version 2 field while it speaks protocol 1', async () => {
    const { client } = await start('good');
    await client.call('hello', {}, { timeoutMs: 10_000 });
    const params = {
      id: 'dai-frozen-notes',
      tipRecipient: `0x${'1'.repeat(40)}`,
      executorCall: { executor: `0x${'2'.repeat(40)}`, userPayload: '0x00' },
    };
    await expect(client.call('buildRecovery', params, { timeoutMs: 500 })).rejects.toThrow(/executorCall/);
  });

  it('checks params before it sends them', async () => {
    const { client } = await start('good');
    await expect(client.call('freeze', { portal: 'DAI!' }, { timeoutMs: 500 })).rejects.toThrow(ProtocolError);
  });

  it('names the runner and its log in errors', async () => {
    const { client, logFile } = await start('exit');
    const err = await client.call('hello', {}, { timeoutMs: 5_000 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RunnerCallError);
    expect((err as Error).message).toContain('fake-exit');
    expect((err as Error).message).toContain(logFile);
  });
});
