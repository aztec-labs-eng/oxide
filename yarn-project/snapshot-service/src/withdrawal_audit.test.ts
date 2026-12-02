import { BlockNumber, CheckpointNumber } from '@aztec/foundation/branded-types';
import type { Buffer32 } from '@aztec/foundation/buffer';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { createLogger } from '@aztec/foundation/log';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import type { BlockData } from '@aztec/stdlib/block';
import { type LogResult, type PrivateLogsQuery, randomLogResult } from '@aztec/stdlib/logs';
import { TxHash } from '@aztec/stdlib/tx';

import {
  computeSiloedWithdrawalTag,
  computeWithdrawalId,
  computeWithdrawalMessageHash,
  decodePublishedWithdrawal,
} from '@oxide/oxide-lib/published_withdrawal.js';

import { describe, expect, it } from '@jest/globals';

import { type AuditNode, type AuditedPortal, auditWithdrawals } from './withdrawal_audit.js';

const CHAIN_ID = 1n;
const ROLLUP_VERSION = 7n;
const FREEZE_CHECKPOINT = 4;
const FREEZE_BLOCK = 10;
const logger = createLogger('snapshot-service:test');

interface Chain {
  node: AuditNode;
  portal: AuditedPortal;
  /** Publishes a withdrawal in `blockNumber`, paid on L1 when `paid`. */
  publish(blockNumber: number, paid: boolean): Promise<LogResult>;
}

async function makeChain(options: { frozen?: boolean; freezeArchive?: Fr } = {}): Promise<Chain> {
  const l2Token = await AztecAddress.random();
  const portalAddress = EthAddress.random();
  const archive = Fr.random();
  const tag = await computeSiloedWithdrawalTag(l2Token);
  const logs: LogResult[] = [];
  const spent = new Set<string>();

  const node: AuditNode = {
    getBlockData: param => {
      const matches = typeof param === 'object' && 'archive' in param && param.archive.equals(archive);
      return Promise.resolve(
        matches
          ? ({
              archive: { root: archive },
              checkpointNumber: CheckpointNumber(FREEZE_CHECKPOINT),
              header: { globalVariables: { blockNumber: BlockNumber(FREEZE_BLOCK) } },
            } as unknown as BlockData)
          : undefined,
      );
    },
    getPrivateLogsByTags: (query: PrivateLogsQuery) =>
      Promise.resolve(
        query.tags.map(() =>
          logs.filter(log => log.blockNumber >= (query.fromBlock ?? 0) && log.logData[0].equals(tag)),
        ),
      ),
  };

  const portal: AuditedPortal = {
    address: portalAddress,
    isFrozen: () => Promise.resolve(options.frozen ?? true),
    getFreezeCheckpointNumber: () => Promise.resolve(CheckpointNumber(FREEZE_CHECKPOINT)),
    getFreezeArchive: () => Promise.resolve(options.freezeArchive ?? archive),
    getL2Portal: () => Promise.resolve(l2Token),
    getRollupVersion: () => Promise.resolve(ROLLUP_VERSION),
    isWithdrawalSpent: (id: Buffer32) => Promise.resolve(spent.has(id.toString())),
  };

  const publish = (blockNumber: number, paid: boolean): Promise<LogResult> => {
    const fields = [
      tag,
      EthAddress.random().toField(),
      Fr.random(),
      new Fr(BigInt(blockNumber) * 1000n),
      new Fr(1n),
      Fr.random(),
      EthAddress.random().toField(),
      new Fr(2n),
      Fr.random(),
      Fr.random(),
      Fr.random(),
      Fr.random(),
    ];
    const log: LogResult = {
      ...randomLogResult(),
      logData: fields,
      blockNumber: BlockNumber(blockNumber),
      txHash: TxHash.random(),
    };
    logs.push(log);
    if (paid) {
      const messageHash = computeWithdrawalMessageHash({
        withdrawal: decodePublishedWithdrawal(fields),
        l2Token,
        portal: portalAddress,
        rollupVersion: ROLLUP_VERSION,
        chainId: CHAIN_ID,
      });
      spent.add(computeWithdrawalId(log.txHash, messageHash).toString());
    }
    return Promise.resolve(log);
  };

  return { node, portal, publish };
}

describe('auditWithdrawals', () => {
  it('finds nothing when the portal paid every withdrawal at or before the freeze', async () => {
    const chain = await makeChain();
    await chain.publish(1, true);
    await chain.publish(FREEZE_BLOCK, true);

    const [audit] = await auditWithdrawals(chain.node, [chain.portal], CHAIN_ID, logger);

    expect(audit).toEqual({
      portal: chain.portal.address,
      freezeBlock: FREEZE_BLOCK,
      payable: 2,
      unclaimed: [],
      afterFreeze: [],
    });
  });

  it('lists a payable withdrawal the portal has not paid, from any block before the freeze', async () => {
    const chain = await makeChain();
    await chain.publish(2, true);
    const unpaid = await chain.publish(1, false);

    const [audit] = await auditWithdrawals(chain.node, [chain.portal], CHAIN_ID, logger);

    expect(audit.payable).toBe(2);
    expect(audit.unclaimed).toEqual([
      expect.objectContaining({ txHash: unpaid.txHash.toString(), blockNumber: 1, amount: 1000n }),
    ]);
    expect(audit.afterFreeze).toEqual([]);
  });

  it('lists a withdrawal published after the freeze apart from the payable ones', async () => {
    const chain = await makeChain();
    await chain.publish(FREEZE_BLOCK, true);
    const late = await chain.publish(FREEZE_BLOCK + 1, false);

    const [audit] = await auditWithdrawals(chain.node, [chain.portal], CHAIN_ID, logger);

    expect(audit.payable).toBe(1);
    expect(audit.unclaimed).toEqual([]);
    expect(audit.afterFreeze).toEqual([
      expect.objectContaining({ txHash: late.txHash.toString(), blockNumber: FREEZE_BLOCK + 1 }),
    ]);
  });

  it('refuses a portal that is not frozen', async () => {
    const chain = await makeChain({ frozen: false });
    await expect(auditWithdrawals(chain.node, [chain.portal], CHAIN_ID, logger)).rejects.toThrow('is not frozen');
  });

  it('refuses a node that does not hold the freeze block', async () => {
    const chain = await makeChain({ freezeArchive: Fr.random() });
    await expect(auditWithdrawals(chain.node, [chain.portal], CHAIN_ID, logger)).rejects.toThrow(
      'holds no block of that checkpoint',
    );
  });
});
