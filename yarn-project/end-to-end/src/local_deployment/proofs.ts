import { findPackageRoot } from '@aztec-foundation/bb.js/platform';

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';

import { ROOT } from './config.js';

export function selectProofs(enableProofs: boolean, env: NodeJS.ProcessEnv = process.env) {
  if (!enableProofs) {
    return { proofs: 'mock' as const, bbBinaryPath: undefined };
  }
  const packageRoot = findPackageRoot();
  if (!packageRoot) {
    throw new Error('Cannot find the pinned Barretenberg package');
  }
  const { version } = JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8')) as {
    version: string;
  };
  const execute = (binary: string, args: string[]) =>
    execFileSync(binary, args, { encoding: 'utf8', timeout: 10_000 }).trim();
  const verify = (binary: string) => {
    let actualVersion: string;
    let help: string;
    try {
      actualVersion = execute(binary, ['--version']);
      help = execute(binary, ['--help']);
    } catch {
      throw new Error(`Cannot execute AVM prover ${binary}. Set OXIDE_LOCAL_BB_BINARY or omit --enable-proofs.`);
    }
    if (actualVersion !== version) {
      throw new Error(`AVM prover version ${actualVersion} does not match pinned version ${version}`);
    }
    if (!/^Aztec Virtual Machine \(AVM\): enabled\r?$/m.test(help)) {
      throw new Error('The selected prover must report AVM enabled; the standard aztec-bb binary does not');
    }
  };
  const directory = path.join(ROOT, '.context/local-tools', `bb-avm-${version}-${process.platform}-${process.arch}`);
  const binary = env.OXIDE_LOCAL_BB_BINARY
    ? path.resolve(ROOT, env.OXIDE_LOCAL_BB_BINARY)
    : path.join(directory, 'aztec-bb-avm');
  if (!env.OXIDE_LOCAL_BB_BINARY && !existsSync(binary)) {
    if (process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch)) {
      throw new Error(
        `No published AVM prover for ${process.platform}/${process.arch}. Omit --enable-proofs or set OXIDE_LOCAL_BB_BINARY.`,
      );
    }
    mkdirSync(directory, { recursive: true });
    const temporary = mkdtempSync(path.join(directory, 'download-'));
    try {
      const arch = process.arch === 'x64' ? 'amd64' : 'arm64';
      const archive = path.join(temporary, 'bb-avm.tar.gz');
      const url = `https://github.com/AztecProtocol/aztec-packages/releases/download/v${version}/barretenberg-avm-${arch}-linux.tar.gz`;
      execFileSync('curl', ['-fsSL', '--retry', '2', '-o', archive, url], { timeout: 60_000 });
      execFileSync('tar', ['xzf', archive, '-C', temporary], { timeout: 10_000 });
      verify(path.join(temporary, 'bb-avm'));
      renameSync(path.join(temporary, 'bb-avm'), binary);
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  }
  verify(binary);
  return { proofs: 'real' as const, bbBinaryPath: binary };
}
