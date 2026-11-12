import { isL1ToL2MessageReady } from '@aztec-labs/aztec.js/messaging';
import { retryUntil } from '@aztec-labs/foundation/retry';

import { fetchUnverifiedAttestation } from '@oxide/oxide-client/enclave_transport.js';
import { decodeAttestationTbs } from '@oxide/oxide-lib/attestation/attestation_tbs.js';
import { getCertStagingEntries } from '@oxide/oxide-lib/attestation/cabundle.js';

import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { parseArgs } from 'node:util';

import {
  DATA,
  DOCKER_L1_RPC,
  DOCKER_NODE_RPC,
  L1_RPC,
  NODE_RPC,
  ROOT,
  TEE_RPC,
  assertFork,
  devKey,
  loadRuntimeConfig,
  rpc,
} from './config.js';
import { deployOxide } from './deploy.js';
import { startNetwork } from './network.js';
import { discoverRpcBindHosts } from './networking.js';
import { selectProofs } from './proofs.js';
import { loadLocalSeeds } from './seeds.js';

const startupStarted = performance.now();
const runtime = loadRuntimeConfig();
const options = parseArgs({
  options: {
    'fork-block': { type: 'string', default: runtime.forkBlock },
    'enable-proofs': { type: 'boolean', default: false },
    'skip-build': { type: 'boolean', default: false },
  },
}).values;
const { proofs, bbBinaryPath } = selectProofs(options['enable-proofs']);
const dockerPlatform = execFileSync('docker', ['version', '--format', '{{.Server.Os}}/{{.Server.Arch}}'], {
  encoding: 'utf8',
}).trim();
if (!['linux/amd64', 'linux/arm64'].includes(dockerPlatform)) {
  throw new Error(`Unsupported Docker platform: ${dockerPlatform}`);
}
const rpcBindHosts = await discoverRpcBindHosts();
if (options['fork-block'] && !/^[1-9][0-9]*$/.test(options['fork-block'])) {
  throw new Error('--fork-block must be a positive integer');
}
const seeds = await loadLocalSeeds(runtime.seedsDirectory);
const upstream = process.env[runtime.rpcEnv];
if (!upstream) {
  throw new Error(`Set ${runtime.rpcEnv} to a mainnet archive RPC`);
}
if (existsSync(path.join(DATA, 'inputs.json'))) {
  throw new Error(
    'A previous deployment attempt exists. Run bash deployer/local/oxide.sh reset to start a fresh fork.',
  );
}
mkdirSync(DATA, { recursive: true, mode: 0o700 });
const log = createWriteStream(path.join(DATA, 'launcher.log'), { flags: 'a', mode: 0o600 });
const token = randomBytes(32).toString('hex');
let phase = 'starting';
let ready = false;
const cleanups: (() => Promise<unknown>)[] = [];
const commands = new Map<ChildProcess, Promise<void>>();
let shuttingDown = false;

async function command(program: string, args: string[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(program, args, {
      cwd: ROOT,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: program === 'docker' ? { ...process.env, DOCKER_DEFAULT_PLATFORM: dockerPlatform } : process.env,
    });
    commands.set(
      child,
      new Promise<void>(done =>
        child.once('close', () => {
          commands.delete(child);
          done();
        }),
      ),
    );
    child.stdout.pipe(log, { end: false });
    child.stderr.pipe(log, { end: false });
    child.once('error', reject);
    child.once('exit', code =>
      code === 0 ? resolve() : reject(new Error(`${program} failed (${code}); see ${DATA}/launcher.log`)),
    );
  });
}

const composeArgs = [
  'compose',
  '--env-file',
  path.join(DATA, 'compose.env'),
  '-f',
  path.join(ROOT, 'deployer/local/compose.yaml'),
];
const compose = (...args: string[]) => command('docker', [...composeArgs, ...args]);
const json = (file: string, value: unknown) =>
  writeFileSync(path.join(DATA, file), JSON.stringify(value, null, 2), { mode: 0o600 });
const env = (file: string, values: Record<string, string>) =>
  writeFileSync(
    path.join(DATA, file),
    Object.entries(values)
      .map(([name, value]) => `${name}=${JSON.stringify(value)}`)
      .join('\n') + '\n',
    { mode: 0o600 },
  );

async function stop() {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  phase = 'stopping';
  for (const [child, exited] of commands) {
    try {
      if (child.pid) {
        process.kill(-child.pid, 'SIGTERM');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
        console.error(error);
      }
    }
    await exited;
  }
  for (const cleanup of cleanups.reverse()) {
    try {
      await cleanup();
    } catch (error) {
      console.error(error);
    }
  }
  control.close();
  log.end();
  process.exit(ready ? 0 : 1);
}

