import type { L2Collector } from './l2_collector.js';

let installed = false;

/**
 * Patches the Aztec prototypes that every in-process PXE and node use, so that `collector()` sees each circuit a PXE
 * runs and each transaction the node accepts. The patches depend on Aztec 5.2.0 internals:
 * `SimulatorRecorderWrapper.executeUserCircuit` and `AztecNodeService.sendTx`. The modules load here, so a test
 * file that does not use coverage never loads them for it.
 */
export async function installL2Coverage(collector: () => L2Collector | undefined): Promise<void> {
  if (installed) {
    return;
  }
  installed = true;
  const { SimulatorRecorderWrapper } = await import('@aztec/simulator/server');
  const { AztecNodeService } = await import('@aztec/aztec-node');

  const simulator = SimulatorRecorderWrapper.prototype;
  const executeUserCircuit = simulator.executeUserCircuit;
  simulator.executeUserCircuit = function (this: typeof simulator, input, artifact, callback) {
    collector()?.recordCircuit(artifact.contractName, artifact.name);
    return executeUserCircuit.call(this, input, artifact, callback);
  };

  const node = AztecNodeService.prototype;
  const sendTx = node.sendTx;
  node.sendTx = async function (this: typeof node, tx) {
    await sendTx.call(this, tx);
    collector()?.recordTx(tx, this);
  };
}
