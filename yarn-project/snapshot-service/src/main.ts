import { BlockNumber } from '@aztec/foundation/branded-types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { jsonStringify } from '@aztec/foundation/json-rpc';
import { createLogger } from '@aztec/foundation/log';
import { AztecAddress } from '@aztec/stdlib/aztec-address';

import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import { createNodeClient } from '@oxide/oxide-lib/aztec_node_client.js';
import { redactedHttp } from '@oxide/oxide-lib/redacted_http.js';

import { Command, InvalidArgumentError } from 'commander';
import { createPublicClient, http } from 'viem';

import { writeBundleManifest } from './bundle_manifest.js';
import { captureSnapshot, genesisFromConfig } from './capture.js';
import { createCaptureSources } from './capture_sources.js';
import { SnapshotReader } from './snapshot_reader.js';
import { startSnapshotServer } from './snapshot_server.js';
import { verifySnapshot } from './verify.js';
import { auditWithdrawals } from './withdrawal_audit.js';

const logger = createLogger('snapshot-service');

/** Builds the CLI. Exported so tests can parse arguments without running a command. */
export function createCliProgram(): Command {
  const program = new Command()
    .name('snapshot-service')
    .description('capture an L2 chain at one block, and serve reads against the capture')
    .showHelpAfterError()
    .action(() => program.help());

  program
    .command('capture')
    .description(
      'read an archival node and an L1 RPC, and write a snapshot to a data directory. A node gateway key is read ' +
        'from $AZTEC_NODE_API_KEY',
    )
    .requiredOption('--node-url <url>', 'archival aztec node to read from ($AZTEC_NODE_URL)', env('AZTEC_NODE_URL'))
    .requiredOption('--l1-rpc <url>', 'L1 RPC to read the Inbox and Outbox from ($L1_RPC_URL)', env('L1_RPC_URL'))
    .requiredOption(
      '--data-dir <dir>',
      'directory to write the snapshot to ($SNAPSHOT_DATA_DIR)',
      env('SNAPSHOT_DATA_DIR'),
    )
    .option('--pinned-block <number>', 'block to pin the snapshot at, defaulting to the node proven tip', integer)
    .option('--from-l1-block <number>', 'L1 block to start the Inbox scan at', integer)
    .option('--map-size-kb <number>', 'LMDB map size per store, in KB', integer)
    .option(
      '--genesis-from-config',
      'build the genesis prefill from the genesis config instead of reading block 0, so a pruned node can serve',
    )
    .option(
      '--prefunded-account <address...>',
      'account the network prefunded with fee juice at genesis, with --genesis-from-config',
      (value: string, previous: AztecAddress[] = []) => [...previous, AztecAddress.fromStringUnsafe(value)],
    )
    .action(async options => {
      if (options.prefundedAccount && !options.genesisFromConfig) {
        throw new InvalidArgumentError('--prefunded-account needs --genesis-from-config');
      }
      // The key comes only from the environment, so it never reaches argv.
      const sources = await createCaptureSources(options.nodeUrl, options.l1Rpc, env('AZTEC_NODE_API_KEY'));
      let genesis;
      if (options.genesisFromConfig) {
        const genesisBlock = await sources.node.getBlockData(BlockNumber.ZERO);
        if (!genesisBlock) {
          throw new Error('Node did not serve the genesis block.');
        }
        genesis = await genesisFromConfig(
          options.prefundedAccount ?? [],
          genesisBlock.header.globalVariables.timestamp,
        );
      }
      const meta = await captureSnapshot(sources, {
        dataDir: options.dataDir,
        pinnedBlockNumber: options.pinnedBlock === undefined ? undefined : BlockNumber(options.pinnedBlock),
        genesis,
        fromL1Block: options.fromL1Block === undefined ? undefined : BigInt(options.fromL1Block),
        mapSizeKb: options.mapSizeKb,
        logger,
      });
      logger.info(
        `Snapshot pinned at block ${meta.pinnedBlockNumber}, checkpoint ${meta.pinnedCheckpointNumber}, aztec ` +
          `${meta.aztecVersion}`,
      );
    });

  program
    .command('serve')
    .description('serve a snapshot over the aztec node JSON-RPC protocol')
    .requiredOption('--data-dir <dir>', 'directory holding the snapshot ($SNAPSHOT_DATA_DIR)', env('SNAPSHOT_DATA_DIR'))
    .option('--host <host>', 'interface to listen on ($SNAPSHOT_HOST)', env('SNAPSHOT_HOST') ?? '127.0.0.1')
    .option('--port <number>', 'port to listen on, 0 for an ephemeral one ($SNAPSHOT_PORT)', integer, portFromEnv())
    .option('--map-size-kb <number>', 'LMDB map size per store, in KB', integer)
    .action(async options => {
      const snapshot = await SnapshotReader.open({
        dataDir: options.dataDir,
        mapSizeKb: options.mapSizeKb,
        logger,
      });
      const server = await startSnapshotServer(snapshot, { host: options.host, port: options.port });
      const meta = snapshot.getMeta();
      logger.info(`Serving snapshot pinned at block ${meta.pinnedBlockNumber} on ${server.url}`);
      await runUntilSignalled(async () => {
        await server.stop();
        await snapshot.close();
      });
    });

  program
    .command('verify')
    .description(
      'check a downloaded snapshot: replay every block into fresh trees against its own header, and check each ' +
        "--portal's freeze against L1",
    )
    .requiredOption('--data-dir <dir>', 'directory holding the snapshot ($SNAPSHOT_DATA_DIR)', env('SNAPSHOT_DATA_DIR'))
    .option('--scratch-dir <dir>', 'where to build the scratch trees, defaulting to beside the data directory')
    .option('--map-size-kb <number>', 'LMDB map size per store, in KB', integer)
    .option('--l1-rpc <url>', 'L1 RPC to read the portals from, with --portal ($L1_RPC_URL)', env('L1_RPC_URL'))
    .option(
      '--portal <address...>',
      'source portal whose freeze the snapshot must hold, checked against its archive root on L1',
      (value: string, previous: EthAddress[] = []) => [...previous, ethAddress(value)],
    )
    .option(
      '--use-snapshot-trees',
      "check the snapshot's own trees against the pinned block's header instead of replaying every block",
    )
    .action(async options => {
      if (options.portal && !options.l1Rpc) {
        throw new InvalidArgumentError('--portal needs --l1-rpc');
      }
      const l1Client = options.portal ? createPublicClient({ transport: http(options.l1Rpc) }) : undefined;
      const verified = await verifySnapshot({
        dataDir: options.dataDir,
        scratchDir: options.scratchDir,
        mapSizeKb: options.mapSizeKb,
        portals: options.portal?.map((address: EthAddress) => new OxidePortalContract(l1Client!, address)),
        useSnapshotTrees: options.useSnapshotTrees,
        logger,
      });
      if (!verified) {
        process.exitCode = 1;
      }
    });

  program
    .command('manifest')
    .description(
      "check each --portal's freeze against the snapshot, as verify does, and write the manifest of a bundle. " +
        'bundle/bundle.sh runs it',
    )
    .requiredOption('--data-dir <dir>', 'directory holding the snapshot ($SNAPSHOT_DATA_DIR)', env('SNAPSHOT_DATA_DIR'))
    .requiredOption('--out <file>', 'manifest file to write')
    .requiredOption('--l1-rpc <url>', 'L1 RPC to read the portals from ($L1_RPC_URL)', env('L1_RPC_URL'))
    .requiredOption(
      '--portal <address...>',
      'source portal whose freeze the snapshot must hold',
      (value: string, previous: EthAddress[] = []) => [...previous, ethAddress(value)],
    )
    .requiredOption('--service-commit <sha>', 'oxide commit the service image was built from')
    .requiredOption('--service-image-id <id>', 'docker image id of the service')
    .requiredOption('--service-image-tag <tag>', 'docker tag of the service image')
    .option('--scratch-dir <dir>', 'where to open the empty genesis trees, defaulting to beside the data directory')
    .option('--map-size-kb <number>', 'LMDB map size per store, in KB', integer)
    .action(async options => {
      const l1Client = createPublicClient({ transport: http(options.l1Rpc) });
      await writeBundleManifest({
        dataDir: options.dataDir,
        out: options.out,
        l1ChainId: await l1Client.getChainId(),
        portals: options.portal.map((address: EthAddress) => new OxidePortalContract(l1Client, address)),
        service: {
          commit: options.serviceCommit,
          imageId: options.serviceImageId,
          imageTag: options.serviceImageTag,
        },
        scratchDir: options.scratchDir,
        mapSizeKb: options.mapSizeKb,
        logger,
      });
    });

  program
    .command('audit-withdrawals')
    .description(
      "read every withdrawal that each frozen --portal's L2 token published, and list the ones the portal has not " +
        'paid. Exits 1 when a portal has one. A node gateway key is read from $AZTEC_NODE_API_KEY',
    )
    .requiredOption(
      '--node-url <url>',
      'snapshot service or archival aztec node to read the withdrawals from ($AZTEC_NODE_URL)',
      env('AZTEC_NODE_URL'),
    )
    .requiredOption('--l1-rpc <url>', 'L1 RPC to read the portals from ($L1_RPC_URL)', env('L1_RPC_URL'))
    .requiredOption(
      '--portal <address...>',
      'frozen source portal to audit',
      (value: string, previous: EthAddress[] = []) => [...previous, ethAddress(value)],
    )
    .action(async options => {
      const l1Client = createPublicClient({ transport: redactedHttp(options.l1Rpc) });
      // The key comes only from the environment, so it never reaches argv.
      const node = createNodeClient({ url: options.nodeUrl, apiKey: env('AZTEC_NODE_API_KEY') });
      const audits = await auditWithdrawals(
        node,
        options.portal.map((address: EthAddress) => new OxidePortalContract(l1Client, address)),
        BigInt(await l1Client.getChainId()),
        logger,
      );
      for (const audit of audits) {
        for (const withdrawal of audit.unclaimed) {
          logger.error(`Portal ${audit.portal} has not paid a withdrawal: ${jsonStringify(withdrawal)}`);
        }
        for (const withdrawal of audit.afterFreeze) {
          logger.error(
            `Portal ${audit.portal} can never pay a withdrawal published after its freeze: ${jsonStringify(withdrawal)}`,
          );
        }
      }
      if (audits.some(audit => audit.unclaimed.length > 0 || audit.afterFreeze.length > 0)) {
        process.exitCode = 1;
      }
    });

  return program;
}

/** Keeps a served snapshot up until the process is asked to stop. */
function runUntilSignalled(stop: () => Promise<void>): Promise<void> {
  return new Promise<void>(resolve => {
    let stopping = false;
    const shutdown = async (signal: string) => {
      if (stopping) {
        return;
      }
      stopping = true;
      logger.info(`${signal} received, shutting down`);
      await stop();
      resolve();
    };
    process.once('SIGINT', () => void shutdown('SIGINT'));
    process.once('SIGTERM', () => void shutdown('SIGTERM'));
  });
}

function env(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value === '' ? undefined : value;
}

function portFromEnv(): number | undefined {
  const value = env('SNAPSHOT_PORT');
  return value === undefined ? undefined : integer(value);
}

function ethAddress(value: string): EthAddress {
  if (!EthAddress.isAddress(value)) {
    throw new InvalidArgumentError(`${value} is not an L1 address`);
  }
  return EthAddress.fromString(value);
}

function integer(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new InvalidArgumentError(`${value} is not a non-negative integer`);
  }
  return parsed;
}