const control = createServer((req, res) => {
  if (req.headers.authorization !== `Bearer ${token}`) {
    res.writeHead(401).end();
    return;
  }
  if (req.method === 'POST' && req.url === '/stop') {
    res.end('Stopping the local deployment.\n');
    void stop();
    return;
  }
  res.setHeader('content-type', 'application/json');
  res.end(
    JSON.stringify(
      {
        ready,
        phase,
        l1Rpc: L1_RPC,
        aztecNode: NODE_RPC,
        resolver: 'http://127.0.0.1:8081',
        enclave: TEE_RPC,
        files: DATA,
      },
      null,
      2,
    ),
  );
});
await new Promise<void>((resolve, reject) => {
  control.once('error', reject);
  control.listen(8090, '127.0.0.1', resolve);
});
json('control.json', { token });
rmSync(path.join(DATA, 'node'), { recursive: true, force: true });
env('compose.env', { OXIDE_LOCAL_DATA: DATA });
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => void stop());
}

async function start() {
  phase = 'building service images';
  console.log(phase);
  if (!options['skip-build']) {
    await command('bash', ['deployer/local/build-images.sh']);
  }
  const image = 'oxide-local-runtime:dev';
  const platform = execFileSync('docker', ['image', 'inspect', image, '--format', '{{.Os}}/{{.Architecture}}'], {
    encoding: 'utf8',
  }).trim();
  if (platform !== dockerPlatform) {
    throw new Error(`${image} is ${platform}; expected ${dockerPlatform}. Start without --skip-build to rebuild.`);
  }
  if ((await rpc(upstream!, 'eth_chainId')) !== '0x1') {
    throw new Error(`${runtime.rpcEnv} must serve Ethereum mainnet`);
  }
  const forkBlock = options['fork-block'] ?? BigInt((await rpc(upstream!, 'eth_blockNumber')) as string).toString();
  json('inputs.json', {
    runtime: { ...runtime, proofs, bbBinaryPath, dockerPlatform, rpcBindHosts, forkBlock },
    seedHash: seeds.hash,
    seeds: seeds.snapshot,
  });
  phase = `starting mainnet fork at block ${forkBlock}`;
  console.log(phase);
  const anvil = spawn(
    'aztec-anvil',
    [
      '--host',
      rpcBindHosts.join(','),
      '--port',
      '8545',
      '--chain-id',
      '1',
      '--block-time',
      String(runtime.timing.ethereumSlotDuration),
      '--hardfork',
      'osaka',
      '--gas-limit',
      '60000000',
      '--accounts',
      '10',
      '--fork-url',
      upstream!,
      '--fork-block-number',
      forkBlock,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  anvil.stdout.pipe(log, { end: false });
  anvil.stderr.pipe(log, { end: false });
  const anvilExited = new Promise<void>(resolve => anvil.once('exit', () => resolve()));
  cleanups.push(async () => {
    anvil.kill('SIGTERM');
    await anvilExited;
  });
  anvil.once('error', error => {
    console.error(error.message);
    void stop();
  });
  anvil.once('exit', () => {
    if (!shuttingDown) {
      console.error('Anvil stopped');
      void stop();
    }
  });
  await retryUntil(
    async () => {
      try {
        await assertFork();
        return true;
      } catch {
        return false;
      }
    },
    'local mainnet fork',
    60,
    1,
  );
  await rpc(L1_RPC, 'evm_setNextBlockTimestamp', [Math.floor(Date.now() / 1000)]);
  await rpc(L1_RPC, 'evm_mine');
  const fork = (await rpc(L1_RPC, 'eth_getBlockByNumber', [`0x${BigInt(forkBlock).toString(16)}`, false])) as {
    hash: string;
  };
  process.env.ETHERSCAN_API_KEY = '';
  process.env.NETWORK = 'mainnet';
  phase = `starting Aztec (${proofs} proofs)`;
  console.log(phase);
  const network = await startNetwork(proofs === 'real', runtime, bbBinaryPath, rpcBindHosts);
  cleanups.push(network.stop);
  phase = 'deploying Oxide';
  console.log(phase);
  const oxideStarted = performance.now();
  const deployment = await deployOxide(network, seeds, runtime);
  const oxideDeploymentSeconds = Math.round((performance.now() - oxideStarted) / 1000);
  const deploymentEntry = {
    label: 'oxide-local',
    withdrawalProtocol: 'l1-operation',
    rollupVersion: deployment.rollupVersion,
    enclaveUrl: TEE_RPC,
    nameRegistry: deployment.names.nameRegistry,
    accountMetadataRegistry: deployment.names.accountMetadataRegistry,
    sipaFactory: deployment.names.sipaFactory,
    l2Broadcaster: deployment.broadcaster,
    operationExecutor: deployment.operationExecutor,
    bridges: deployment.bridges,
    features: deployment.features,
  };
  json('releases.json', { schemaVersion: '5', deployments: [deploymentEntry] });
  json('releases.docker.json', {
    schemaVersion: '5',
    deployments: [{ ...deploymentEntry, enclaveUrl: 'http://tee:8080/rpc' }],
  });
  json(
    'accounts.json',
    network.accountData.map(a => ({
      address: a.address.toString(),
      secret: a.secret.toString(),
      salt: a.salt.toString(),
      signingKey: a.signingKey.toString(),
    })),
  );
  const dai = deployment.bridges.find(bridge => bridge.key === deployment.feeBridgeKey)!;
  env('resolver.env', {
    OXIDE_RESOLVER_PRIVATE_KEY: deployment.resolverPrivateKey,
    OXIDE_RESOLVER_NAME_REGISTRY_ADDRESS: deployment.names.nameRegistry,
    OXIDE_RESOLVER_ADDRESS: deployment.names.sipaResolver,
    OXIDE_RESOLVER_SIPA_FACTORY_ADDRESS: deployment.names.sipaFactory,
    OXIDE_RESOLVER_L1_RPC_URL: DOCKER_L1_RPC,
    OXIDE_RESOLVER_AZTEC_NODE_URL: DOCKER_NODE_RPC,
    OXIDE_RESOLVER_BROADCASTER_ADDRESS: deployment.broadcaster,
    OXIDE_RESOLVER_L2_ACCOUNT_SECRET: network.accountData[1].secret.toString(),
    OXIDE_RESOLVER_L2_ACCOUNT_SALT: network.accountData[1].salt.toString(),
    OXIDE_RESOLVER_OPERATION_EXECUTOR: deployment.operationExecutor,
    OXIDE_RESOLVER_DEPOSIT_TOKENS: [
      ...deployment.bridges.map(bridge => bridge.token),
      '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
      '0xdAC17F958D2ee523a2206206994597C13D831ec7',
    ].join(','),
    OXIDE_RESOLVER_DEPOSIT_SUBSIDIES: deployment.bridges.map(b => `${b.token}=${b.depositSubsidy}`).join(','),
    OXIDE_RESOLVER_DATA_DIR: '/data/watcher',
    OXIDE_RESOLVER_DB_URL: 'postgres://oxide:oxide-local@postgres:5432/oxide',
    OXIDE_RESOLVER_DB_CA_PATH: '',
    OXIDE_RESOLVER_DB_SCHEMA: 'public',
    OXIDE_RESOLVER_REDIS_URL: 'redis://redis:6379',
    OXIDE_RESOLVER_POLL_INTERVAL_MS: '1000',
    OXIDE_RESOLVER_SCAN_FLOOR_BLOCK: forkBlock,
  });
  env('relayer.env', {
    OXIDE_DEPLOYMENT_ENV_MANIFEST_URL: '/deployment/releases.docker.json',
    OXIDE_PORTAL: dai.portal,
    READ_L1_RPC_URL: DOCKER_L1_RPC,
    AZTEC_NODE_URL: DOCKER_NODE_RPC,
    L1_PRIVATE_KEY: devKey(5),
    OXIDE_RELAYER_SIGNER: 'env',
    OXIDE_RELAYER_L1_OPERATIONS_POLL_INTERVAL_MS: '1000',
    OXIDE_RELAYER_L1_OPERATIONS_PAYOUT_TOKENS: deployment.bridges.map(b => b.token).join(','),
  });
  env('client.env', {
    ETHEREUM_HOST: L1_RPC,
    L1_PRIVATE_KEY: devKey(3),
    AZTEC_NODE_URL: NODE_RPC,
    TEE_ENCLAVE_HTTP_URL: TEE_RPC,
    PORTAL_ADDRESS: dai.portal,
    L2_TOKEN_ADDRESS: dai.l2Token,
    TOKEN_ADDRESS: dai.token,
    TEE_REGISTRY_ADDRESS: deployment.teeRegistry.address.toString(),
    NAME_REGISTRY_ADDRESS: deployment.names.nameRegistry,
    SIPA_RESOLVER_ADDRESS: deployment.names.sipaResolver,
    SIPA_FACTORY_ADDRESS: deployment.names.sipaFactory,
    ACCOUNT_FACTORY_ADDRESS: deployment.accountFactory,
    FPC_FUNDER_ADDRESS: dai.fpcFunder,
    PLAIN_WITHDRAWAL_EXECUTOR_ADDRESS: dai.plainWithdrawalExecutor,
    L2_BROADCASTER_ADDRESS: deployment.broadcaster,
    RESOLVER_L2_ADDRESS: network.accounts[1].address.toString(),
  });
  cleanups.push(() => compose('down', '--remove-orphans'));
  phase = 'registering development TEE';
  console.log(phase);
  await compose('up', '-d', 'tee');
  const attestation = await retryUntil(
    async () => {
      try {
        return await fetchUnverifiedAttestation(TEE_RPC, 5000);
      } catch {
        return undefined;
      }
    },
    'development TEE',
    120,
    1,
  );
  const { attestationTbs, attestationTbsKeccak, signature } = decodeAttestationTbs(attestation.attestation);
  const certs = getCertStagingEntries(attestation.attestation);
  const registry = deployment.teeRegistry;
  for (const ca of certs.ca) {
    await registry.verifyTeeCACert(ca.cert, ca.parentCertHash, { waitForReceipt: true });
  }
  await registry.verifyTeeClientCert(certs.client.cert, certs.client.parentCertHash, { waitForReceipt: true });
  await registry.verifyTeeAttestationHash(attestationTbs, { waitForReceipt: true });
  await registry.verifyTeeAttestationSig(attestationTbsKeccak, signature, certs.leafCertHash, { waitForReceipt: true });
  const u = attestation.userData;
  await registry.registerTee(attestationTbs, signature, u.publicKeyX, u.publicKeyY, u.encPubKeyX, u.encPubKeyY, {
    waitForReceipt: true,
  });
  const { ethAddressFromSecpPublicKey } = await import('@oxide/oxide-lib/attestation/user_data.js');
  const registration = await registry.getRegistrationMessage(
    ethAddressFromSecpPublicKey({ x: u.publicKeyX, y: u.publicKeyY }),
  );
  await retryUntil(() => isL1ToL2MessageReady(network.node, registration.messageKey), 'TEE registration on L2', 300, 1);
  phase = 'starting resolver and relayer';
  console.log(phase);
  await compose('up', '-d', '--wait', 'postgres', 'redis', 'watcher', 'gateway', 'relayer');
  await retryUntil(
    async () => {
      try {
        const workers = execFileSync('docker', [...composeArgs, 'logs', '--no-color', 'relayer'], {
          encoding: 'utf8',
          timeout: 5000,
        })
          .split('\n')
          .filter(line => line.includes('deployment worker started '))
          .join('\n')
          .toLowerCase();
        return (
          (await fetch('http://127.0.0.1:8081/health', { signal: AbortSignal.timeout(5000) })).ok &&
          deployment.bridges.every(({ portal }) => workers.includes(`portal=${portal.toLowerCase()}`))
        );
      } catch {
        return false;
      }
    },
    'resolver and relayer readiness',
    180,
    1,
  );
  json('deployment.json', {
    startupSeconds: Math.round((performance.now() - startupStarted) / 1000),
    oxideDeploymentSeconds,
    sourceProfile: path.relative(ROOT, seeds.directory),
    seedHash: seeds.hash,
    forkBlock,
    forkBlockHash: fork.hash,
    chainId: 1,
    proofs,
    rpcBindHosts,
    mockTee: true,
    sipaResolver: deployment.names.sipaResolver,
    accountFactory: deployment.accountFactory,
    forwardingTable: deployment.table,
    implementations: deployment.implementations,
    timing: runtime.timing,
    ...deploymentEntry,
  });
  ready = true;
  phase = 'ready';
  console.log(
    `Oxide is ready. Client configuration: ${path.join(DATA, 'client.env')}\nManifest: ${path.join(DATA, 'releases.json')}\nStop with bash deployer/local/oxide.sh down`,
  );
}

try {
  await start();
} catch (error) {
  if (!shuttingDown) {
    console.error(error);
    try {
      await compose('logs', '--no-color', '--tail', '100');
    } catch {
      /* Services might not exist yet. */
    }
    await stop();
  }
}
