import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { BlockNumber } from '@aztec/foundation/branded-types';
import { BlockHash } from '@aztec/stdlib/block';

import { describe, expect, it } from '@jest/globals';

import {
  type CheckpointedBlock,
  type ConsumeReceipt,
  type SignerApprovalNode,
  ensureSignerApproved,
} from './l2_signer_approval.js';

const TOKEN = AztecAddress.fromNumberUnsafe(0x1060);
const SLOT = new Fr(0x24d5);

interface FakeBlock extends CheckpointedBlock {
  value: Fr;
}

/** A node with an explicit checkpointed chain (one slot value per block) and an independent
 *  `latest` view. Each `getBlock('checkpointed')` call returns the current tip, then advances the
 *  tip by `advancePerPoll` blocks; a new block copies the value of the previous tip unless a
 *  scheduled override sets it. `replaceAt(number, value)` rewrites the block at that height with a
 *  new hash, as a reorg would. */
class FakeNode implements SignerApprovalNode {
  latest = Fr.ZERO;
  advancePerPoll = 1;
  readonly chain = new Map<number, FakeBlock>();
  readonly overrides = new Map<number, Fr>();
  private tip = BlockNumber(100);

  constructor(tipValue = Fr.ZERO) {
    this.chain.set(this.tip, { number: this.tip, hash: BlockHash.random(), value: tipValue });
  }

  setTipValue(value: Fr): void {
    this.chain.get(this.tip)!.value = value;
  }

  replaceAt(height: number, value: Fr): void {
    const number = BlockNumber(height);
    this.chain.set(number, { number, hash: BlockHash.random(), value });
  }

  getBlock(param: 'checkpointed' | BlockNumber): Promise<CheckpointedBlock | undefined> {
    if (param !== 'checkpointed') {
      return Promise.resolve(this.chain.get(param));
    }
    const current = this.chain.get(this.tip)!;
    for (let i = 0; i < this.advancePerPoll; i++) {
      const next = BlockNumber(this.tip + 1);
      const value = this.overrides.get(next) ?? this.chain.get(this.tip)!.value;
      this.chain.set(next, { number: next, hash: BlockHash.random(), value });
      this.tip = next;
    }
    return Promise.resolve({ number: current.number, hash: current.hash });
  }

  getPublicStorageAt(block: 'latest' | BlockHash, contract: AztecAddress, slot: Fr): Promise<Fr> {
    if (!contract.equals(TOKEN) || !slot.equals(SLOT)) {
      return Promise.resolve(Fr.ZERO);
    }
    if (block === 'latest') {
      return Promise.resolve(this.latest);
    }
    const found = [...this.chain.values()].find(b => b.hash.equals(block));
    if (!found) {
      return Promise.reject(new Error(`unknown block ${block.toString()}`));
    }
    return Promise.resolve(found.value);
  }
}

function receipt(success: boolean): ConsumeReceipt {
  return {
    txHash: { toString: () => '0xabc' },
    status: success ? 'checkpointed' : 'dropped',
    error: success ? undefined : 'Tx dropped by P2P node',
    hasExecutionSucceeded: () => success,
  };
}

const OPTS = { timeoutMs: 100, pollMs: 1 };
const ONE = new Fr(1);

describe('ensureSignerApproved', () => {
  it('consumes, then resolves once two consecutive checkpointed blocks read 1', async () => {
    const node = new FakeNode();
    let consumes = 0;
    const consume = () => {
      consumes++;
      node.latest = ONE;
      node.setTipValue(ONE);
      return Promise.resolve({ receipt: receipt(true) });
    };

    await expect(ensureSignerApproved(node, TOKEN, SLOT, consume, OPTS)).resolves.toBeUndefined();
    expect(consumes).toBe(1);
  });

  it('waits for a successor when the approval first appears in the newest checkpointed block', async () => {
    const node = new FakeNode();
    node.overrides.set(101, ONE);
    const consume = () => {
      node.latest = ONE;
      return Promise.resolve({ receipt: receipt(true) });
    };
    const polls: number[] = [];
    const original = node.getBlock.bind(node);
    node.getBlock = async param => {
      const block = await original(param);
      if (param === 'checkpointed' && block) {
        polls.push(block.number);
      }
      return block;
    };

    await expect(ensureSignerApproved(node, TOKEN, SLOT, consume, OPTS)).resolves.toBeUndefined();
    expect(polls).toEqual([100, 101, 102]);
  });

  it('fails closed on a consume receipt that did not succeed and never polls the chain', async () => {
    const node = new FakeNode();
    const consume = () => Promise.resolve({ receipt: receipt(false) });
    let polls = 0;
    node.getBlock = () => {
      polls++;
      return Promise.resolve(undefined);
    };

    await expect(ensureSignerApproved(node, TOKEN, SLOT, consume, OPTS)).rejects.toThrow(/dropped/);
    expect(polls).toBe(0);
  });

  it('fails closed when latest reads 1 but no checkpointed block reads 1 at the deadline', async () => {
    const node = new FakeNode();
    const consume = () => {
      node.latest = ONE;
      return Promise.resolve({ receipt: receipt(true) });
    };

    await expect(ensureSignerApproved(node, TOKEN, SLOT, consume, OPTS)).rejects.toThrow(/refusing to admit/);
  });

  it('fails closed when the checkpointed tip never advances', async () => {
    const node = new FakeNode(ONE);
    node.advancePerPoll = 0;
    node.latest = ONE;
    const consume = () => Promise.reject(new Error('must not consume'));

    await expect(ensureSignerApproved(node, TOKEN, SLOT, consume, OPTS)).rejects.toThrow(/refusing to admit/);
  });

  it('restarts when the approval block is replaced at its height', async () => {
    const node = new FakeNode();
    node.advancePerPoll = 0;
    node.latest = ONE;
    node.setTipValue(ONE);
    const consume = () => Promise.reject(new Error('must not consume'));
    let calls = 0;
    const original = node.getBlock.bind(node);
    node.getBlock = param => {
      calls++;
      if (calls === 2) {
        node.replaceAt(100, Fr.ZERO);
        node.advancePerPoll = 1;
      }
      return original(param);
    };

    await expect(ensureSignerApproved(node, TOKEN, SLOT, consume, OPTS)).rejects.toThrow(/refusing to admit/);
  });

  it('treats a value other than 1 as not approved', async () => {
    const node = new FakeNode(new Fr(2));
    node.latest = new Fr(2);
    let consumes = 0;
    const consume = () => {
      consumes++;
      return Promise.resolve({ receipt: receipt(true) });
    };

    await expect(ensureSignerApproved(node, TOKEN, SLOT, consume, OPTS)).rejects.toThrow(/refusing to admit/);
    expect(consumes).toBe(1);
  });

  it('skips the consume when latest already reads 1 but still waits for the checkpointed reads', async () => {
    const node = new FakeNode();
    node.latest = ONE;
    let consumes = 0;
    const consume = () => {
      consumes++;
      return Promise.resolve({ receipt: receipt(true) });
    };

    await expect(ensureSignerApproved(node, TOKEN, SLOT, consume, OPTS)).rejects.toThrow(/refusing to admit/);
    expect(consumes).toBe(0);

    node.setTipValue(ONE);
    await expect(ensureSignerApproved(node, TOKEN, SLOT, consume, OPTS)).resolves.toBeUndefined();
    expect(consumes).toBe(0);
  });
});
