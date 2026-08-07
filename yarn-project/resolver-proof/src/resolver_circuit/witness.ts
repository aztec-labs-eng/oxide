import { type InputMap, Noir, abi } from '@aztec/noir-noir_js';

import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

import { ResolverCircuit } from './artifact.js';

// acvm reads the program compressed; bb reads it decompressed.
const COMPRESSED_BYTECODE = Buffer.from(ResolverCircuit.bytecode, 'base64');

const BYTECODE_FILE = 'bytecode';
const INPUT_WITNESS_FILE = 'input_witness.toml';
const OUTPUT_WITNESS_NAME = 'output_witness';

/**
 * Solves the circuit, returning the decompressed witness bb proves over. `acvmBinaryPath` picks the native solver
 * (~30% faster on this circuit, byte-identical witness); absent → the in-process wasm solver bundled with noir_js.
 */
export async function generateWitness(inputMap: InputMap, acvmBinaryPath?: string): Promise<Buffer> {
  if (acvmBinaryPath === undefined) {
    const { witness } = await new Noir(ResolverCircuit).execute(inputMap);
    return gunzipSync(witness);
  }

  // The solver reads and writes files, and concurrent resolves must not share any of them.
  const dir = await mkdtemp(join(tmpdir(), 'resolver-acvm-'));
  try {
    let inputWitness = '';
    abi.abiEncode(ResolverCircuit.abi, inputMap).forEach((value, index) => {
      inputWitness += `${index} = '${value}'\n`;
    });
    await Promise.all([
      writeFile(join(dir, INPUT_WITNESS_FILE), inputWitness),
      writeFile(join(dir, BYTECODE_FILE), COMPRESSED_BYTECODE),
    ]);
    await runAcvm(acvmBinaryPath, dir);
    return gunzipSync(await readFile(join(dir, `${OUTPUT_WITNESS_NAME}.gz`)));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function runAcvm(acvmBinaryPath: string, dir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      acvmBinaryPath,
      [
        'execute',
        '--working-directory',
        dir,
        '--bytecode',
        BYTECODE_FILE,
        '--input-witness',
        INPUT_WITNESS_FILE,
        '--output-witness',
        OUTPUT_WITNESS_NAME,
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.once('error', err => reject(new Error(`could not run acvm at ${acvmBinaryPath}: ${err.message}`)));
    child.once('close', code => (code === 0 ? resolve() : reject(new Error(`acvm exited with ${code}: ${stderr}`))));
  });
}
