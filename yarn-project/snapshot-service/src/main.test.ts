import { expect, it } from '@jest/globals';

import { createCliProgram } from './main.js';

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
