import { EthAddress } from '@aztec/foundation/eth-address';

import { describe, expect, it } from '@jest/globals';

import { resolveSubsidyManager } from './subsidy_managers.js';

const CLI_ADDRESS = EthAddress.fromString('0x1111111111111111111111111111111111111111');
const MANIFEST_ADDRESS = EthAddress.fromString('0x2222222222222222222222222222222222222222');

describe('resolveSubsidyManager', () => {
  it('prefers the CLI/env value over the manifest default', () => {
    const resolved = resolveSubsidyManager({
      cliValue: CLI_ADDRESS,
      manifestValue: MANIFEST_ADDRESS,
      flag: '--deposit-subsidy-manager',
      envVar: 'OXIDE_RELAYER_DEPOSIT_SUBSIDY_MANAGER',
    });
    expect(resolved).toEqual(CLI_ADDRESS);
  });

  it('falls back to the manifest default when the CLI/env value is absent', () => {
    const resolved = resolveSubsidyManager({
      cliValue: undefined,
      manifestValue: MANIFEST_ADDRESS,
      flag: '--deposit-subsidy-manager',
      envVar: 'OXIDE_RELAYER_DEPOSIT_SUBSIDY_MANAGER',
    });
    expect(resolved).toEqual(MANIFEST_ADDRESS);
  });

  it('throws a pointed error when the manifest value is the zero address and no CLI/env value is set', () => {
    expect(() =>
      resolveSubsidyManager({
        cliValue: undefined,
        manifestValue: EthAddress.ZERO,
        flag: '--withdrawal-subsidy-manager',
        envVar: 'OXIDE_RELAYER_WITHDRAWAL_SUBSIDY_MANAGER',
      }),
    ).toThrow(/--withdrawal-subsidy-manager.*OXIDE_RELAYER_WITHDRAWAL_SUBSIDY_MANAGER/);
  });

  it('prefers the CLI/env value even when the manifest has not provisioned a manager', () => {
    const resolved = resolveSubsidyManager({
      cliValue: CLI_ADDRESS,
      manifestValue: EthAddress.ZERO,
      flag: '--deposit-subsidy-manager',
      envVar: 'OXIDE_RELAYER_DEPOSIT_SUBSIDY_MANAGER',
    });
    expect(resolved).toEqual(CLI_ADDRESS);
  });

  it('accepts a zero manifest value when fee-only operation is allowed', () => {
    const resolved = resolveSubsidyManager({
      cliValue: undefined,
      manifestValue: EthAddress.ZERO,
      flag: '--deposit-subsidy-manager',
      envVar: 'OXIDE_RELAYER_DEPOSIT_SUBSIDY_MANAGER',
      allowZero: true,
    });
    expect(resolved).toEqual(EthAddress.ZERO);
  });
});
