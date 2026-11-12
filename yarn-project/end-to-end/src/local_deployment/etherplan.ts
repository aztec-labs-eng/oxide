import { spawn } from 'node:child_process';
import { createWriteStream, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Address } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';

import { DATA, L1_RPC, ROOT, assertFork, devKey } from './config.js';

export const localMixer = (label: string) => `oxide-local/${label}`;

export function deployerModule<T>(file: string): Promise<T> {
  return import(pathToFileURL(path.join(ROOT, 'deployer/dist', file)).href) as Promise<T>;
}

/** Run existing projects with workspace-local artifacts, state, journals, and explicit signer pools. */
export async function applyEtherplan(
  project: string,
  label: string,
  variables: Record<string, string | number | boolean>,
  independent: readonly string[],
  options: {
    deployers?: number[];
    owner?: boolean;
    files?: Record<string, string>;
    prepare?: (projectDirectory: string, variablesFile: string) => Promise<Record<string, string>>;
    checkPlan?: (plan: Record<string, unknown>) => void;
  } = {},
): Promise<Record<string, Address>> {
  await assertFork();
  const started = performance.now();
  const source = path.join(ROOT, 'etherplan', project);
  const directory = path.join(DATA, 'etherplan', label);
  const projectDirectory = path.join(directory, 'project');
  mkdirSync(projectDirectory, { recursive: true, mode: 0o700 });
  const files = Object.fromEntries(
    readdirSync(source)
      .filter(file => file.endsWith('.ethp') && file !== 'rows.ethp')
      .map(file => [file, readFileSync(path.join(source, file), 'utf8')]),
  );
  for (const [file, contents] of Object.entries({ ...files, ...options.files })) {
    const local = contents
      .replace(/"(?:\.\.\/)+dist\/[^/]+\/artifacts\/([^"]+)"/g, (_match, artifact: string) =>
        JSON.stringify(path.join(ROOT, 'dist/l1_contracts/artifacts', artifact)),
      )
      .replace(/resource "contract" "([^"]+)" \{/g, (header, name: string) =>
        independent.includes(name) ? `${header}\n  sender_independent = true` : header,
      );
    writeFileSync(path.join(projectDirectory, file), local, { mode: 0o600 });
  }
  const values = { chainId: 1, mixer: localMixer(label), ...variables };
  const variablesFile = path.join(directory, 'variables.ethpvars');
  writeFileSync(
    variablesFile,
    Object.entries(values)
      .map(([key, value]) => `${key} = ${JSON.stringify(value)}`)
      .join('\n'),
    { mode: 0o600 },
  );
  if (options.prepare) {
    const prepared = await options.prepare(projectDirectory, variablesFile);
    writeFileSync(
      variablesFile,
      Object.entries({ ...values, ...prepared })
        .map(([key, value]) => `${key} = ${JSON.stringify(value)}`)
        .join('\n'),
      { mode: 0o600 },
    );
  }
  const indices = options.deployers ?? [6, 8, 9];
  const deployers = indices.map(index => privateKeyToAddress(devKey(index)));
  const owner = options.owner === false ? null : privateKeyToAddress(devKey(3));
  const env = {
    ...process.env,
    ETH_RPC_URL: L1_RPC,
    ETH_VERIFICATION_RPC_URL: L1_RPC,
    ETHERPLAN_TEST_SIGNER_COORDINATION_ROOT: path.join(DATA, 'etherplan-signers'),
    DEPLOYER_PRIVATE_KEY: '',
    DEPLOYER_PRIVATE_KEYS: indices.map(devKey).join(','),
    OWNER_PRIVATE_KEY: owner ? devKey(3) : '',
  };
  const planFile = path.join(directory, 'plan.json');
  const common = [
    '--workspace',
    'local',
    '--state',
    path.join(directory, 'state.json'),
    '--journal',
    path.join(directory, 'journal.jsonl'),
    '--var-file',
    variablesFile,
    '--pipeline',
  ];
  const log = createWriteStream(path.join(directory, 'apply.log'), { flags: 'a', mode: 0o600 });
  const run = (args: string[]) =>
    new Promise<void>((resolve, reject) => {
      let stderr = '';
      const child = spawn(process.execPath, [path.join(ROOT, 'node_modules/etherplan/dist/cli.js'), ...args], {
        cwd: projectDirectory,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout.pipe(log, { end: false });
      child.stderr.pipe(log, { end: false });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-4096);
      });
      child.once('error', reject);
      child.once('close', code =>
        code === 0
          ? resolve()
          : reject(
              new Error(`Etherplan ${label} ${args[0]} failed (${code}); see ${directory}/apply.log`, {
                cause: stderr.includes('stale-pipeline:') ? 'stale-pipeline' : undefined,
              }),
            ),
      );
    });
  try {
    for (let attempt = 0; ; attempt++) {
      await run([
        'plan',
        ...common,
        '--parallel',
        '--deployers',
        deployers.join(','),
        ...(owner ? ['--owner', owner] : []),
        '--max-spend-wei',
        '100000000000000000000',
        '--out',
        planFile,
      ]);
      options.checkPlan?.(JSON.parse(readFileSync(planFile, 'utf8')));
      writeFileSync(path.join(directory, `plan-${attempt}.json`), readFileSync(planFile), { mode: 0o600 });
      try {
        await run(['apply', ...common, '--plan', planFile, '--json', '--receipt-timeout-ms', '60000']);
        break;
      } catch (error) {
        if (!(error instanceof Error) || error.cause !== 'stale-pipeline' || attempt >= 2) {
          throw error;
        }
      }
    }
    const plan = JSON.parse(readFileSync(planFile, 'utf8')) as {
      resources: { kind: string; id: string; address: Address }[];
    };
    writeFileSync(
      path.join(directory, 'timing.json'),
      JSON.stringify({ project, wallMs: performance.now() - started, deployers, owner }),
      { mode: 0o600 },
    );
    return Object.fromEntries(
      plan.resources
        .filter(resource => resource.kind === 'contract')
        .map(resource => [resource.id.slice('contract:'.length), resource.address]),
    );
  } finally {
    log.end();
  }
}
