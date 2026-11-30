import { expect, it } from '@jest/globals';
import { HttpRequestError } from 'viem';

import { createCliProgram } from './main.js';
import { redactUrls } from './redact_urls.js';

it('prints an RPC error with no key from the URL path, query or user info', () => {
  const urls = [
    'https://mainnet.infura.io/v3/path-secret',
    'https://rpc.test/?apikey=query-secret',
    'https://user:info-secret@rpc.test/',
  ];
  expect(new HttpRequestError({ url: urls[0], status: 429 }).message).toMatch(/path-secret/);
  for (const url of urls) {
    const printed = redactUrls(new HttpRequestError({ url, status: 429 }).message);
    expect(printed).not.toMatch(/secret/);
    expect(printed).toContain(`URL: ${new URL(url).origin}`);
  }
});

it('accepts no command-line option for the node API key, so it cannot reach argv', async () => {
  const program = createCliProgram();
  program.commands
    .find(command => command.name() === 'capture')!
    .exitOverride()
    .configureOutput({ writeErr: () => {} });
  const args = ['capture', '--node-url', 'https://node.test', '--l1-rpc', 'https://l1.test', '--data-dir', '/x'];

  await expect(program.parseAsync([...args, '--node-api-key', 'leaked-value'], { from: 'user' })).rejects.toThrow(
    /unknown option '--node-api-key'/,
  );
});

it('prints help with no L1 RPC URL from $L1_RPC_URL', () => {
  process.env.L1_RPC_URL = 'https://rpc.test/v3/env-secret';
  try {
    const program = createCliProgram();
    for (const command of program.commands.filter(command => command.options.some(o => o.long === '--l1-rpc'))) {
      const help = command.helpInformation();
      expect(help).toContain('$L1_RPC_URL');
      expect(help).not.toMatch(/env-secret/);
    }
  } finally {
    delete process.env.L1_RPC_URL;
  }
});
