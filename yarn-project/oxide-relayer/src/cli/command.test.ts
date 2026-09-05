import { OFAC_SDN_LIST_URL } from '@oxide/watcher-lib/sanctions';

import { describe, expect, it } from '@jest/globals';
import { type Command, CommanderError } from 'commander';

import { DEFAULT_FUNDER_LOOKBACK_BLOCKS, DEFAULT_LOG_SCAN_WINDOW } from '../deposits/deposit_relayer.js';
import { createCliProgram } from './command.js';
import type { RunConfig } from './config.js';
import { RELAYER_ENV_VARS } from './options.js';

const SUBSIDY_MANAGER = '0x2222222222222222222222222222222222222222';
const WITHDRAWAL_SUBSIDY_MANAGER = '0x3333333333333333333333333333333333333333';

const REQUIRED_ARGS = [
  '--deployment-env-manifest',
  'https://manifest.example/prod.json',
  '--version',
  'v4',
  '--read-l1-rpc',
  'https://rpc.example',
  '--aztec-node',
  'https://aztec.example',
  '--deposit-subsidy-manager',
  SUBSIDY_MANAGER,
  '--withdrawal-subsidy-manager',
  WITHDRAWAL_SUBSIDY_MANAGER,
];

describe('createCliProgram', () => {
  it('accepts the epoch-proofs mode when a prover node URL is given', async () => {
    const config = await parseRunConfig(
      [...REQUIRED_ARGS, '--modes', 'epoch-proofs', '--prover-node-url', 'https://prover.example'],
      {},
    );

    expect(config.modes).toEqual(['epoch-proofs']);
  });

  it('rejects the epoch-proofs mode without a prover node URL', async () => {
    await expect(parseRunConfig([...REQUIRED_ARGS, '--modes', 'epoch-proofs'], {})).rejects.toThrow(/prover-node-url/);
  });

  it('rejects the removed prover-claims mode', async () => {
    await expect(parseRunConfig([...REQUIRED_ARGS, '--modes', 'prover-claims'], {})).rejects.toThrow(
      /invalid relayer mode/,
    );
  });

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
    expect(config.state.sqlitePath).toBe('/data/oxide-relayer-{portal}.sqlite3');
    expect(config.disableSubmission).toBe(false);
    expect(config.depositSubmission?.depositSubsidyManager?.toString()).toBe(SUBSIDY_MANAGER);
    expect(config.allowUnprofitable).toBe(false);
  });

  it('falls back to environment config', async () => {
    const config = await parseRunConfig([], {
      OXIDE_DEPLOYMENT_ENV_MANIFEST_URL: 'https://manifest.example/dev.json',
      OXIDE_VERSION: 'v4',
      READ_L1_RPC_URL: 'https://rpc.example',
      AZTEC_NODE_URL: 'https://aztec.example',
      OXIDE_RELAYER_PROVER_NODE_URL: 'https://prover.example',
      L1_PRIVATE_KEY: '0x' + '11'.repeat(32),
      DISABLE_SUBMISSION: '1',
    });

    expect(config.deploymentEnvManifestUrl).toBe('https://manifest.example/dev.json');
    expect(config.version).toBe('v4');
    expect(config.readL1RpcUrl).toBe('https://rpc.example');
    expect(config.aztecNodeUrl).toBe('https://aztec.example');
    expect(config.proverNodeUrl).toBe('https://prover.example');
    expect(config.signer.backend).toBe('env');
    expect(config.disableSubmission).toBe(true);
  });

  it('accepts no command-line option for the Aztec node API key, so it cannot reach argv', async () => {
    await expect(parseRunConfig([...REQUIRED_ARGS, '--aztec-node-api-key', 'leaked-value'], {})).rejects.toThrow(
      /unknown option '--aztec-node-api-key'/,
    );
  });

  it('reads the Aztec node API key from the environment', async () => {
    const config = await parseRunConfig([], {
      OXIDE_DEPLOYMENT_ENV_MANIFEST_URL: 'https://manifest.example/dev.json',
      OXIDE_VERSION: 'v4',
      READ_L1_RPC_URL: 'https://rpc.example',
      AZTEC_NODE_URL: 'https://aztec.example',
      AZTEC_NODE_API_KEY: 'a-key-value',
      L1_PRIVATE_KEY: '0x' + '11'.repeat(32),
    });

    expect(config.aztecNodeApiKey).toBe('a-key-value');
  });

  it('falls back to OXIDE_AZTEC_NODE_API_KEY for the Aztec node API key', async () => {
    const config = await parseRunConfig([], {
      OXIDE_DEPLOYMENT_ENV_MANIFEST_URL: 'https://manifest.example/dev.json',
      OXIDE_VERSION: 'v4',
      READ_L1_RPC_URL: 'https://rpc.example',
      AZTEC_NODE_URL: 'https://aztec.example',
      OXIDE_AZTEC_NODE_API_KEY: 'a-fallback-key',
      L1_PRIVATE_KEY: '0x' + '11'.repeat(32),
    });

    expect(config.aztecNodeApiKey).toBe('a-fallback-key');
  });

  it('leaves the Aztec node API key unset when the environment holds none', async () => {
    const config = await parseRunConfig([], {
      OXIDE_DEPLOYMENT_ENV_MANIFEST_URL: 'https://manifest.example/dev.json',
      OXIDE_VERSION: 'v4',
      READ_L1_RPC_URL: 'https://rpc.example',
      AZTEC_NODE_URL: 'https://aztec.example',
      L1_PRIVATE_KEY: '0x' + '11'.repeat(32),
    });

    expect(config.aztecNodeApiKey).toBeUndefined();
  });

  it('reads the L1 RPC from the legacy L1_RPC_URL env var', async () => {
    const config = await parseRunConfig([], {
      OXIDE_DEPLOYMENT_ENV_MANIFEST_URL: 'https://manifest.example/dev.json',
      OXIDE_VERSION: 'v4',
      L1_RPC_URL: 'https://legacy-rpc.example',
      AZTEC_NODE_URL: 'https://aztec.example',
      L1_PRIVATE_KEY: '0x' + '11'.repeat(32),
      OXIDE_RELAYER_DEPOSIT_SUBSIDY_MANAGER: SUBSIDY_MANAGER,
      OXIDE_RELAYER_WITHDRAWAL_SUBSIDY_MANAGER: WITHDRAWAL_SUBSIDY_MANAGER,
    });

    expect(config.readL1RpcUrl).toBe('https://legacy-rpc.example');
  });

  it('parses the optional prover node URL from CLI flags', async () => {
    const config = await parseRunConfig([...REQUIRED_ARGS, '--prover-node-url', 'https://prover.example'], {});

    expect(config.proverNodeUrl).toBe('https://prover.example');
  });

  it('parses the early-proof profitability policy from CLI flags', async () => {
    const config = await parseRunConfig(
      [
        ...REQUIRED_ARGS,
        '--early-proof-min-profit',
        '1000',
        '--early-proof-min-profit-margin-bps',
        '500',
        '--early-proof-proving-cost-per-checkpoint',
        '250',
      ],
      {},
    );

    expect(config.earlyProofPolicy).toEqual({
      minEpochProfit: 1000n,
      minEpochProfitMarginBps: 500n,
      provingCostPerCheckpoint: 250n,
    });
  });

  it('leaves the early-proof policy unset when no knob is given', async () => {
    const config = await parseRunConfig([...REQUIRED_ARGS], {});

    expect(config.earlyProofPolicy).toEqual({});
  });

  it('parses false boolean env values as false', async () => {
    const config = await parseRunConfig([], {
      OXIDE_DEPLOYMENT_ENV_MANIFEST_URL: 'https://manifest.example/dev.json',
      OXIDE_VERSION: 'v4',
      READ_L1_RPC_URL: 'https://rpc.example',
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

  it('leaves the deposit subsidy manager unset when omitted, to default from the env manifest', async () => {
    const args = [
      '--deployment-env-manifest',
      'https://manifest.example/prod.json',
      '--version',
      'v4',
      '--read-l1-rpc',
      'https://rpc.example',
      '--aztec-node',
      'https://aztec.example',
      '--modes',
      'deposits',
    ];
    const config = await parseRunConfig(args, {});
    expect(config.depositSubmission?.depositSubsidyManager).toBeUndefined();
  });

  it('leaves the withdrawal subsidy manager unset when omitted, to default from the env manifest', async () => {
    const args = [
      '--deployment-env-manifest',
      'https://manifest.example/prod.json',
      '--version',
      'v4',
      '--read-l1-rpc',
      'https://rpc.example',
      '--aztec-node',
      'https://aztec.example',
      '--modes',
      'withdrawals',
    ];
    const config = await parseRunConfig(args, {});
    expect(config.withdrawalSubsidyManager).toBeUndefined();
  });

  it('requires distinct subsidy managers per enabled mode', async () => {
    const config = await parseRunConfig([...REQUIRED_ARGS, '--modes', 'deposits,withdrawals'], {});
    expect(config.depositSubmission?.depositSubsidyManager?.toString()).toBe(SUBSIDY_MANAGER);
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
    expect(config.depositSubmission).toBeUndefined();
    expect(config.withdrawalSubsidyManager?.toString()).toBe(WITHDRAWAL_SUBSIDY_MANAGER);
  });

  it('does not require a subsidy manager when submission is disabled', async () => {
    const config = await parseRunConfig(
      [...REQUIRED_ARGS.slice(0, 8), '--modes', 'deposits', '--disable-submission'],
      {},
    );
    expect(config.depositSubmission).toBeUndefined();
  });

  it('parses deposit submission policy overrides', async () => {
    const config = await parseRunConfig([...REQUIRED_ARGS, '--min-profit', '1000', '--allow-unprofitable'], {});
    expect(config.depositSubmission?.minProfit).toBe(1000n);
    expect(config.allowUnprofitable).toBe(true);
  });

  it('parses withdrawal batch policy overrides', async () => {
    const config = await parseRunConfig(
      [...REQUIRED_ARGS, '--withdrawal-min-batch-profit', '1000', '--withdrawal-min-batch-profit-margin-bps', '2500'],
      {},
    );
    expect(config.withdrawalMinBatchProfit).toBe(1000n);
    expect(config.withdrawalMinBatchProfitMarginBps).toBe(2500n);
  });

  it('leaves the withdrawal batch policy unset when its flags are omitted', async () => {
    const config = await parseRunConfig([...REQUIRED_ARGS], {});
    expect(config.withdrawalMinBatchProfit).toBeUndefined();
    expect(config.withdrawalMinBatchProfitMarginBps).toBeUndefined();
  });

  it('rejects a profit margin of 100% or more', async () => {
    await expect(
      parseRunConfig([...REQUIRED_ARGS, '--withdrawal-min-batch-profit-margin-bps', '10000'], {}),
    ).rejects.toThrow(/between 0 and 9999/);
  });

  it('parses withdrawal batch policy overrides from env vars', async () => {
    const config = await parseRunConfig([...REQUIRED_ARGS], {
      OXIDE_RELAYER_WITHDRAWAL_MIN_BATCH_PROFIT_MARGIN_BPS: '100',
    });
    expect(config.withdrawalMinBatchProfitMarginBps).toBe(100n);
  });

  it('leaves sanctions screening off when no Predicate options are set', async () => {
    const config = await parseRunConfig([...REQUIRED_ARGS], {});
    expect(config.predicate).toBeUndefined();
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
    expect(config.predicate).toEqual({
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
    expect(config.predicate).toMatchObject({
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

  it('defaults the Flashbots block range and accepts CLI/env overrides', async () => {
    const defaults = await parseRunConfig([...REQUIRED_ARGS], {});
    expect(defaults.flashbotsBlockRange).toBe(5);

    const fromFlag = await parseRunConfig([...REQUIRED_ARGS, '--flashbots-block-range', '10'], {});
    expect(fromFlag.flashbotsBlockRange).toBe(10);

    const fromEnv = await parseRunConfig([...REQUIRED_ARGS], { OXIDE_RELAYER_FLASHBOTS_BLOCK_RANGE: '25' });
    expect(fromEnv.flashbotsBlockRange).toBe(25);
  });

  it('rejects a non-positive Flashbots block range', async () => {
    await expect(parseRunConfig([...REQUIRED_ARGS, '--flashbots-block-range', '0'], {})).rejects.toThrow(
      /positive integer/,
    );
  });

  it('defaults the L1 priority fee floor and accepts CLI/env overrides', async () => {
    const defaults = await parseRunConfig([...REQUIRED_ARGS], {});
    expect(defaults.l1MinPriorityFeeGwei).toBe(0.1);

    const fromFlag = await parseRunConfig([...REQUIRED_ARGS, '--l1-min-priority-fee-gwei', '2.5'], {});
    expect(fromFlag.l1MinPriorityFeeGwei).toBe(2.5);

    const fromEnv = await parseRunConfig([...REQUIRED_ARGS], { OXIDE_RELAYER_L1_MIN_PRIORITY_FEE_GWEI: '0.25' });
    expect(fromEnv.l1MinPriorityFeeGwei).toBe(0.25);
  });

  it('rejects a non-positive or non-numeric L1 priority fee floor', async () => {
    await expect(parseRunConfig([...REQUIRED_ARGS, '--l1-min-priority-fee-gwei', '0'], {})).rejects.toThrow(
      /positive decimal gwei/,
    );
    await expect(parseRunConfig([...REQUIRED_ARGS, '--l1-min-priority-fee-gwei', 'fast'], {})).rejects.toThrow(
      /positive decimal gwei/,
    );
  });

  it('rejects an L1 priority fee floor that rounds down to no tip at all', async () => {
    await expect(parseRunConfig([...REQUIRED_ARGS, '--l1-min-priority-fee-gwei', '0.0000000001'], {})).rejects.toThrow(
      /at least one wei/,
    );
    await expect(
      parseRunConfig([...REQUIRED_ARGS], { OXIDE_RELAYER_L1_MIN_PRIORITY_FEE_GWEI: '0.0000000001' }),
    ).rejects.toThrow(/at least one wei/);
  });

  it('defaults the deposit poll interval and accepts CLI/env overrides', async () => {
    const defaults = await parseRunConfig([...REQUIRED_ARGS], {});
    expect(defaults.depositPollIntervalMs).toBe(10_000);

    const fromFlag = await parseRunConfig([...REQUIRED_ARGS, '--deposit-poll-interval-ms', '60000'], {});
    expect(fromFlag.depositPollIntervalMs).toBe(60_000);

    const fromEnv = await parseRunConfig([...REQUIRED_ARGS], { OXIDE_RELAYER_DEPOSIT_POLL_INTERVAL_MS: '30000' });
    expect(fromEnv.depositPollIntervalMs).toBe(30_000);
  });

  it('defaults the SDN list URL to the OFAC export and accepts CLI/env overrides', async () => {
    const defaults = await parseRunConfig([...REQUIRED_ARGS], {});
    expect(defaults.sdnUrl).toBe(OFAC_SDN_LIST_URL);

    const fromFlag = await parseRunConfig([...REQUIRED_ARGS, '--sdn-url', 'http://sdn.flag/SDN.XML'], {});
    expect(fromFlag.sdnUrl).toBe('http://sdn.flag/SDN.XML');

    const fromEnv = await parseRunConfig([...REQUIRED_ARGS], { OXIDE_RELAYER_SDN_URL: 'http://sdn.env/SDN.XML' });
    expect(fromEnv.sdnUrl).toBe('http://sdn.env/SDN.XML');
  });

  it('defaults the funder lookback and log scan window, and accepts CLI/env overrides', async () => {
    const defaults = await parseRunConfig([...REQUIRED_ARGS], {});
    expect(defaults.funderLookbackBlocks).toBe(DEFAULT_FUNDER_LOOKBACK_BLOCKS);
    expect(defaults.logScanWindow).toBe(DEFAULT_LOG_SCAN_WINDOW);

    const fromFlag = await parseRunConfig([...REQUIRED_ARGS, '--funder-lookback-blocks', '7200'], {});
    expect(fromFlag.funderLookbackBlocks).toBe(7_200n);

    const fromEnv = await parseRunConfig([...REQUIRED_ARGS], { OXIDE_RELAYER_LOG_SCAN_WINDOW: '500' });
    expect(fromEnv.logScanWindow).toBe(500n);

    await expect(parseRunConfig([...REQUIRED_ARGS, '--funder-lookback-blocks', '0'], {})).rejects.toThrow(
      /funder lookback blocks/,
    );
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
