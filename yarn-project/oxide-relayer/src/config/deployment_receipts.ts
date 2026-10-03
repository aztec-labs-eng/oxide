import { AztecAddress } from '@aztec/aztec.js/addresses';
import { EthAddress } from '@aztec/foundation/eth-address';

import { readFile } from 'node:fs/promises';

/**
 * Reader for the three deployment receipts the relayer serves: bridge, channel, and fleet. The deploy stage fetches
 * each receipt from the private catalog and checks its SHA-256 before startup. The relayer checks that the three
 * belong to one deployment and takes its public config from them.
 */

/** The receipt fields the relayer uses for its deployment. */
export interface DeploymentPublicConfig {
  /** This deployment's Portal; SIPAs settle straight into it, and it is the key their implementations are
   *  blessed under. */
  portal: EthAddress;
  l2Token: AztecAddress;
  rollupVersion: bigint;
  enclaveUrl: string;
  broadcaster: AztecAddress;
  withdrawalSubsidy: EthAddress;
  proverSubsidy: EthAddress;
  plainWithdrawalExecutor: EthAddress;
  operationExecutor: EthAddress;
  fpcFunder: EthAddress;
}

/** The deployment and the label that names it: the bridge receipt's bridge ID. */
export interface ResolvedDeployment {
  label: string;
  publicConfig: DeploymentPublicConfig;
}

/** Local files holding the deployment's bridge, channel, and fleet receipts. */
export interface DeploymentReceiptPaths {
  bridge: string;
  channel: string;
  fleet: string;
}

type Json = Record<string, unknown>;

/** Read the three receipts, require that they describe one deployment, and return its public config. */
export async function readDeploymentReceipts(paths: DeploymentReceiptPaths): Promise<ResolvedDeployment> {
  const bridgeBytes = await readFile(paths.bridge);
  const bridge = parse('bridge', paths.bridge, bridgeBytes);
  const channel = parse('channel', paths.channel, await readFile(paths.channel));
  const fleet = parse('fleet', paths.fleet, await readFile(paths.fleet));

  const label = text(bridge, 'bridge', 'id');
  try {
    if (bridge.kind !== 'bridge' || bridge.stage !== 'verified') {
      throw new Error('bridge receipt has the wrong stage');
    }
    if (channel.kind !== 'channel' || channel.stage !== 'verified' || channel.environment !== bridge.environment) {
      throw new Error('channel receipt belongs to another environment');
    }
    // A channel serves its environment's chain, so any bridge on that chain can use it.
    if (!sameChain(channel, bridge)) {
      throw new Error('channel receipt is on another chain');
    }
    if (fleet.kind !== 'fleet' || object(fleet, 'fleet', 'readiness').ready !== true) {
      throw new Error('fleet receipt is not ready');
    }
    // The fleet keeps the bridge revision its host release was built with, which can predate this one. It depends on
    // the bridge by identity: the same bridge ID and the same anchor, which every revision of a bridge shares.
    const fleetBridge = object(object(fleet, 'fleet', 'requires'), 'fleet requires', 'bridge');
    if (fleetBridge.kind !== 'bridge' || fleetBridge.id !== label || fleetBridge.anchorSha256 !== bridge.anchorSha256) {
      throw new Error('fleet receipt was published for another bridge');
    }

    const withdrawalSubsidy =
      bridge.withdrawalSubsidy === null ? EthAddress.ZERO : ethAddress(bridge, 'bridge', 'withdrawalSubsidy');
    const services = object(object(fleet, 'fleet', 'outputs'), 'fleet outputs', 'services');
    return {
      label,
      publicConfig: {
        portal: ethAddress(bridge, 'bridge', 'portal'),
        l2Token: aztecAddress(bridge, 'bridge', 'token'),
        rollupVersion: rollupVersionOf(text(bridge, 'bridge', 'rollupVersion')),
        // The fleet stores the router origin; enclave requests go to its /rpc route.
        enclaveUrl: new URL('/rpc', text(services, 'fleet services', 'router_url')).href,
        broadcaster: aztecAddress(object(channel, 'channel', 'broadcaster'), 'channel broadcaster', 'address'),
        withdrawalSubsidy,
        proverSubsidy: ethAddress(bridge, 'bridge', 'proverSubsidy'),
        plainWithdrawalExecutor: ethAddress(bridge, 'bridge', 'plainWithdrawalExecutor'),
        operationExecutor: ethAddress(object(channel, 'channel', 'executor'), 'channel executor', 'address'),
        fpcFunder: ethAddress(bridge, 'bridge', 'fpcFunder'),
      },
    };
  } catch (err: unknown) {
    throw new Error(`deployment receipts for ${label}: ${message(err)}`);
  }
}

/** Whether two receipts record the same L1 and Aztec rollup. */
function sameChain(a: Json, b: Json): boolean {
  const lower = (value: unknown) => String(value).toLowerCase();
  return (
    a.l1ChainId === b.l1ChainId &&
    lower(a.l1GenesisHash) === lower(b.l1GenesisHash) &&
    a.rollupVersion === b.rollupVersion &&
    lower(a.rollup) === lower(b.rollup)
  );
}

function parse(kind: string, path: string, bytes: Buffer): Json {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch (err: unknown) {
    throw new Error(`${kind} receipt ${path} is not valid JSON: ${message(err)}`);
  }
  if (!isObject(value)) {
    throw new Error(`${kind} receipt ${path} is not a JSON object`);
  }
  return value;
}

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function object(value: Json, name: string, key: string): Json {
  const field = value[key];
  if (!isObject(field)) {
    throw new Error(`${name} ${key} missing`);
  }
  return field;
}

function text(value: Json, name: string, key: string): string {
  const field = value[key];
  if (typeof field !== 'string' || field.length === 0) {
    throw new Error(`${name} ${key} missing`);
  }
  return field;
}

function ethAddress(value: Json, name: string, key: string): EthAddress {
  return convert(value, name, key, v => EthAddress.fromString(v));
}

function aztecAddress(value: Json, name: string, key: string): AztecAddress {
  return convert(value, name, key, v => AztecAddress.fromStringUnsafe(v));
}

function convert<T>(value: Json, name: string, key: string, fn: (value: string) => T): T {
  const field = text(value, name, key);
  try {
    return fn(field);
  } catch (err: unknown) {
    throw new Error(`${name} ${key} ${JSON.stringify(field)}: ${message(err)}`);
  }
}

function rollupVersionOf(value: string): bigint {
  if (!/^[0-9]+$/.test(value)) {
    throw new Error('bridge rollupVersion is not a decimal integer');
  }
  return BigInt(value);
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
