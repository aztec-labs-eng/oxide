import { type Fr, GrumpkinScalar } from '@aztec/aztec.js/fields';
import { ARCHIVE_HEIGHT, L1_TO_L2_MSG_TREE_HEIGHT } from '@aztec/constants';
import { jsonStringify } from '@aztec/foundation/json-rpc';
import { type ZodFor, schemas } from '@aztec/foundation/schemas';
import { MembershipWitness } from '@aztec/foundation/trees';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { EthAddress } from '@aztec/stdlib/block';
import { CompleteAddress } from '@aztec/stdlib/contract';
import { NullifierMembershipWitness, PublicDataWitness } from '@aztec/stdlib/trees';
import { BlockHeader } from '@aztec/stdlib/tx';

import { AccountInstancePreimageSchema } from '@oxide/oxide-lib/account_address.js';
import {
  K1NoteSignatureSchema,
  OutboxWithdrawalSchema,
  PortalContextSchema,
  SpentDepositSchema,
  TxEffectsHintsSchema,
} from '@oxide/oxide-lib/types.js';

import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

import type { DepositHistory, SpendHistory } from './history.js';

/**
 * A corpus's op class. `spend` and `deposit` exercise `signTokenOperation`; the rest each target their own RPC.
 * Refund and finalization classes reuse the spend/deposit histories, which already carry the frozen-tip artifacts.
 */
export type OpClass =
  | 'spend'
  | 'deposit'
  | 'noop'
  | 'frozen-notes-refund'
  | 'frozen-deposit-refund'
  | 'unprocessed-deposit-refund'
  | 'withdrawal-finalization';

/** Which history a class needs; refunds/finalization ride on the same two fabricated histories. */
export const HISTORY_KIND_FOR_CLASS: Record<OpClass, 'spend' | 'deposit' | 'noop'> = {
  spend: 'spend',
  deposit: 'deposit',
  noop: 'noop',
  'frozen-notes-refund': 'spend',
  'withdrawal-finalization': 'spend',
  'frozen-deposit-refund': 'deposit',
  'unprocessed-deposit-refund': 'deposit',
};

// Same wrap as oxide-lib types.ts: CompleteAddress.schema's async fromString collapses the inferred type to `never`.
const completeAddressSchema = z
  .string()
  .transform(s => CompleteAddress.fromString(s)) as unknown as ZodFor<CompleteAddress>;

const SyntheticOwnerSchema = z.object({
  completeAddress: completeAddressSchema,
  masterNullifierHidingKey: GrumpkinScalar.schema,
  instance: AccountInstancePreimageSchema,
  passkeyPrivateKey: schemas.BigInt,
});

const SpendableNoteSchema = z.object({
  txIndexInBlock: z.number().int().nonnegative(),
  amount: schemas.Fr,
  randomness: schemas.Fr,
  uniqueNoteHash: schemas.Fr,
  owner: SyntheticOwnerSchema,
  signature: K1NoteSignatureSchema,
});

const FabricatedWithdrawalSchema = z.object({
  withdrawal: OutboxWithdrawalSchema,
  messageHash: schemas.Fr,
  signature: K1NoteSignatureSchema,
});

/** Frozen-tip artifacts shared by every refund flow. */
const frozenTipFields = {
  frozenArchiveRoot: schemas.Fr,
  tipWitness: MembershipWitness.schemaFor(ARCHIVE_HEIGHT),
  absentNullifierWitness: NullifierMembershipWitness.schema,
};

const SpendHistoryFileSchema = z.object({
  kind: z.enum(['spend', 'frozen-notes-refund', 'withdrawal-finalization']),
  portalContext: PortalContextSchema,
  anchorBlockHeader: BlockHeader.schema,
  sharedHints: TxEffectsHintsSchema,
  anchorBlockHashMembershipWitness: MembershipWitness.schemaFor(ARCHIVE_HEIGHT),
  signerApprovalWitness: PublicDataWitness.schema,
  notes: z.array(SpendableNoteSchema),
  createdWithdrawals: z.array(FabricatedWithdrawalSchema),
  archivedHints: TxEffectsHintsSchema,
  frozenMetadataAnchorWitness: MembershipWitness.schemaFor(ARCHIVE_HEIGHT),
  ...frozenTipFields,
});

