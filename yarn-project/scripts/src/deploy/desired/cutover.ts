import { ccipGatewayUrl } from '@oxide/deploy-lib/deployment_env_state.js';
import {
  type ResolverOperatorArg,
  readAccountMetadataRegistry,
  readResolverOperator,
  setResolverOperator,
} from '@oxide/l1-contracts';
import { secp256k1 } from '@oxide/resolver-lib/libsecp256k1.js';
import { Secp256k1Point } from '@oxide/resolver-lib/secp256k1_point.js';

import { type Address, type Hex, hexToBytes, zeroAddress } from 'viem';

import type { DesiredContext } from './context.js';
import type { addL2Resources } from './l2_resources.js';
import { type Observation, json } from './plan.js';
import type { ResolvedLabel } from './resolve.js';
import type { Resources } from './resources.js';

export async function addCutover(
  resources: Resources,
  context: DesiredContext,
  label: ResolvedLabel,
  l2: Awaited<ReturnType<typeof addL2Resources>>,
  dependencies: string[],
) {
  const signer = await context.signer(context.spec.services.resolverRecordOwner);
  const circuitKey = await context.secret(context.spec.services.resolverCircuitKey);
  const publicKey = Secp256k1Point.fromSec1(
    secp256k1.publicKeyCreate(hexToBytes(circuitKey.value() as Hex), false),
  ).toCoordinates();
  const registry = context.contracts.accountMetadataRegistry.address as Address;
  const nameRegistry = context.contracts.nameRegistry.address as Address;
  const target = {
    publicKey,
    oxidePortal: label.predicted.addresses.portal,
    l2Address: l2.accounts.get('resolver')!.address.toString() as Hex,
    url: ccipGatewayUrl(context.spec.manifest.resolverGatewayUrl),
  };
  const empty = {
    publicKey: { x: 0n, y: 0n },
    oxidePortal: zeroAddress,
    l2Address: `0x${'00'.repeat(32)}` as Hex,
    url: '',
  };
  const publicRecord = (record: typeof target) =>
    json({ ...record, publicKey: { x: String(record.publicKey.x), y: String(record.publicKey.y) } });
  const read = async () => {
    const code = await context.client.getCode({ address: registry });
    return !code || code === '0x' ? undefined : readResolverOperator(context.client, registry, signer.account.address);
  };
  const observe = async (): Promise<Observation> => {
    const record = await read();
    if (!record) {
      return {
        state: null,
        complete: false,
        recoveryAfter: ['environment/contracts/accountMetadataRegistry'],
        recoveryStates: [publicRecord(empty)],
        delta: publicRecord(target),
      };
    }
    const pointer = await readAccountMetadataRegistry(context.client, nameRegistry);
    const keyMatches = record.publicKey.x === publicKey.x && record.publicKey.y === publicKey.y;
    const update = resolverRecordUpdate(record, target);
    return {
      state: publicRecord(record),
      complete: keyMatches && update.changed.length === 0 && pointer.toLowerCase() === registry,
      ...(record.url && !keyMatches ? { blocked: 'The resolver record uses another circuit key.' } : {}),
      ...(pointer !== zeroAddress && pointer.toLowerCase() !== registry
        ? { blocked: 'The name registry points to another metadata registry.' }
        : {}),
      delta: { previous: publicRecord(record), next: publicRecord(target) },
    };
  };
  return resources.add({
    declaration: {
      id: `labels/${label.version}/actions/cutover`,
      kind: 'l1-binding',
      phase: 'cutover',
      operation: 'converge',
      dependencies: [
        ...dependencies,
        'environment/contracts/accountMetadataRegistry',
        'environment/contracts/nameRegistry',
        ...('mode' in context.spec.contracts ? ['environment/bindings/accountMetadataRegistry'] : []),
      ].sort(),
      inputs: json({
        registry,
        signer: signer.identity,
        circuitKey: circuitKey.identity,
        target: publicRecord(target),
      }),
    },
    observe,
    apply: async () => {
      const before = await observe();
      if (before.blocked) {
        throw new Error(before.blocked);
      }
      if ((await readAccountMetadataRegistry(context.client, nameRegistry)).toLowerCase() !== registry) {
        throw new Error('The metadata registry binding is incomplete.');
      }
      await setResolverOperator(signer.wallet, context.client, registry, target);
    },
  });
}

/** The record with the target fields applied, and which fields differ from the record as read. */
export function resolverRecordUpdate(
  record: ResolverOperatorArg,
  target: Pick<ResolverOperatorArg, 'oxidePortal' | 'l2Address' | 'url'>,
): { next: ResolverOperatorArg; changed: { field: string; from: string; to: string }[] } {
  const changed: { field: string; from: string; to: string }[] = [];
  for (const field of ['oxidePortal', 'l2Address', 'url'] as const) {
    const from = record[field];
    const to = target[field];
    const equal = field === 'url' ? from === to : from.toLowerCase() === to.toLowerCase();
    if (!equal) {
      changed.push({ field, from, to });
    }
  }
  return { next: { ...record, ...target }, changed };
}
