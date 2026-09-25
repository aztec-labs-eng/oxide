import { copyFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { root, run } from './lib/commands.mjs';

const output = join(root, 'dist/refund_verifiers');
rmSync(output, { recursive: true, force: true });
for (const directory of ['circuits', 'keys', 'solidity']) {
  mkdirSync(join(output, directory), { recursive: true });
}

for (const [circuitName, verifierName] of [
  ['frozen_notes_refund', 'FrozenNotesRefundVerifier'],
  ['frozen_deposit_refund', 'FrozenDepositRefundVerifier'],
  ['unprocessed_deposit_refund', 'UnprocessedDepositRefundVerifier'],
]) {
  const project = join(root, 'noir-projects', circuitName);
  const circuit = join(output, 'circuits', `${circuitName}.json`);
  const keyDirectory = join(output, 'keys', circuitName);
  const verifier = join(output, 'solidity', `${verifierName}.sol`);

  run('aztec-nargo', ['compile'], project);
  copyFileSync(join(project, 'target', `${circuitName}.json`), circuit);
  run('aztec-bb', ['write_vk', '-b', circuit, '-o', keyDirectory, '-t', 'evm-no-zk']);
  run('aztec-bb', ['write_solidity_verifier', '-k', join(keyDirectory, 'vk'), '-o', verifier, '-t', 'evm-no-zk']);

  const checkedIn = join(root, 'l1-contracts/src/generated', `${verifierName}.sol`);
  if (!readFileSync(verifier).equals(readFileSync(checkedIn))) {
    throw new Error(`${verifierName} differs from ${checkedIn}`);
  }
}