const DepositHistoryFileSchema = z.object({
  kind: z.enum(['deposit', 'frozen-deposit-refund', 'unprocessed-deposit-refund']),
  portalContext: PortalContextSchema,
  anchorBlockHeader: BlockHeader.schema,
  deposits: z.array(SpentDepositSchema),
  recipients: z.array(SyntheticOwnerSchema),
  unprocessedLeafIndexBase: z.number().int().nonnegative(),
  depositMessageWitnesses: z.array(MembershipWitness.schemaFor(L1_TO_L2_MSG_TREE_HEIGHT)),
  ...frozenTipFields,
});

const NoopHistoryFileSchema = z.object({
  kind: z.literal('noop'),
  portalContext: PortalContextSchema,
  anchorBlockHeader: BlockHeader.schema,
});

// Not a discriminated union: several kinds map to each shape, so try each schema in turn.
const HistoryFileSchema = z.union([SpendHistoryFileSchema, DepositHistoryFileSchema, NoopHistoryFileSchema]);

/**
 * A loaded history, tagged with the op class it was fabricated for. Spend-backed classes share one shape and
 * deposit-backed classes another, so the tag selects the request builder rather than the stored fields.
 */
export type HistoryFile =
  | ({ kind: 'spend' | 'frozen-notes-refund' | 'withdrawal-finalization' } & SpendHistory)
  | ({ kind: 'deposit' | 'frozen-deposit-refund' | 'unprocessed-deposit-refund' } & DepositHistory)
  | { kind: 'noop'; portalContext: z.output<typeof PortalContextSchema>; anchorBlockHeader: BlockHeader };

/**
 * Per-request small data. `indexes` select the inputs (notes or deposits) from the history; the two
 * randomness arrays set how many created notes and withdrawals absorb the value, one entry each, which also
 * keeps every output's hash distinct.
 */
export interface Variant {
  indexes: number[];
  noteRandomness: Fr[];
  withdrawalRandomness: Fr[];
  l2Owner: AztecAddress;
  l1Recipient: EthAddress;
  /** Executor a refund hands its funds to; the plain executor pays `l1Recipient` out of it. */
  refundExecutor: EthAddress;
}

const VariantSchema = z.object({
  indexes: z.array(z.number().int().nonnegative()),
  noteRandomness: z.array(schemas.Fr),
  withdrawalRandomness: z.array(schemas.Fr),
  l2Owner: AztecAddress.schema,
  l1Recipient: EthAddress.schema,
  refundExecutor: EthAddress.schema,
});

export interface Manifest {
  opClass: OpClass;
  histories: number;
  variantsPerHistory: number;
  /** Portal context in string form for eyeballing; the parsed one lives in each history file. */
  portalContext: Record<string, string>;
  params: Record<string, number>;
  approxRequestBytes: number;
}

export function writeCorpus(dir: string, manifest: Manifest, histories: HistoryFile[], variants: Variant[][]): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  histories.forEach((history, i) => {
    writeFileSync(join(dir, `history-${i}.json`), jsonStringify(history));
    writeFileSync(join(dir, `variants-${i}.jsonl`), variants[i].map(v => jsonStringify(v)).join('\n'));
  });
}

export interface Corpus {
  manifest: Manifest;
  histories: HistoryFile[];
  variants: Variant[][];
}

export async function loadCorpus(dir: string): Promise<Corpus> {
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as Manifest;
  const historyFiles = readdirSync(dir)
    .filter(f => /^history-\d+\.json$/.test(f))
    .sort((a, b) => parseInt(a.match(/\d+/)![0], 10) - parseInt(b.match(/\d+/)![0], 10));
  const histories: HistoryFile[] = [];
  const variants: Variant[][] = [];
  for (const file of historyFiles) {
    const idx = file.match(/\d+/)![0];
    histories.push(
      (await HistoryFileSchema.parseAsync(JSON.parse(readFileSync(join(dir, file), 'utf8')))) as HistoryFile,
    );
    const lines = readFileSync(join(dir, `variants-${idx}.jsonl`), 'utf8')
      .split('\n')
      .filter(Boolean);
    variants.push(await Promise.all(lines.map(line => VariantSchema.parseAsync(JSON.parse(line)))));
  }
  if (histories.length === 0) {
    throw new Error(`no history files found in ${dir}`);
  }
  return { manifest, histories, variants };
}
