import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';

import { checkContractConstants } from '../contracts/check_contract_constants.js';
import { buildRun, requireValue, root } from '../lib/commands.js';

const refundVerifiers = ['FrozenNotesRefundVerifier', 'FrozenDepositsRefundVerifier', 'UnprocessedDepositRefundVerifier'];

// build_bridge_l1_contracts [--refund-verifiers]: builds the L1 contracts of a bridge and its bridge factory into
// dist/l1_contracts. The bridge factory flow adds --refund-verifiers after build_refund_verifiers, so the verifiers it
// deploys are the ones built from the circuits. A bridge does not deploy verifiers.
export function buildBridgeL1Contracts(args: string[]): void {
  requireValue(
    args.length === 0 || (args.length === 1 && args[0] === '--refund-verifiers'),
    'usage: build_bridge_l1_contracts [--refund-verifiers]',
  );
  const withVerifiers = args.length === 1;
  const l1 = path.join(root, 'l1-contracts');
  checkContractConstants([]);
  for (const dependency of [
    'node_modules/@aztec-foundation/l1-artifacts/package.json',
    '.deps/nitro-validator/src/NitroValidator.sol',
    '.deps/solidity-lib/contracts/libs/crypto/ECDSA384.sol',
  ])
    requireValue(existsSync(path.join(l1, dependency)), `Missing ${dependency}; run setup_l1_dependencies first`);
  if (withVerifiers) {
    for (const name of refundVerifiers) {
      const generated = path.join(root, 'dist/refund_verifiers/solidity', `${name}.sol`);
      const checkedIn = path.join(l1, 'src/generated', `${name}.sol`);
      requireValue(
        existsSync(generated) && readFileSync(generated).equals(readFileSync(checkedIn)),
        `Build refund verifiers first; ${name} is missing or differs from the L1 source`,
      );
    }
  }
  rmSync(path.join(root, 'dist/l1_contracts'), { recursive: true, force: true });
  buildRun(
    'aztec-forge',
    [
      'build',
      '--force',
      '--sizes',
      'src/core/OxidePortal.sol',
      'src/core/PortalFactory.sol',
      'src/core/TeeRegistry.sol',
      'src/core/lib/CertManager.sol',
      'src/core/lib/NitroValidator.sol',
      'src/periphery/PlainWithdrawalExecutor.sol',
      'src/periphery/StablecoinWithdrawalExecutor.sol',
      'src/periphery/FirstProverProofSubmitter.sol',
      'src/periphery/PlainWithdrawalSubsidy.sol',
      'src/periphery/StablecoinWithdrawalSubsidy.sol',
      'src/periphery/OperationExecutor.sol',
      'src/periphery/ProverSubsidy.sol',
      'src/periphery/fpc_funder/FPCFunderTestnet.sol',
      'src/periphery/fpc_funder/FPCFunderDAI.sol',
      ...(withVerifiers ? refundVerifiers.map(name => `src/generated/${name}.sol`) : []),
    ],
    l1,
  );
}
