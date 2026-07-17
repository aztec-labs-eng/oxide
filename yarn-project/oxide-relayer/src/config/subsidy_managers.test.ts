import { EthAddress } from '@aztec/foundation/eth-address';

import { describe, expect, it } from '@jest/globals';

import { resolveSubsidyManager } from './subsidy_managers.js';

const CLI_ADDRESS = EthAddress.fromString('0x1111111111111111111111111111111111111111');
const REGISTRY_ADDRESS = EthAddress.fromString('0x2222222222222222222222222222222222222222');

describe('resolveSubsidyManager', () => {
  it('prefers the CLI/env value over the registry default', () => {
    const resolved = resolveSubsidyManager({
      cliValue: CLI_ADDRESS,
      registryValue: REGISTRY_ADDRESS,
      flag: '--deposit-subsidy-manager',
      envVar: 'OXIDE_RELAYER_DEPOSIT_SUBSIDY_MANAGER',
    });
    expect(resolved).toEqual(CLI_ADDRESS);
  });

  it('falls back to the registry default when the CLI/env value is absent', () => {
    const resolved = resolveSubsidyManager({
      cliValue: undefined,
      registryValue: REGISTRY_ADDRESS,
      flag: '--deposit-subsidy-manager',
      envVar: 'OXIDE_RELAYER_DEPOSIT_SUBSIDY_MANAGER',
    });
    expect(resolved).toEqual(REGISTRY_ADDRESS);
  });

  it('throws a pointed error when neither source provides a value', () => {
    expect(() =>
      resolveSubsidyManager({
        cliValue: undefined,
        registryValue: undefined,
        flag: '--withdrawal-subsidy-manager',
        envVar: 'OXIDE_RELAYER_WITHDRAWAL_SUBSIDY_MANAGER',
      }),
    ).toThrow(/--withdrawal-subsidy-manager.*OXIDE_RELAYER_WITHDRAWAL_SUBSIDY_MANAGER/);
  });
});
