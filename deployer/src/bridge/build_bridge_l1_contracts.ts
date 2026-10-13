import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';

import { checkContractConstants } from '../contracts/check_contract_constants.js';
import { buildRun, noArgs, requireValue, root } from '../lib/commands.js';

export function buildBridgeL1Contracts(args: string[]): void {
  noArgs(args, 'build_bridge_l1_contracts');
  const l1 = path.join(root, 'l1-contracts');
  checkContractConstants([]);
  for (const dependency of [
    'node_modules/@aztec/l1-artifacts/package.json',
    '.deps/nitro-validator/src/NitroValidator.sol',
    '.deps/solidity-lib/contracts/libs/crypto/ECDSA384.sol',
  ])
    requireValue(existsSync(path.join(l1, dependency)), `Missing ${dependency}; run setup_l1_dependencies first`);
  for (const name of ['FrozenNotesRefundVerifier', 'FrozenDepositRefundVerifier', 'UnprocessedDepositRefundVerifier']) {
    const generated = path.join(root, 'dist/refund_verifiers/solidity', `${name}.sol`);
    const checkedIn = path.join(l1, 'src/generated', `${name}.sol`);
    requireValue(
      existsSync(generated) && readFileSync(generated).equals(readFileSync(checkedIn)),
      `Build refund verifiers first; ${name} is missing or differs from the L1 source`,
    );
  }
  rmSync(path.join(root, 'dist/l1_contracts'), { recursive: true, force: true });
  buildRun(
    'aztec-forge',
    [
      'build',
      '--force',
      '--sizes',
      'src/core/OxidePortal.sol',
      'src/core/lib/CertManager.sol',
      'src/core/lib/NitroValidator.sol',
      'src/periphery/PlainWithdrawalExecutor.sol',
      'src/periphery/experiments/sky/SkyWithdrawalExecutor.sol',
      'src/periphery/FirstProverProofSubmitter.sol',
      'src/periphery/WithdrawalSubsidy.sol',
      'src/periphery/ProverSubsidy.sol',
      'src/periphery/fpc_funder/FPCFunderTestnet.sol',
      'src/periphery/fpc_funder/FPCFunderDAI.sol',
      'src/generated/FrozenNotesRefundVerifier.sol',
      'src/generated/FrozenDepositRefundVerifier.sol',
      'src/generated/UnprocessedDepositRefundVerifier.sol',
    ],
    l1,
  );
}
