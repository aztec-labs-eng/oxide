import { AztecNodeService } from '@aztec/aztec-node';
import { Fr } from '@aztec/foundation/curves/bn254';
import { SimulatorRecorderWrapper } from '@aztec/simulator/server';
import { FunctionSelector } from '@aztec/stdlib/abi';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { TxHash } from '@aztec/stdlib/tx';

import { beforeAll, describe, expect, it } from '@jest/globals';
import { fileURLToPath } from 'node:url';

import { loadConfig } from '../config.js';
import { installL2Coverage } from './install_l2_coverage.js';
import { L2Collector, type L2Node } from './l2_collector.js';
import type { L2Index } from './l2_format.js';
import { buildL2Index } from './l2_index.js';

const repo = fileURLToPath(new URL('../../../..', import.meta.url));

/** The fixture config with the real OxideToken artifact, which the bootstrap builds. */
function l2Config() {
  const config = loadConfig(new URL('../../fixtures/forge-project/e2e-coverage.config.json', import.meta.url));
  const token = `${repo}noir-projects/oxide_token_contract/target/oxide_token_contract-OxideToken.json`;
  return { ...config, root: repo, l2: { artifacts: [token], notApplicable: [] } };
}

type Outcome = 'success' | 'app_logic_reverted' | 'dropped' | 'throws';

describe('L2Collector', () => {
  let index: L2Index;
  let token: AztecAddress;
  let unknown: AztecAddress;
  let consumeSelector: string;
  const outcomes = new Map<string, Outcome>();

  const node: L2Node = {
    getTxReceipt: hash => {
      const outcome = outcomes.get(hash.toString());
      if (outcome === 'throws') {
        return Promise.reject(new Error('node is down'));
      }
      return Promise.resolve(
        (outcome === 'dropped'
          ? { txHash: hash, status: 'dropped' }
          : { txHash: hash, status: 'proposed', executionResult: outcome, blockNumber: 7 }) as never,
      );
    },
    getContract: address => {
      const classId = address.equals(token) ? index.contracts.find(c => c.name === 'OxideToken')!.classId : '0x2a';
      return Promise.resolve({ currentContractClassId: Fr.fromString(classId) } as never);
    },
  };

  /** Records a transaction that `target` accepted, with one enqueued public call. */
  function sendTx(
    collector: L2Collector,
    outcome: Outcome,
    address: AztecAddress,
    selector: string,
    target: object = node,
  ) {
    const hash = TxHash.random();
    outcomes.set(hash.toString(), outcome);
    const call = { request: { contractAddress: address }, calldata: [FunctionSelector.fromString(selector).toField()] };
    collector.recordTx({ getTxHash: () => hash, getPublicCallRequestsWithCalldata: () => [call] as never }, target);
  }

  beforeAll(async () => {
    index = (await buildL2Index(l2Config()))!;
    token = await AztecAddress.random();
    unknown = await AztecAddress.random();
    const selectors = index.contracts.find(c => c.name === 'OxideToken')!.publicSelectors;
    consumeSelector = Object.keys(selectors).find(s => selectors[s] === 'consume_signer_registration')!;
  });

  it('counts the public calls of mined transactions that succeeded, and nothing from dropped or reverted ones', async () => {
    const collector = new L2Collector();
    collector.recordCircuit('OxideToken', 'transfer');
    sendTx(collector, 'success', token, consumeSelector);
    sendTx(collector, 'dropped', token, consumeSelector);
    sendTx(collector, 'app_logic_reverted', token, consumeSelector);
    sendTx(collector, 'success', unknown, consumeSelector);
    await collector.flush(node, index);
    expect(collector.meta).toEqual({
      complete: true,
      txsSent: 4,
      txsCounted: 2,
      txsNotCounted: 2,
      unknownCalls: 1,
      errors: [],
    });
    expect(collector.units()).toEqual(['noir:OxideToken.consume_signer_registration', 'noir:OxideToken.transfer']);
  });

  it('counts only public calls whose transaction succeeded', async () => {
    const collector = new L2Collector();
    sendTx(collector, 'app_logic_reverted', token, consumeSelector);
    await collector.flush(node, index);
    expect(collector.units()).toEqual([]);
  });

  it('resolves each transaction on the node that accepted it, and is complete only when every node flushed', async () => {
    const collector = new L2Collector();
    const other: L2Node = { ...node };
    sendTx(collector, 'success', token, consumeSelector, other);
    await collector.flush(node, index);
    expect(collector.meta).toMatchObject({ complete: false, txsCounted: 0 });
    await collector.flush(other, index);
    expect(collector.meta).toMatchObject({ complete: true, txsCounted: 1 });
    expect(collector.units()).toEqual(['noir:OxideToken.consume_signer_registration']);
  });

  it('records a failed lookup as an error, so the data is not valid', async () => {
    const collector = new L2Collector();
    sendTx(collector, 'throws', token, consumeSelector);
    await collector.flush(node, index);
    expect(collector.meta).toMatchObject({ complete: false, errors: ['flush: node is down'] });
  });
});

describe('installL2Coverage', () => {
  const collector = new L2Collector();

  beforeAll(async () => {
    await installL2Coverage(() => collector);
  });

  it('records each circuit that a PXE runs', async () => {
    const simulator = { executeUserCircuit: () => Promise.resolve({}) };
    const recorder = {
      wrapCallback: (callback: unknown) => callback,
      record: async (_: unknown, run: () => Promise<object>) => ({
        result: await run(),
        recording: { oracleCalls: [] },
      }),
    };
    const wrapper = new SimulatorRecorderWrapper(simulator as never, recorder as never);
    await wrapper.executeUserCircuit(
      {} as never,
      { contractName: 'Broadcaster', name: 'broadcast_l1_operation_2k', bytecode: Buffer.alloc(0) } as never,
      (() => {}) as never,
    );
    expect(collector.units()).toContain('noir:Broadcaster.broadcast_l1_operation_2k');
  });

  it('records no transaction that the node rejects', async () => {
    const tx = { getTxHash: () => TxHash.random(), getPublicCallRequestsWithCalldata: () => [] };
    await expect(AztecNodeService.prototype.sendTx.call({} as never, tx as never)).rejects.toThrow();
    expect(collector.meta.txsSent).toBe(0);
  });
});
