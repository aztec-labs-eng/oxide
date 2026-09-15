import { loadConfig } from './config.js';

const GATEWAY_ENV: Record<string, string> = {
  OXIDE_RESOLVER_MODE: 'gateway',
  OXIDE_RESOLVER_PRIVATE_KEY: '0x0000000000000000000000000000000000000000000000000000000000000001',
  OXIDE_RESOLVER_NAME_REGISTRY_ADDRESS: '0x0000000000000000000000000000000000000001',
  OXIDE_RESOLVER_ADDRESS: '0x0000000000000000000000000000000000000002',
  OXIDE_RESOLVER_SIPA_FACTORY_ADDRESS: '0x0000000000000000000000000000000000000003',
  OXIDE_RESOLVER_L1_RPC_URL: 'http://127.0.0.1:8545',
  OXIDE_RESOLVER_DEPOSIT_TOKENS: '0x0000000000000000000000000000000000000004',
  OXIDE_RESOLVER_DB_URL: 'postgres://127.0.0.1/resolver',
  OXIDE_RESOLVER_REDIS_URL: 'redis://127.0.0.1:6379',
};

describe('loadConfig logScanWindow', () => {
  const savedEnv = process.env;

  beforeEach(() => {
    process.env = { ...GATEWAY_ENV };
  });

  afterEach(() => {
    process.env = savedEnv;
  });

  it('defaults to 20 blocks when unset or empty', () => {
    expect(loadConfig().logScanWindow).toBe(20n);
    process.env.OXIDE_RESOLVER_LOG_SCAN_WINDOW = '';
    expect(loadConfig().logScanWindow).toBe(20n);
  });

  it('honours OXIDE_RESOLVER_LOG_SCAN_WINDOW when set', () => {
    process.env.OXIDE_RESOLVER_LOG_SCAN_WINDOW = '500';
    expect(loadConfig().logScanWindow).toBe(500n);
  });
});
