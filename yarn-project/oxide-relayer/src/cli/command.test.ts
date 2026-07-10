import { describe, expect, it } from '@jest/globals';
import { type Command, CommanderError } from 'commander';

import { createCliProgram } from './command.js';
import type { RunConfig } from './config.js';
import { RELAYER_ENV_VARS } from './options.js';

const SUBSIDY_MANAGER = '0x2222222222222222222222222222222222222222';
const WITHDRAWAL_SUBSIDY_MANAGER = '0x3333333333333333333333333333333333333333';

const REQUIRED_ARGS = [
  '--env-registry',
  'https://registry.example/prod.json',
  '--version',
  'v4',
  '--l1-rpc',
  'https://rpc.example',
  '--aztec-node',
  'https://aztec.example',
  '--deposit-subsidy-manager',
  SUBSIDY_MANAGER,
  '--withdrawal-subsidy-manager',
  WITHDRAWAL_SUBSIDY_MANAGER,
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
    expect(config.disableSubmission).toBe(false);
    expect(config.depositSubmission.depositSubsidyManager?.toString()).toBe(SUBSIDY_MANAGER);
    expect(config.depositSubmission.multicall3Address.toString()).toBe('0xca11bde05977b3631167028862be2a173976ca11');
    expect(config.depositSubmission.allowUnprofitable).toBe(false);
  });

  it('falls back to environment config', async () => {
    const config = await parseRunConfig([], {
      OXIDE_ENV_REGISTRY_URL: 'https://registry.example/dev.json',
      OXIDE_VERSION: 'v4',
      L1_RPC_URL: 'https://rpc.example',
      AZTEC_NODE_URL: 'https://aztec.example',
      OXIDE_RELAYER_PROVER_NODE_URL: 'https://prover.example',
      L1_PRIVATE_KEY: '0x' + '11'.repeat(32),
      DISABLE_SUBMISSION: '1',
    });

    expect(config.envRegistryUrl).toBe('https://registry.example/dev.json');
    expect(config.version).toBe('v4');
    expect(config.l1RpcUrl).toBe('https://rpc.example');
    expect(config.aztecNodeUrl).toBe('https://aztec.example');
    expect(config.proverNodeUrl).toBe('https://prover.example');
    expect(config.signer.backend).toBe('env');
    expect(config.disableSubmission).toBe(true);
  });

  it('parses the optional prover node URL from CLI flags', async () => {
    const config = await parseRunConfig([...REQUIRED_ARGS, '--prover-node-url', 'https://prover.example'], {});

    expect(config.proverNodeUrl).toBe('https://prover.example');
  });

  it('parses false boolean env values as false', async () => {
    const config = await parseRunConfig([], {
      OXIDE_ENV_REGISTRY_URL: 'https://registry.example/dev.json',
      OXIDE_VERSION: 'v4',
      L1_RPC_URL: 'https://rpc.example',
      OXIDE_AZTEC_NODE_URL: 'https://aztec-fallback.example',
      L1_PRIVATE_KEY: '0x' + '11'.repeat(32),
      DISABLE_SUBMISSION: 'false',
      OXIDE_RELAYER_DEPOSIT_SUBSIDY_MANAGER: SUBSIDY_MANAGER,
      OXIDE_RELAYER_WITHDRAWAL_SUBSIDY_MANAGER: WITHDRAWAL_SUBSIDY_MANAGER,
    });

    expect(config.aztecNodeUrl).toBe('https://aztec-fallback.example');
    expect(config.disableSubmission).toBe(false);
  });

  it('parses explicit false boolean CLI values as false', async () => {
    const config = await parseRunConfig([...REQUIRED_ARGS, '--disable-submission', 'false'], {});

    expect(config.disableSubmission).toBe(false);
  });

  it('parses valueless boolean CLI flags as true', async () => {
    const config = await parseRunConfig([...REQUIRED_ARGS, '--disable-submission'], {});

    expect(config.disableSubmission).toBe(true);
  });

  it('requires resolver allowlist when allowlist scope is selected', async () => {
    await expect(parseRunConfig([...REQUIRED_ARGS, '--resolver-scope', 'allowlist'], {})).rejects.toThrow(
      /resolver-allowlist/,
    );
  });

  it('rejects unknown options through Commander', async () => {
    await expect(parseRunConfig([...REQUIRED_ARGS, '--bogus'], {})).rejects.toThrow(/unknown option '--bogus'/);
  });

  it('requires a subsidy manager when deposits submit', async () => {
    const args = [
      '--env-registry',
      'https://registry.example/prod.json',
      '--version',
      'v4',
      '--l1-rpc',
      'https://rpc.example',
      '--aztec-node',
      'https://aztec.example',
      '--modes',
      'deposits',
    ];
    await expect(parseRunConfig(args, {})).rejects.toThrow(/deposit-subsidy-manager/);
  });

  it('requires a subsidy manager when withdrawals submit', async () => {
    const args = [
      '--env-registry',
      'https://registry.example/prod.json',
      '--version',
      'v4',
      '--l1-rpc',
      'https://rpc.example',
      '--aztec-node',
      'https://aztec.example',
      '--modes',
      'withdrawals',
    ];
    await expect(parseRunConfig(args, {})).rejects.toThrow(/withdrawal-subsidy-manager/);
  });

  it('requires distinct subsidy managers per enabled mode', async () => {
    const config = await parseRunConfig([...REQUIRED_ARGS, '--modes', 'deposits,withdrawals'], {});
    expect(config.depositSubmission.depositSubsidyManager?.toString()).toBe(SUBSIDY_MANAGER);
    expect(config.withdrawalSubsidyManager?.toString()).toBe(WITHDRAWAL_SUBSIDY_MANAGER);
  });

  it('accepts a withdrawals-only relayer with only the withdrawal subsidy manager', async () => {
    const config = await parseRunConfig(
      [
        ...REQUIRED_ARGS.slice(0, 8),
        '--modes',
        'withdrawals',
        '--withdrawal-subsidy-manager',
        WITHDRAWAL_SUBSIDY_MANAGER,
      ],
      {},
    );
    expect(config.depositSubmission.depositSubsidyManager).toBeUndefined();
    expect(config.withdrawalSubsidyManager?.toString()).toBe(WITHDRAWAL_SUBSIDY_MANAGER);
  });

  it('defaults the prover reward recipient to unset and accepts a CLI/env override', async () => {
    const PROVER = '0x4444444444444444444444444444444444444444';
    const defaults = await parseRunConfig([...REQUIRED_ARGS], {});
    expect(defaults.proverRewardRecipient).toBeUndefined();

    const fromFlag = await parseRunConfig([...REQUIRED_ARGS, '--prover-reward-recipient', PROVER], {});
    expect(fromFlag.proverRewardRecipient?.toString()).toBe(PROVER);

    const fromEnv = await parseRunConfig([...REQUIRED_ARGS], { OXIDE_RELAYER_PROVER_REWARD_RECIPIENT: PROVER });
    expect(fromEnv.proverRewardRecipient?.toString()).toBe(PROVER);
  });

  it('does not require a subsidy manager when submission is disabled', async () => {
    const config = await parseRunConfig(
      [...REQUIRED_ARGS.slice(0, 8), '--modes', 'deposits', '--disable-submission'],
      {},
    );
    expect(config.depositSubmission.depositSubsidyManager).toBeUndefined();
  });

  it('parses deposit submission policy overrides', async () => {
    const config = await parseRunConfig(
      [
        ...REQUIRED_ARGS,
        '--min-profit',
        '1000',
        '--gas-safety-multiplier',
        '1.5',
        '--max-fee-per-gas',
        '42',
        '--allow-unprofitable',
        '--sweep-max-attempts',
        '3',
      ],
      {},
    );
    expect(config.depositSubmission.minProfit).toBe(1000n);
    expect(config.depositSubmission.gasSafetyMultiplier).toBe(1.5);
    expect(config.depositSubmission.maxFeePerGas).toBe(42n);
    expect(config.depositSubmission.allowUnprofitable).toBe(true);
    expect(config.depositSubmission.maxAttempts).toBe(3);
  });

  it('leaves sanctions screening off when no Predicate options are set', async () => {
    const config = await parseRunConfig([...REQUIRED_ARGS], {});
    expect(config.sanctionsScreening).toBeUndefined();
  });

  it('builds the sanctions screening config from Predicate flags', async () => {
    const config = await parseRunConfig(
      [
        ...REQUIRED_ARGS,
        '--predicate-api-key',
        'secret-key',
        '--predicate-verification-hash',
        'x-managed-policy-abc',
        '--predicate-chain',
        'ethereum-mainnet',
        '--predicate-base-url',
        'https://staging.predicate.test',
        '--predicate-timeout-ms',
        '2000',
      ],
      {},
    );
    expect(config.sanctionsScreening).toEqual({
      apiKey: 'secret-key',
      verificationHash: 'x-managed-policy-abc',
      chain: 'ethereum-mainnet',
      baseUrl: 'https://staging.predicate.test',
      timeoutMs: 2000,
    });
  });

  it('builds the sanctions screening config from Predicate env vars', async () => {
    const config = await parseRunConfig([...REQUIRED_ARGS], {
      OXIDE_RELAYER_PREDICATE_API_KEY: 'env-key',
      OXIDE_RELAYER_PREDICATE_VERIFICATION_HASH: 'x-managed-policy-env',
      OXIDE_RELAYER_PREDICATE_CHAIN: 'ethereum-sepolia',
    });
    expect(config.sanctionsScreening).toMatchObject({
      apiKey: 'env-key',
      verificationHash: 'x-managed-policy-env',
      chain: 'ethereum-sepolia',
    });
  });

  it('rejects a partial Predicate config', async () => {
    await expect(
      parseRunConfig([...REQUIRED_ARGS, '--predicate-verification-hash', 'x-managed-policy-abc'], {}),
    ).rejects.toThrow(/predicate-api-key/);
  });

  it('defaults the deposit poll interval and accepts CLI/env overrides', async () => {
    const defaults = await parseRunConfig([...REQUIRED_ARGS], {});
    expect(defaults.depositPollIntervalMs).toBe(10_000);

    const fromFlag = await parseRunConfig([...REQUIRED_ARGS, '--deposit-poll-interval-ms', '60000'], {});
    expect(fromFlag.depositPollIntervalMs).toBe(60_000);

    const fromEnv = await parseRunConfig([...REQUIRED_ARGS], { OXIDE_RELAYER_DEPOSIT_POLL_INTERVAL_MS: '30000' });
    expect(fromEnv.depositPollIntervalMs).toBe(30_000);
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
