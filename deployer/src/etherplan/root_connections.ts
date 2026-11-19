import { parseHcl } from 'etherplan';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';

import { readFeatureSeedFile } from '../feature/feature_seed.js';
import { requireValue } from '../lib/commands.js';
import type { RootUnit } from './root_project.js';

export type ConnectedUnit = RootUnit & { id: string };
export const rootUnitKey = (project: string, id: string) =>
  `unit_${project.replaceAll('/', '_').replaceAll('-', '_')}_${id.replaceAll('-', '_')}`;

// Connections come from the checked deployment shape and input names, never from equal hex addresses.
export async function connectRootUnits(
  units: ConnectedUnit[],
  environment: string,
  bridges: Record<string, string>,
  beneficiaryRow?: string,
  feeRow?: string,
  tableRowKeys = Object.keys(bridges).sort(),
): Promise<void> {
  const find = (project: string, id?: string) => {
    const unit = units.find(item => item.project === project && (id === undefined || item.id === id));
    requireValue(unit, `root is missing ${project}/${id ?? ''}`);
    return unit;
  };
  const output = (unit: RootUnit, name: string) => `module.${unit.key}.${name}`;
  const bind = (unit: RootUnit, input: string, producer: RootUnit, name: string) => {
    (unit.bindings ??= {})[input] = output(producer, name);
  };
  const accounts = units.find(unit => unit.project === 'accounts');
  if (accounts) accounts.readiness = { nameRegistry: ['setAccountMetadataRegistry'] };
  const factory = find('bridge-factory');
  const verifierOutputs = {
    frozenNotesRefundVerifier: 'frozenNotesVerifier',
    frozenDepositsRefundVerifier: 'frozenDepositsVerifier',
    unprocessedDepositRefundVerifier: 'unprocessedDepositVerifier',
  };
  for (const id of Object.values(bridges)) {
    const portal = find('portal', id),
      bridge = find('bridge', id);
    bind(portal, 'portalFactoryAddress', factory, 'portalFactory');
    bind(bridge, 'portal', portal, 'portal');
    for (const name of ['teeRegistry', 'portalFactory']) bind(bridge, `${name}Address`, factory, name);
    for (const [input, name] of Object.entries(verifierOutputs)) bind(bridge, input, factory, name);
  }
  for (const unit of units.filter(unit => unit.project.startsWith('features/'))) {
    const seed = readFeatureSeedFile(environment, unit.id);
    for (const [role, key] of Object.entries(seed.bridges)) {
      const id = bridges[key];
      requireValue(id, `feature ${unit.id} references missing root bridge ${key}`);
      for (const [suffix, project, name] of [
        ['Portal', 'portal', 'portal'],
        ['PlainWithdrawalExecutor', 'bridge', 'plainWithdrawalExecutor'],
        ['FpcFunder', 'bridge', 'fpcFunder'],
      ])
        bind(unit, `${role}${suffix}`, find(project!, id), name!);
    }
  }
  const table = units.find(unit => unit.project === 'forwarding-table');
  if (table) {
    table.readiness = { forwardingTable: ['setBeneficiary'] };
    requireValue(beneficiaryRow && bridges[beneficiaryRow], 'root table has no beneficiary bridge');
    const beneficiary = find('bridge', bridges[beneficiaryRow]);
    bind(table, 'initialBeneficiary', beneficiary, 'fpcFunder');
    bind(table, 'beneficiary', beneficiary, 'fpcFunder');
    const rows = table.values.initialRows;
    requireValue(Array.isArray(rows) && rows.length === Object.keys(bridges).length, 'root table rows differ');
    table.bindings!.initialRows = `[${tableRowKeys
      .map((key, index) => {
        const row = rows[index];
        requireValue(Array.isArray(row) && row.length === 3, 'invalid root table row');
        return `[${JSON.stringify(row[0])}, ${output(find('portal', bridges[key]), 'portal')}, ${JSON.stringify(row[2])}]`;
      })
      .join(', ')}]`;
  }
  const core = units.find(unit => unit.project === 'name-core');
  if (core) {
    requireValue(table && feeRow && bridges[feeRow], 'root name-core has no table or fee bridge');
    const accounts = find('accounts'),
      channel = find('channel');
    bind(core, 'nameRegistryAddress', accounts, 'nameRegistry');
    bind(core, 'accountFactoryAddress', accounts, 'accountFactory');
    bind(core, 'forwardingTableAddress', table, 'forwardingTable');
    bind(core, 'feeTokenFunder', find('bridge', bridges[feeRow]), 'fpcFunder');
    core.aliases = { 'external:operationExecutor': 'rootOperationExecutor' };
    bind(core, 'rootOperationExecutor', channel, 'operationExecutor');
    for (const [key, id] of Object.entries(bridges)) {
      core.aliases[`external:portal_${key}`] = `rootPortal_${key}`;
      bind(core, `rootPortal_${key}`, find('portal', id), 'portal');
    }
  }
  for (const unit of units) {
    const sources = (await readdir(unit.directory)).filter(name => name.endsWith('.ethp'));
    for (const file of sources) {
      const document = parseHcl(file, await readFile(path.join(unit.directory, file), 'utf8'));
      for (const block of document.blocks) {
        if (block.type !== 'resource' || !['contract', 'external'].includes(block.labels[0]!)) continue;
        const address = block.body.attributes.get('address')?.value;
        if (address?.kind !== 'reference' || address.parts[0] !== 'var' || !unit.bindings?.[address.parts[1]!])
          continue;
        (unit.aliases ??= {})[`${block.labels[0]}:${block.labels[1]}`] = address.parts[1]!;
      }
    }
  }
}
