import {
  type Address,
  BaseError,
  ContractFunctionRevertedError,
  type Hex,
  type PublicClient,
  type WalletClient,
  parseAbi,
} from 'viem';

import { address, record, requireValue, stringField } from '../lib/commands.js';
import { waitForReceipt } from '../lib/l1_receipt.js';
import { parseUnitId } from '../lib/unit_id.js';
import { zeroAddress } from './common.js';
import { rowKeyPattern } from './row_bridges.js';
import { type SipaFactories, type SipaType, sipaTypes } from './sipa_factories.js';

// The rows that name-core writes on its forwarding table. Each SIPA factory pins its table, and the table keys the
// fees of a row by SIPA factory, so name-core lists its own factories on the table at their pinned addresses before
// it deploys them.

const decimal = /^(0|[1-9][0-9]*)$/;

export type FactoryFees = { sweepTip: string; beneficiaryFee: string };
// The fees of a row by SIPA type.
export type TypeFees = Partial<Record<SipaType, FactoryFees>>;
// The fees of each SIPA type by row key, as the name-core seed lists them.
export type SweepFees = Partial<Record<SipaType, Record<string, FactoryFees>>>;

export function parseFees(value: unknown, what: string): FactoryFees {
  const f = record(value, what);
  requireValue(
    Object.keys(f).length === 2 && 'sweepTip' in f && 'beneficiaryFee' in f,
    `${what} must contain only sweepTip and beneficiaryFee`,
  );
  const sweepTip = stringField(f.sweepTip, `${what}.sweepTip`, decimal);
  const beneficiaryFee = stringField(f.beneficiaryFee, `${what}.beneficiaryFee`, decimal);
  requireValue(BigInt(sweepTip) > 0n, `${what}.sweepTip must be positive`);
  requireValue(BigInt(sweepTip) < 2n ** 128n && BigInt(beneficiaryFee) < 2n ** 128n, `${what} fees must fit in 128 bits`);
  return { sweepTip, beneficiaryFee };
}

export function parseSweepFees(value: unknown): SweepFees {
  const types = record(value, 'sweep fees');
  requireValue(Object.keys(types).length > 0, 'sweep fees must list a SIPA type');
  return Object.fromEntries(
    Object.entries(types).map(([type, rows]) => {
      requireValue((sipaTypes as string[]).includes(type), `sweep fees list an unknown SIPA type: ${type}`);
      const byRow = record(rows, `${type} sweep fees`);
      requireValue(Object.keys(byRow).length > 0, `${type} sweep fees must list a row`);
      return [
        type,
        Object.fromEntries(
          Object.entries(byRow).map(([key, fees]) => {
            requireValue(rowKeyPattern.test(key), `${type} sweep fees name an invalid row key: ${key}`);
            return [key, parseFees(fees, `${type} sweep fees of row ${key}`)];
          }),
        ),
      ];
    }),
  );
}

// The rows of a set of sweep fees: every row that a SIPA type lists fees for.
export function sweepFeeRows(fees: SweepFees): string[] {
  return [...new Set(Object.values(fees).flatMap(rows => Object.keys(rows ?? {})))].sort();
}

// The fees of one row by SIPA type.
export function rowTypeFees(fees: SweepFees, key: string): TypeFees {
  return Object.fromEntries(
    sipaTypes.filter(type => fees[type]?.[key] !== undefined).map(type => [type, fees[type]![key]!]),
  ) as TypeFees;
}

// The FPC funder of the table's beneficiary row converts only its own token, so only that row can charge a
// beneficiary fee.
export function requireBeneficiaryFees(fees: SweepFees, beneficiaryRow: string): void {
  for (const type of sipaTypes)
    for (const [key, { beneficiaryFee }] of Object.entries(fees[type] ?? {}))
      requireValue(
        key === beneficiaryRow || BigInt(beneficiaryFee) === 0n,
        `row ${key} charges a ${type} beneficiary fee, but only the beneficiary row ${beneficiaryRow} of the forwarding ` +
          'table can',
      );
}

// The fees that a row lists for each SIPA factory, by factory address, with the SIPA type of the factory.
export type ListedFactory = FactoryFees & { sipaType: SipaType };
export type ListedFactories = Record<string, ListedFactory>;

