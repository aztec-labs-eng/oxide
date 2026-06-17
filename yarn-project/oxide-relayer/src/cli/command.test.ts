import { describe, expect, it } from '@jest/globals';
import { type Command, CommanderError } from 'commander';

import { createCliProgram } from './command.js';
import type { RunConfig } from './config.js';
import { RELAYER_ENV_VARS } from './options.js';

const REQUIRED_ARGS = [
  '--env-registry',
  'https://registry.example/prod.json',
  '--version',
  'v4',
  '--l1-rpc',
  'https://rpc.example',
  '--aztec-node',
  'https://aztec.example',
];

describe('createCliProgram', () => {
  it('parses public docker one-liner flags', async () => {
    const config = await parseRunConfig(
      [
        ...REQUIRED_ARGS,
        '--signer',
        'keystore',
        '--keystore',
        '/data/relayer.json',
        '--keystore-password-file',
        '/run/secrets/password',
        '--modes',
        'deposits,withdrawals',
      ],
      {},
    );

    expect(config.signer.backend).toBe('keystore');
    expect(config.signer.keystorePath).toBe('/data/relayer.json');
    expect(config.aztecNodeUrl).toBe('https://aztec.example');
    expect(config.modes).toEqual(['deposits', 'withdrawals']);
    expect(config.state.sqlitePath).toBe('/data/oxide-relayer.sqlite3');
    expect(config.submissionDisabled).toBe(false);
  });

  it('falls back to environment config and DISABLE_SUBMISSION', async () => {
    const config = await parseRunConfig([], {
      OXIDE_ENV_REGISTRY_URL: 'https://registry.example/dev.json',
      OXIDE_VERSION: 'v4',
      L1_RPC_URL: 'https://rpc.example',
      AZTEC_NODE_URL: 'https://aztec.example',
      L1_PRIVATE_KEY: '0x' + '11'.repeat(32),
      DISABLE_SUBMISSION: '1',
    });

    expect(config.signer.backend).toBe('env');
    expect(config.aztecNodeUrl).toBe('https://aztec.example');
    expect(config.disableSubmission).toBe(true);
    expect(config.submissionDisabled).toBe(true);
  });

  it('parses false boolean env values as false', async () => {
    const config = await parseRunConfig([], {
      OXIDE_ENV_REGISTRY_URL: 'https://registry.example/dev.json',
      OXIDE_VERSION: 'v4',
      L1_RPC_URL: 'https://rpc.example',
      OXIDE_AZTEC_NODE_URL: 'https://aztec-fallback.example',
      L1_PRIVATE_KEY: '0x' + '11'.repeat(32),
      DISABLE_SUBMISSION: 'false',
      OXIDE_RELAYER_READ_ONLY: '0',
    });

    expect(config.aztecNodeUrl).toBe('https://aztec-fallback.example');
    expect(config.disableSubmission).toBe(false);
    expect(config.readOnly).toBe(false);
    expect(config.submissionDisabled).toBe(false);
  });

  it('parses explicit false boolean CLI values as false', async () => {
    const config = await parseRunConfig([...REQUIRED_ARGS, '--disable-submission', 'false', '--read-only', '0'], {});

    expect(config.disableSubmission).toBe(false);
    expect(config.readOnly).toBe(false);
    expect(config.submissionDisabled).toBe(false);
  });

  it('parses valueless boolean CLI flags as true', async () => {
    const config = await parseRunConfig([...REQUIRED_ARGS, '--disable-submission'], {});

    expect(config.disableSubmission).toBe(true);
    expect(config.submissionDisabled).toBe(true);
  });

  it('requires resolver allowlist when allowlist scope is selected', async () => {
    await expect(parseRunConfig([...REQUIRED_ARGS, '--resolver-scope', 'allowlist'], {})).rejects.toThrow(
      /resolver-allowlist/,
    );
  });

  it('rejects unknown options through Commander', async () => {
    await expect(parseRunConfig([...REQUIRED_ARGS, '--bogus'], {})).rejects.toThrow(/unknown option '--bogus'/);
  });
});

async function parseRunConfig(args: readonly string[], env: NodeJS.ProcessEnv = {}): Promise<RunConfig> {
  return await withTestEnv(env, async () => {
    let config: RunConfig | undefined;
    let errorOutput = '';
    const program = createCliProgram(parsed => {
      config = parsed;
    });
    configureCommandForTest(program, str => {
      errorOutput += str;
    });

    try {
      await program.parseAsync(['run', ...args], { from: 'user' });
    } catch (err: unknown) {
      if (err instanceof CommanderError) {
        throw new Error(errorOutput.trim() || err.message);
      }
      throw err;
    }

    if (!config) {
      throw new Error('run action did not produce config');
    }
    return config;
  });
}

function configureCommandForTest(command: Command, writeErr: (message: string) => void): void {
  command.exitOverride();
  command.configureOutput({
    writeErr,
    writeOut: () => {},
  });

  for (const child of command.commands) {
    configureCommandForTest(child, writeErr);
  }
}

async function withTestEnv<T>(env: NodeJS.ProcessEnv, fn: () => Promise<T>): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const name of new Set<string>([...RELAYER_ENV_VARS, ...Object.keys(env)])) {
    previous.set(name, process.env[name]);
    const value = env[name];
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }

  try {
    return await fn();
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
}
