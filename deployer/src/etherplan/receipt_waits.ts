import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { record, requireValue, root } from '../lib/commands.js';

type Json = Record<string, unknown>;

export function saveReceiptWaits(
  project: string,
  workspace: string,
  kind: string,
  receiptWaits: number,
  wallMs: number,
  details: Json = {},
): void {
  requireValue(/^(features\/)?[a-z][a-z0-9-]*$/.test(project), 'invalid receipt-wait project');
  requireValue(/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(workspace), 'invalid receipt-wait workspace');
  requireValue(Number.isSafeInteger(receiptWaits) && receiptWaits >= 0, 'invalid receipt-wait count');
  requireValue(Number.isSafeInteger(wallMs) && wallMs >= 0, 'invalid receipt-wait elapsed time');
  const entry = { project, workspace, kind, receiptWaits, wallMs, ...details };
  const directory = path.join(root, 'dist/receipt-waits');
  mkdirSync(directory, { recursive: true });
  appendFileSync(
    path.join(directory, `${workspace}--${project.replaceAll('/', '-')}.jsonl`),
    `${JSON.stringify(entry)}\n`,
  );
  console.error(JSON.stringify(entry));
}

// Count barriers, not transactions: transactions in one pipeline wave share a receipt wait.
export function applyWaits(report: Json): number {
  requireValue(typeof report.pipeline === 'boolean' && Array.isArray(report.transactions), 'invalid apply report');
  const transactions = report.transactions.map((value: unknown) => record(value, 'apply transaction'));
  if (!report.pipeline) return transactions.length;
  const waves = transactions.map(transaction => {
    requireValue(Number.isSafeInteger(transaction.wave) && Number(transaction.wave) > 0, 'missing transaction wave');
    return Number(transaction.wave);
  });
  return new Set(waves).size;
}

// One JSON line per successful apply or script send. The raw Etherplan report stays beside its saved plan.
export function recordReceiptWaits(args: string[]): void {
  const [kind, project, workspace, file, elapsed, ...extra] = args;
  requireValue(
    (kind === 'apply' || kind === 'script') && project && workspace && file && elapsed && extra.length === 0,
    'usage: record_receipt_waits {apply|script} PROJECT WORKSPACE REPORT_JSON ELAPSED_SECONDS',
  );
  requireValue(/^(features\/)?[a-z][a-z0-9-]*$/.test(project), 'invalid receipt-wait project');
  requireValue(/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(workspace), 'invalid receipt-wait workspace');
  requireValue(/^[0-9]+$/.test(elapsed), 'invalid receipt-wait elapsed time');
  const report = record(JSON.parse(readFileSync(file, 'utf8')), 'receipt-wait report');
  if (kind === 'script') {
    requireValue([1, '1', '0x1'].includes(report.status as string | number), 'script transaction failed');
    requireValue(typeof report.transactionHash === 'string', 'missing script transaction hash');
  } else requireValue(report.status === 'applied', 'apply did not complete');
  saveReceiptWaits(
    project,
    workspace,
    kind,
    kind === 'apply' ? applyWaits(report) : 1,
    Number(elapsed) * 1000,
    kind === 'apply'
      ? { transactions: report.transactionsSigned, timings: report.timings }
      : { transactions: 1, transactionHash: report.transactionHash },
  );
}
