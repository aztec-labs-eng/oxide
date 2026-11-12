/* global self, postMessage */
/* eslint camelcase: ["error", { "properties": "never" }] -- ProveKit defines the proof format. */
// eslint-disable-next-line import-x/no-unresolved -- The isolated experiment installs and bundles this exact dependency.
import { decompressWitnessStack } from '@noir-lang/acvm_js';
// eslint-disable-next-line import-x/no-unresolved -- The isolated experiment installs and bundles this exact dependency.
import { Noir } from '@noir-lang/noir_js';

// eslint-disable-next-line import-x/no-unresolved -- wasm-bindgen generates this module in the static artifact directory.
import init, { Prover, Verifier, initThreadPool } from './pkg/provekit_wasm.js';

self.onmessage = async ({ data: configuration }) => {
  const stages = {};
  let prover;
  let verifier;
  try {
    let start = performance.now();
    await init();
    await initThreadPool(1);
    stages.runtimeMS = performance.now() - start;
    start = performance.now();
    const [pkp, pkv] = await Promise.all(
      ['smoke.pkp', 'smoke.pkv'].map(async name => {
        const response = await fetch(name);
        if (!response.ok) {
          throw new Error('Artifact unavailable');
        }
        return new Uint8Array(await response.arrayBuffer());
      }),
    );
    stages.artifactMS = performance.now() - start;
    start = performance.now();
    prover = new Prover(pkp);
    verifier = new Verifier(pkv);
    const circuit = JSON.parse(new TextDecoder().decode(prover.getCircuit()));
    const constraints = prover.getNumConstraints();
    const witnesses = prover.getNumWitnesses();
    stages.keyDecodeMS = performance.now() - start;
    start = performance.now();
    const { witness } = await new Noir(circuit).execute(configuration.inputs ?? { secret: '3', square: '9' });
    const stack = decompressWitnessStack(witness);
    stages.witnessMS = performance.now() - start;
    start = performance.now();
    const proof = prover.proveBytes(stack[0].witness);
    stages.proveMS = performance.now() - start;
    start = performance.now();
    verifier.verifyBytes(proof);
    stages.verifyMS = performance.now() - start;
    const decoded = JSON.parse(new TextDecoder().decode(proof));
    const expected = configuration.publicInputs ?? ['09' + '00'.repeat(31)];
    if (JSON.stringify(decoded.public_inputs) !== JSON.stringify(expected)) {
      throw new Error('Unexpected public input encoding');
    }
    const rejects = value => {
      try {
        verifier.verifyBytes(new TextEncoder().encode(JSON.stringify(value)));
        return false;
      } catch {
        return true;
      }
    };
    const changedClaim = structuredClone(decoded);
    changedClaim.public_inputs[0] =
      (decoded.public_inputs[0].startsWith('00') ? '01' : '00') + decoded.public_inputs[0].slice(2);
    const changedProof = structuredClone(decoded);
    changedProof.whir_r1cs_proof.narg_string = '';
    const negatives = {
      alteredClaimRejected: rejects(changedClaim),
      truncatedProofRejected: rejects(changedProof),
      malformedProofRejected: rejects({}),
    };
    if (!Object.values(negatives).every(Boolean)) {
      throw new Error('Negative verification failed');
    }
    postMessage({ type: 'result', stages, constraints, witnesses, negatives, proof }, [proof.buffer]);
  } catch (error) {
    postMessage({ type: 'error', stages, error: String(error) });
  } finally {
    prover?.free();
    verifier?.free();
  }
};
