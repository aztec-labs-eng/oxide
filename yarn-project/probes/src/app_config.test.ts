import { describe, expect, it } from '@jest/globals';

import { appDeployment, readAppConfig, readSelfSipaConfig } from './app_config.js';

const FEE_TOKEN = '0x1111111111111111111111111111111111111111';
const ENTRY = {
  label: 'v5',
  deploymentType: 'oxide-app',
  chainId: '1',
  rollupVersion: '2',
  teeRegistry: '0xaa',
  l2Broadcaster: '0xbb',
  operationExecutor: '0xcc',
  sipaFactory: '0xdd',
  forwardingTable: '0xee',
  feeToken: FEE_TOKEN,
  bridges: [
    { token: '0x2222222222222222222222222222222222222222', portal: '0x02', l2Token: '0x03', fpcBeneficiary: '0x04' },
    { token: FEE_TOKEN.toUpperCase().replace('0X', '0x'), portal: '0x12', l2Token: '0x13', fpcBeneficiary: '0x14' },
  ],
};

describe('appDeployment', () => {
  it('returns the label with the bridge of its fee token', () => {
    expect(appDeployment({ deployments: [ENTRY] }, 'v5')).toMatchObject({
      sipaFactory: '0xdd',
      portal: '0x12',
      l2Token: '0x13',
      claimFpc: '0x14',
      depositSubsidy: undefined,
    });
  });

  it('rejects a bridge deployment', () => {
    const bridge = { ...ENTRY, deploymentType: 'oxide-bridge' };
    expect(() => appDeployment({ deployments: [bridge] }, 'v5')).toThrow('no app deployment for label v5');
  });

  it('rejects a label without a fee-token bridge', () => {
    const entry = { ...ENTRY, bridges: [ENTRY.bridges[0]] };
    expect(() => appDeployment({ deployments: [entry] }, 'v5')).toThrow('no bridge for its fee token');
  });
});

describe('readAppConfig', () => {
  const ENV = {
    OXIDE_DEPLOYMENT_ENV_MANIFEST_URL: 'https://example/releases.json',
    OXIDE_PROBE_LABEL: 'v6',
    OXIDE_PROBE_DEPLOY_PARAMETER_PREFIX: '/oxide/prod/deploy',
    L1_RPC_URL: 'https://l1',
    OXIDE_PROBE_ACCOUNT: JSON.stringify({ secret: '0x01', salt: '0x02' }),
  };

  it('reads the label and the account', () => {
    const config = readAppConfig(ENV);
    expect(config.label).toBe('v6');
    expect(config.account.salt.toBigInt()).toBe(2n);
  });

  it('requires the label', () => {
    expect(() => readAppConfig({ ...ENV, OXIDE_PROBE_LABEL: '' })).toThrow('OXIDE_PROBE_LABEL is required');
  });

  it.each([JSON.stringify({ secret: '0x01' }), JSON.stringify({ secret: '0x01', salt: 'zz' })])(
    'rejects the account %s',
    account => {
      expect(() => readAppConfig({ ...ENV, OXIDE_PROBE_ACCOUNT: account })).toThrow();
    },
  );
});

describe('readSelfSipaConfig', () => {
  const ENV = {
    OXIDE_DEPLOYMENT_ENV_MANIFEST_URL: 'https://example/releases.json',
    OXIDE_PROBE_LABEL: 'v6',
    OXIDE_PROBE_DEPLOY_PARAMETER_PREFIX: '/oxide/prod/deploy',
    L1_RPC_URL: 'https://l1',
    OXIDE_PROBE_ACCOUNT: JSON.stringify({ secret: '0x01', salt: '0x02' }),
    OXIDE_PROBE_L1_FUNDER_KEY: '0xabc',
  };

  it('uses the default amount and timeout', () => {
    expect(readSelfSipaConfig(ENV)).toMatchObject({ bridgedAmount: 1n, sweepTimeoutMs: 1_200_000 });
  });

  it('requires the funder key', () => {
    expect(() => readSelfSipaConfig({ ...ENV, OXIDE_PROBE_L1_FUNDER_KEY: '' })).toThrow(
      'OXIDE_PROBE_L1_FUNDER_KEY is required',
    );
  });
});