export function parseListedFactories(value: unknown, what: string): ListedFactories {
  const raw = record(value, what);
  requireValue(Object.keys(raw).length > 0, `${what} must list at least one SIPA factory`);
  return Object.fromEntries(
    Object.entries(raw).map(([factory, listed]) => {
      stringField(factory, `${what} factory`, address);
      const { sipaType, ...fees } = record(listed, `${what}.${factory}`);
      requireValue((sipaTypes as unknown[]).includes(sipaType), `${what}.${factory} has an unknown SIPA type`);
      return [factory.toLowerCase(), { sipaType: sipaType as SipaType, ...parseFees(fees, `${what}.${factory}`) }];
    }),
  );
}

// The factories of name-core that a row lists, each with the seed's fees of its SIPA type.
export function listedFactories(fees: TypeFees, sipaFactories: SipaFactories): ListedFactories {
  return Object.fromEntries(
    sipaTypes
      .filter(type => fees[type] !== undefined)
      .map(type => [sipaFactories[type].toLowerCase(), { sipaType: type, ...fees[type]! }]),
  );
}

// A row that name-core wrote on its table: the bridge, token and Portal of the row, and name-core's factories.
export type TableRow = { bridge: string; token: string; portal: string; factories: ListedFactories };

export function parseTableRows(value: unknown, what: string): Record<string, TableRow> {
  const rows = record(value, what);
  requireValue(Object.keys(rows).length > 0, `${what} must list at least one row`);
  return Object.fromEntries(
    Object.entries(rows).map(([key, item]) => {
      requireValue(rowKeyPattern.test(key), `invalid row key in ${what}: ${key}`);
      const r = record(item, `${what} ${key}`);
      return [
        key,
        {
          bridge: parseUnitId('bridge', r.bridge, `row ${key} bridge`),
          token: stringField(r.token, `row ${key} token`, address).toLowerCase(),
          portal: stringField(r.portal, `row ${key} Portal`, address).toLowerCase(),
          factories: parseListedFactories(r.factories, `row ${key} factories`),
        },
      ];
    }),
  );
}

// The row whose token is the registration fee token. Registrations settle in that token.
export function feeTokenRow(rows: Record<string, { token: string }>, feeToken: string): string {
  const keys = Object.keys(rows).filter(key => rows[key]!.token.toLowerCase() === feeToken.toLowerCase());
  requireValue(keys.length === 1, `no row holds the fee token ${feeToken}`);
  return keys[0]!;
}

// The fees that a row charges for the SIPAs of one factory.
export function rowFees(row: { factories: ListedFactories }, factory: string): FactoryFees | undefined {
  const listed = row.factories[factory.toLowerCase()];
  return listed && { sweepTip: listed.sweepTip, beneficiaryFee: listed.beneficiaryFee };
}

const tableAbi = parseAbi([
  'struct FactoryFees { address sipaFactory; uint128 beneficiaryFee; uint128 sweepTip; }',
  'function $rows(address token) view returns (address portal)',
  'function rowFor(address token, address sipaFactory) view returns (address portal, address beneficiary, uint128 beneficiaryFee, uint128 sweepTip)',
  'function addRow(address token, address portal, FactoryFees[] factories)',
  'function addFactories(address token, FactoryFees[] factories)',
]);

// The fees of each listed factory, by factory address.
export type LiveRow = { portal: string; factories: Record<string, FactoryFees> };

function isRevert(error: unknown): boolean {
  return error instanceof BaseError && Boolean(error.walk(cause => cause instanceof ContractFunctionRevertedError));
}

// The fees of one factory of a row, or undefined when the row does not list it.
async function readFees(
  read: () => Promise<readonly [unknown, unknown, bigint, bigint]>,
): Promise<FactoryFees | undefined> {
  try {
    const [, , beneficiaryFee, sweepTip] = await read();
    return { sweepTip: sweepTip.toString(), beneficiaryFee: beneficiaryFee.toString() };
  } catch (error) {
    if (!isRevert(error)) throw error;
    return undefined;
  }
}

// The row that the table holds for a token now: its Portal, or zero, and the fees of each of `factories` it lists.
export async function readLiveRow(
  client: PublicClient,
  table: Address,
  token: Address,
  factories: string[],
): Promise<LiveRow> {
  const portal = (
    await client.readContract({ address: table, abi: tableAbi, functionName: '$rows', args: [token] })
  ).toLowerCase();
  const listed: Record<string, FactoryFees> = {};
  if (portal !== zeroAddress)
    for (const factory of factories) {
      const fees = await readFees(() =>
        client.readContract({ address: table, abi: tableAbi, functionName: 'rowFor', args: [token, factory as Address] }),
      );
      if (fees) listed[factory.toLowerCase()] = fees;
    }
  return { portal, factories: listed };
}

