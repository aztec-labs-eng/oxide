import { EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';

import { describe, expect, it } from '@jest/globals';

import { DEPOSIT_CREATION_ARGS_TAG, decodeDepositCreationLog, isDepositCreationLog } from './publisher_log.js';

interface Args {
  recipientHash: Fr;
  recoveryAddress: EthAddress;
  depositPool: EthAddress;
  subsidyManager: EthAddress;
}

function buildLog(args: Args): Fr[] {
  // field 0 is the siloed note tag the kernel prepends; the decoder reads from field 1.
  return [
    Fr.random(),
    DEPOSIT_CREATION_ARGS_TAG,
    args.recipientHash,
    args.recoveryAddress.toField(),
    args.depositPool.toField(),
    args.subsidyManager.toField(),
  ];
}

describe('publisher deposit log', () => {
  it('decodes a creation-args log', () => {
    const args: Args = {
      recipientHash: Fr.random(),
      recoveryAddress: EthAddress.random(),
      depositPool: EthAddress.random(),
      subsidyManager: EthAddress.random(),
    };
    const fields = buildLog(args);

    expect(isDepositCreationLog(fields)).toBe(true);
    const decoded = decodeDepositCreationLog(fields);
    expect(decoded.recipientHash.equals(args.recipientHash)).toBe(true);
    expect(decoded.recoveryAddress.equals(args.recoveryAddress)).toBe(true);
    expect(decoded.depositPool.equals(args.depositPool)).toBe(true);
    expect(decoded.subsidyManager.equals(args.subsidyManager)).toBe(true);
  });

  it('rejects a log whose payload tag does not match', () => {
    const fields = [Fr.random(), Fr.random(), Fr.random()];
    expect(isDepositCreationLog(fields)).toBe(false);
    expect(() => decodeDepositCreationLog(fields)).toThrow();
  });
});
