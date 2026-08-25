import { getContractClassFromArtifact } from '@aztec/stdlib/contract';

import { OxideTokenContractArtifact } from '@oxide/noir-contracts.js/OxideToken';

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

import type { ReleaseArtifacts } from './env_manifest.js';

const L1_ARTIFACTS = {
  portal: 'l1-contracts/out/OxidePortal.sol/OxidePortal.json',
  pool: 'l1-contracts/out/Pool.sol/Pool.json',
  depositSubsidyManager: 'l1-contracts/out/DepositSubsidyManager.sol/DepositSubsidyManager.json',
  withdrawalSubsidyManager: 'l1-contracts/out/WithdrawalSubsidyManager.sol/WithdrawalSubsidyManager.json',
  operationExecutor: 'l1-contracts/out/OperationExecutor.sol/OperationExecutor.json',
  firstProverProofSubmitter: 'l1-contracts/out/FirstProverProofSubmitter.sol/FirstProverProofSubmitter.json',
} as const;

const VK_PATHS = {
  frozenNotesVkSha256: 'noir-projects/frozen_notes_refund/target/keys/vk',
  frozenDepositVkSha256: 'noir-projects/frozen_deposit_refund/target/keys/vk',
  unprocessedDepositVkSha256: 'noir-projects/unprocessed_deposit_refund/target/keys/vk',
} as const;

const TEE_APPLICATION_INPUTS = [
  'enclave/Dockerfile',
  'enclave/start.sh',
  'enclave/nsm-attest/Cargo.lock',
  'enclave/nsm-attest/Cargo.toml',
  'enclave/nsm-attest/rust-toolchain.toml',
  'enclave/nsm-attest/src',
  'yarn-project/yarn.lock',
  'yarn-project/oxide-lib/package.json',
  'yarn-project/oxide-lib/dest',
  'yarn-project/tee-enclave/package.json',
  'yarn-project/tee-enclave/dest',
] as const;

function sha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function requiredFile(repoRoot: string, relative: string): Buffer {
  try {
    return readFileSync(path.join(repoRoot, relative));
  } catch (err) {
    throw new Error(`release artifact missing at ${relative} — run \`oxide build\`: ${(err as Error).message}`);
  }
}

function creationCodeSha256(repoRoot: string, relative: string): string {
  let artifact: { bytecode?: { object?: string } };
  try {
    artifact = JSON.parse(requiredFile(repoRoot, relative).toString('utf8')) as typeof artifact;
  } catch (err) {
    throw new Error(`invalid Forge artifact ${relative}: ${(err as Error).message}`);
  }
  const hex = artifact.bytecode?.object?.replace(/^0x/, '');
  if (!hex || !/^[0-9a-fA-F]+$/.test(hex) || hex.length % 2 !== 0) {
    throw new Error(`Forge artifact ${relative} has no concrete creation bytecode`);
  }
  return sha256(Buffer.from(hex, 'hex'));
}

function filesUnder(repoRoot: string, relative: string): string[] {
  const absolute = path.join(repoRoot, relative);
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(absolute);
  } catch (err) {
    throw new Error(`TEE application input missing at ${relative} — run \`oxide build\`: ${(err as Error).message}`);
  }
  if (stat.isFile()) {
    return [relative];
  }
  return readdirSync(absolute)
    .flatMap(name => filesUnder(repoRoot, path.join(relative, name)))
    .sort();
}

/** Hash the source-only runtime bundle. Portal/chain/rollup stamping is intentionally excluded and is
 * represented by the deployment's EIF hash and PCR0 instead. */
export function teeApplicationSha256(repoRoot: string): string {
  const files = TEE_APPLICATION_INPUTS.flatMap(relative => filesUnder(repoRoot, relative)).sort();
  const hash = createHash('sha256');
  for (const relative of files) {
    hash.update(relative.split(path.sep).join('/')).update('\0').update(requiredFile(repoRoot, relative));
  }
  return hash.digest('hex');
}

export async function readReleaseArtifacts(repoRoot: string, chainId: string): Promise<ReleaseArtifacts> {
  const fpcArtifact =
    chainId === '1'
      ? 'l1-contracts/out/FPCFunderDAI.sol/FPCFunderDAI.json'
      : 'l1-contracts/out/FPCFunderTestnet.sol/FPCFunderTestnet.json';
  const l2ArtifactPath = 'yarn-project/noir-contracts.js/artifacts/oxide_token_contract-OxideToken.json';
  const contractClass = await getContractClassFromArtifact(OxideTokenContractArtifact);

  return {
    l1CreationCodeSha256: {
      portal: creationCodeSha256(repoRoot, L1_ARTIFACTS.portal),
      pool: creationCodeSha256(repoRoot, L1_ARTIFACTS.pool),
      depositSubsidyManager: creationCodeSha256(repoRoot, L1_ARTIFACTS.depositSubsidyManager),
      withdrawalSubsidyManager: creationCodeSha256(repoRoot, L1_ARTIFACTS.withdrawalSubsidyManager),
      operationExecutor: creationCodeSha256(repoRoot, L1_ARTIFACTS.operationExecutor),
      firstProverProofSubmitter: creationCodeSha256(repoRoot, L1_ARTIFACTS.firstProverProofSubmitter),
      fpcFunder: creationCodeSha256(repoRoot, fpcArtifact),
    },
    l2: {
      oxideTokenClassId: contractClass.id.toString(),
      oxideTokenArtifactSha256: sha256(requiredFile(repoRoot, l2ArtifactPath)),
    },
    refundCircuits: {
      frozenNotesVkSha256: sha256(requiredFile(repoRoot, VK_PATHS.frozenNotesVkSha256)),
      frozenDepositVkSha256: sha256(requiredFile(repoRoot, VK_PATHS.frozenDepositVkSha256)),
      unprocessedDepositVkSha256: sha256(requiredFile(repoRoot, VK_PATHS.unprocessedDepositVkSha256)),
    },
    teeApplicationSha256: teeApplicationSha256(repoRoot),
  };
}