function canonical(fees: Record<string, FactoryFees>): string {
  return JSON.stringify(
    Object.keys(fees)
      .map(key => key.toLowerCase())
      .sort()
      .map(key => [key, { sweepTip: fees[key]!.sweepTip, beneficiaryFee: fees[key]!.beneficiaryFee }]),
  );
}

export function sameRow(a: LiveRow, b: LiveRow): boolean {
  return a.portal.toLowerCase() === b.portal.toLowerCase() && canonical(a.factories) === canonical(b.factories);
}

// The live shape of a row that lists `factories`.
export function liveShape(portal: string, factories: ListedFactories): LiveRow {
  return {
    portal: portal.toLowerCase(),
    factories: Object.fromEntries(
      Object.entries(factories).map(([factory, { sweepTip, beneficiaryFee }]) => [factory, { sweepTip, beneficiaryFee }]),
    ),
  };
}

export type RowWrite = { key: string; token: string; target: LiveRow };

// The write of each row that name-core lists on its table.
export function tableRowWrites(rows: Record<string, TableRow>): RowWrite[] {
  return Object.entries(rows).map(([key, row]) => ({ key, token: row.token, target: liveShape(row.portal, row.factories) }));
}

// A write that a row needs: a new row for an unlisted token, or the factories that a listed row lacks.
export type PlannedRowWrite = RowWrite & {
  listed: boolean;
  added: { sipaFactory: Address; beneficiaryFee: bigint; sweepTip: bigint }[];
};

// The writes that bring the table to `rows`. The table is append-only: a listed row keeps its Portal and a listed
// factory keeps its fees, so a target that differs from either needs a new forwarding table.
export async function planRowWrites(client: PublicClient, table: Address, rows: RowWrite[]): Promise<PlannedRowWrite[]> {
  const writes: PlannedRowWrite[] = [];
  for (const row of rows) {
    const { key, token, target } = row;
    const factories = Object.keys(target.factories);
    const live = await readLiveRow(client, table, token as Address, factories);
    if (sameRow(live, target)) continue;
    requireValue(
      live.portal === zeroAddress || live.portal === target.portal.toLowerCase(),
      `row ${key} routes to Portal ${live.portal}, not ${target.portal}; a listed row keeps its Portal, so a new ` +
        'bridge needs a new forwarding table ID',
    );
    for (const [factory, fees] of Object.entries(live.factories))
      requireValue(
        canonical({ [factory]: fees }) === canonical({ [factory]: target.factories[factory]! }),
        `row ${key} lists SIPA factory ${factory} with ${JSON.stringify(fees)}, not ${JSON.stringify(target.factories[factory])}; ` +
          'a listed factory keeps its fees, so a new fee needs a new forwarding table ID',
      );
    writes.push({
      ...row,
      listed: live.portal !== zeroAddress,
      added: factories
        .filter(factory => !(factory in live.factories))
        .map(factory => ({
          sipaFactory: factory as Address,
          beneficiaryFee: BigInt(target.factories[factory]!.beneficiaryFee),
          sweepTip: BigInt(target.factories[factory]!.sweepTip),
        })),
    });
  }
  return writes;
}

// Adds each row or factory that the target has and the table does not. Returns the transaction of each written row.
export async function writeRows(
  client: PublicClient,
  wallet: WalletClient,
  table: Address,
  rows: RowWrite[],
): Promise<Record<string, string>> {
  const account = wallet.account!;
  const txHashes: Record<string, string> = {};
  for (const { key, token, target, listed, added } of await planRowWrites(client, table, rows)) {
    // A new token gets its row; a listed token gets only the factories it lacks.
    let hash: Hex;
    if (listed) {
      const request = {
        address: table,
        abi: tableAbi,
        functionName: 'addFactories',
        args: [token as Address, added],
      } as const;
      await client.simulateContract({ ...request, account });
      hash = await wallet.writeContract({ ...request, chain: wallet.chain, account });
    } else {
      const request = {
        address: table,
        abi: tableAbi,
        functionName: 'addRow',
        args: [token as Address, target.portal as Address, added],
      } as const;
      await client.simulateContract({ ...request, account });
      hash = await wallet.writeContract({ ...request, chain: wallet.chain, account });
    }
    const receipt = await waitForReceipt(client, hash);
    requireValue(receipt.status === 'success', `${listed ? 'addFactories' : 'addRow'} for row ${key} failed: ${hash}`);
    txHashes[key] = hash;
    console.error(`Row ${key}: ${token} -> ${target.portal} (${hash})`);
  }
  return txHashes;
}
