import { BlockNumber } from '@aztec/foundation/branded-types';
import type { Buffer32 } from '@aztec/foundation/buffer';
import type { EthAddress } from '@aztec/foundation/eth-address';
import type { Logger } from '@aztec/foundation/log';
import type { AztecAddress } from '@aztec/stdlib/aztec-address';
import type { AztecNode } from '@aztec/stdlib/interfaces/client';
import { SiloedTag, queryAllPrivateLogsByTags } from '@aztec/stdlib/logs';

import {
  computeSiloedWithdrawalTag,
  computeWithdrawalId,
  computeWithdrawalMessageHash,
  decodePublishedWithdrawal,
} from '@oxide/oxide-lib/published_withdrawal.js';

import type { PortalFreezeReader } from './portal_freeze.js';

/** Portal reads `OxidePortalContract` satisfies, beyond its freeze. */
export interface AuditedPortal extends PortalFreezeReader {
  getL2Portal(): Promise<AztecAddress>;
  getRollupVersion(): Promise<bigint>;
  isWithdrawalSpent(withdrawalId: Buffer32): Promise<boolean>;
}

/** The node reads the audit needs. A snapshot service serves both. */
export type AuditNode = Pick<AztecNode, 'getBlockData' | 'getPrivateLogsByTags'>;

/** A withdrawal that the L2 token published and the portal has not paid. */
export interface UnpaidWithdrawal {
  txHash: string;
  blockNumber: number;
  withdrawalId: string;
  amount: bigint;
  recipient: string;
}

export interface PortalWithdrawalAudit {
  portal: EthAddress;
  /** The last block of the freeze checkpoint. The portal pays only the withdrawals at or before it. */
  freezeBlock: number;
  /** Withdrawals published at or before `freezeBlock`. */
  payable: number;
  /** Payable withdrawals the portal has not paid. */
  unclaimed: UnpaidWithdrawal[];
  /** Withdrawals published after `freezeBlock`. The portal can never pay them. */
  afterFreeze: UnpaidWithdrawal[];
}

/** Concurrent `$isWithdrawalSpent` reads per round. */
const SPENT_READS = 50;

/**
 * Reads every withdrawal that each frozen portal's L2 token published, from block 1 to the node's tip, and checks
 * each one at or before the freeze on L1. On a frozen portal the set of withdrawals is fixed and a paid withdrawal
 * stays paid, so an audit with no unclaimed withdrawal stays true.
 */
export async function auditWithdrawals(
  node: AuditNode,
  portals: AuditedPortal[],
  chainId: bigint,
  logger: Logger,
): Promise<PortalWithdrawalAudit[]> {
  const audits: PortalWithdrawalAudit[] = [];
  for (const portal of portals) {
    audits.push(await auditPortal(node, portal, chainId, logger));
  }
  return audits;
}

async function auditPortal(
  node: AuditNode,
  portal: AuditedPortal,
  chainId: bigint,
  logger: Logger,
): Promise<PortalWithdrawalAudit> {
  if (!(await portal.isFrozen())) {
    throw new Error(`Portal ${portal.address} is not frozen, so its withdrawals can still change.`);
  }
  const [checkpointNumber, archive, l2Token, rollupVersion] = await Promise.all([
    portal.getFreezeCheckpointNumber(),
    portal.getFreezeArchive(),
    portal.getL2Portal(),
    portal.getRollupVersion(),
  ]);
  // The freeze archive is the archive root after the last block of the freeze checkpoint.
  const block = await node.getBlockData({ archive });
  if (!block?.archive.root.equals(archive) || block.checkpointNumber !== checkpointNumber) {
    throw new Error(
      `Portal ${portal.address} froze at checkpoint ${checkpointNumber} with archive ${archive}, but the node ` +
        `holds no block of that checkpoint with that archive.`,
    );
  }
  const freezeBlock = Number(block.header.globalVariables.blockNumber);

  const tag = new SiloedTag(await computeSiloedWithdrawalTag(l2Token));
  const [logs] = await queryAllPrivateLogsByTags(node, { tags: [tag], fromBlock: BlockNumber(1) });
  const withdrawals = logs.map(log => {
    const withdrawal = decodePublishedWithdrawal(log.logData);
    const messageHash = computeWithdrawalMessageHash({
      withdrawal,
      l2Token,
      portal: portal.address,
      rollupVersion,
      chainId,
    });
    const withdrawalId = computeWithdrawalId(log.txHash, messageHash);
    return {
      id: withdrawalId,
      unpaid: {
        txHash: log.txHash.toString(),
        blockNumber: Number(log.blockNumber),
        withdrawalId: withdrawalId.toString(),
        amount: withdrawal.amount,
        recipient: withdrawal.recipient.toString(),
      },
    };
  });
  const payable = withdrawals.filter(withdrawal => withdrawal.unpaid.blockNumber <= freezeBlock);
  const afterFreeze = withdrawals.filter(withdrawal => withdrawal.unpaid.blockNumber > freezeBlock);

  const spent = await readSpent(
    portal,
    payable.map(withdrawal => withdrawal.id),
  );
  const unclaimed = payable.filter((_, index) => !spent[index]).map(withdrawal => withdrawal.unpaid);
  logger.info(
    `Portal ${portal.address} froze at block ${freezeBlock}: ${payable.length} payable withdrawals, ` +
      `${unclaimed.length} unclaimed, ${afterFreeze.length} published after the freeze`,
  );
  return {
    portal: portal.address,
    freezeBlock,
    payable: payable.length,
    unclaimed,
    afterFreeze: afterFreeze.map(withdrawal => withdrawal.unpaid),
  };
}

async function readSpent(portal: AuditedPortal, ids: Buffer32[]): Promise<boolean[]> {
  const spent: boolean[] = [];
  for (let start = 0; start < ids.length; start += SPENT_READS) {
    const page = ids.slice(start, start + SPENT_READS);
    spent.push(...(await Promise.all(page.map(id => portal.isWithdrawalSpent(id)))));
  }
  return spent;
}
