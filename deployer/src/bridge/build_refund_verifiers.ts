import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';

import { buildRun, noArgs, requireValue, root } from '../lib/commands.js';

export function buildRefundVerifiers(args: string[]): void {
  noArgs(args, 'build_refund_verifiers');
  const output = path.join(root, 'dist/refund_verifiers');
  rmSync(output, { recursive: true, force: true });
  for (const directory of ['circuits', 'keys', 'solidity'])
    mkdirSync(path.join(output, directory), { recursive: true });
  for (const [circuitName, verifierName] of [
    ['frozen_notes_refund', 'FrozenNotesRefundVerifier'],
    ['frozen_deposits_refund', 'FrozenDepositsRefundVerifier'],
    ['unprocessed_deposit_refund', 'UnprocessedDepositRefundVerifier'],
  ] as const) {
    const project = path.join(root, 'noir-projects', circuitName);
    const circuit = path.join(output, 'circuits', `${circuitName}.json`);
    const keyDirectory = path.join(output, 'keys', circuitName);
    const verifier = path.join(output, 'solidity', `${verifierName}.sol`);
    const cachedCircuit = path.join(project, 'target', `${circuitName}.json`);
    if (process.env.NOIR_BUILD_CACHE_HIT !== 'true' || !existsSync(cachedCircuit))
      buildRun('aztec-nargo', ['compile'], project);
    copyFileSync(cachedCircuit, circuit);
    buildRun('aztec-bb', ['write_vk', '-b', circuit, '-o', keyDirectory, '-t', 'evm']);
    buildRun('aztec-bb', [
      'write_solidity_verifier',
      '-k',
      path.join(keyDirectory, 'vk'),
      '-o',
      verifier,
      '-t',
      'evm',
      '--optimized',
    ]);
    const checkedIn = path.join(root, 'l1-contracts/src/generated', `${verifierName}.sol`);
    requireValue(readFileSync(verifier).equals(readFileSync(checkedIn)), `${verifierName} differs from ${checkedIn}`);
  }
}
