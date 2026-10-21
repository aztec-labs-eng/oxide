import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import type { Logger } from '@aztec-labs/foundation/log';

import { L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';

import { describe, expect, it } from '@jest/globals';

import { type L1OperationOwnership, L1OperationRouter, type RoutedDeployment } from './l1_operation_router.js';

type Operation = Parameters<L1OperationOwnership['owns']>[0];

/** A logger that records the info messages. */
function recordingLog() {
  const info: string[] = [];
  return { info, log: { info: (m: string) => info.push(m) } as unknown as Logger };
}

describe('L1OperationRouter', () => {
  const shared = AztecAddress.fromBigIntUnsafe(1n);
  const alone = AztecAddress.fromBigIntUnsafe(2n);
  const dai = EthAddress.random();
  const sUsds = EthAddress.random();
  const worker = (label: string, token: EthAddress, broadcaster = shared): RoutedDeployment => ({
    label,
    publicConfig: { portal: EthAddress.random(), token, broadcaster },
  });
  const immediate = (payoutToken: EthAddress): Operation => ({
    target: EthAddress.random(),
    payoutToken,
    condition: L1OperationCondition.immediate(),
  });

  /** The labels of the workers that own `operation` on `broadcaster`. */
  function owners(router: L1OperationRouter, workers: RoutedDeployment[], operation: Operation) {
    return workers.filter(item => router.ownershipFor(item).owns(operation)).map(item => item.label);
  }

  it('gives a withdrawal finalization to the worker of the Portal that it targets, whatever it pays out in', () => {
    const router = new L1OperationRouter(recordingLog().log);
    const workers = [worker('dai', dai), worker('susds', sUsds)];
    workers.forEach(item => router.addWorker(item));
    // An unstake from the sUSDS Portal pays out in DAI but only the sUSDS worker can finalize it.
    const finalization = {
      target: workers[1]!.publicConfig.portal,
      payoutToken: dai,
      condition: L1OperationCondition.messageInOutbox(),
    };
    expect(owners(router, workers, finalization)).toEqual(['susds']);
    const unknown = { ...finalization, target: EthAddress.random() };
    expect(owners(router, workers, unknown)).toEqual([]);
  });

  it('gives another operation to the first worker whose token is the payout token', () => {
    const router = new L1OperationRouter(recordingLog().log);
    const workers = [worker('susds', sUsds), worker('dai-v5', dai), worker('dai-v6', dai)];
    workers.forEach(item => router.addWorker(item));
    expect(owners(router, workers, immediate(dai))).toEqual(['dai-v5']);
    expect(owners(router, workers, immediate(sUsds))).toEqual(['susds']);
    const balance = { ...immediate(dai), condition: L1OperationCondition.balance(dai, EthAddress.random()) };
    expect(owners(router, workers, balance)).toEqual(['dai-v5']);
  });

  it('gives an operation that pays out in no worker token to the first worker on the broadcaster', () => {
    const router = new L1OperationRouter(recordingLog().log);
    const workers = [worker('susds', sUsds), worker('dai', dai)];
    workers.forEach(item => router.addWorker(item));
    expect(owners(router, workers, immediate(EthAddress.random()))).toEqual(['susds']);
  });

  it('keeps each broadcaster apart, so a worker alone on its broadcaster owns all of its operations', () => {
    const router = new L1OperationRouter(recordingLog().log);
    const workers = [worker('dai', dai), worker('other-dai', dai, alone)];
    workers.forEach(item => router.addWorker(item));
    const other = workers[1]!;
    const ownership = router.ownershipFor(other);
    expect(ownership.owns(immediate(dai))).toBe(true);
    expect(ownership.owns(immediate(EthAddress.random()))).toBe(true);
    expect(router.ownershipFor(workers[0]!).owns(immediate(dai))).toBe(true);
  });

  it('never moves an operation to a worker added later, and adds a known worker once', () => {
    const { info, log } = recordingLog();
    const router = new L1OperationRouter(log);
    const first = worker('dai-v5', dai);
    router.addWorker(first);
    const ownership = router.ownershipFor(first);
    expect(ownership.owns(immediate(sUsds))).toBe(true);

    const later = worker('dai-v6', dai);
    router.addWorker(later);
    router.addWorker(later);
    expect(ownership.owns(immediate(dai))).toBe(true);
    expect(router.ownershipFor(later).owns(immediate(dai))).toBe(false);
    expect(info).toEqual([
      `deployments dai-v5, dai-v6 share broadcaster ${shared.toString()}; each of their L1 operations goes to one worker`,
    ]);

    // A later worker becomes the handler of its own token when no earlier worker had it.
    const susds = worker('susds', sUsds);
    router.addWorker(susds);
    expect(ownership.owns(immediate(sUsds))).toBe(false);
    expect(router.ownershipFor(susds).owns(immediate(sUsds))).toBe(true);
  });
});
