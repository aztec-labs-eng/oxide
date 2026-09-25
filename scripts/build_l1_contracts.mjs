import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { root, run } from './lib/commands.mjs';

const l1 = join(root, 'l1-contracts');
for (const dependency of [
  'node_modules/@aztec/l1-artifacts/package.json',
  '.deps/nitro-validator/src/NitroValidator.sol',
  '.deps/solidity-lib/contracts/libs/crypto/ECDSA384.sol',
]) {
  if (!existsSync(join(l1, dependency))) {
    throw new Error(`Missing ${dependency}; run node scripts/setup_l1_dependencies.mjs first`);
  }
}
for (const name of ['FrozenNotesRefundVerifier', 'FrozenDepositRefundVerifier', 'UnprocessedDepositRefundVerifier']) {
  const generated = join(root, 'dist/refund_verifiers/solidity', `${name}.sol`);
  const checkedIn = join(l1, 'src/generated', `${name}.sol`);
  if (!existsSync(generated) || !readFileSync(generated).equals(readFileSync(checkedIn))) {
    throw new Error(`Build refund verifiers first; ${name} is missing or differs from the L1 source`);
  }
}

rmSync(join(root, 'dist/l1_contracts'), { recursive: true, force: true });
run('aztec-forge', [
  'build', '--force', '--sizes',
  'src/core/OxidePortal.sol',
  'src/core/TeeRegistry.sol',
  'src/periphery/PlainWithdrawalExecutor.sol',
  'src/generated/FrozenNotesRefundVerifier.sol',
  'src/generated/FrozenDepositRefundVerifier.sol',
  'src/generated/UnprocessedDepositRefundVerifier.sol',
], l1);
