import { address, bytes32, hex96, record, stringField } from './lib/commands.js';

export type Measurements = { PCR0: string; PCR1: string; PCR2: string };
export type BridgeContext = {
  PORTAL_ADDRESS: string;
  L1_CHAIN_ID: string;
  L2_TOKEN_ADDRESS: string;
  ROLLUP_VERSION: string;
};

export const bucketPattern = /^[a-z0-9][a-z0-9.-]+$/;

export function parseMeasurements(value: unknown): Measurements {
  const m = record(value, 'measurements');
  return {
    PCR0: stringField(m.PCR0, 'PCR0', hex96),
    PCR1: stringField(m.PCR1, 'PCR1', hex96),
    PCR2: stringField(m.PCR2, 'PCR2', hex96),
  };
}

export function parseBridgeContext(value: unknown): BridgeContext {
  const c = record(value, 'bridgeContext');
  return {
    PORTAL_ADDRESS: stringField(c.PORTAL_ADDRESS, 'PORTAL_ADDRESS', address),
    L1_CHAIN_ID: stringField(c.L1_CHAIN_ID, 'L1_CHAIN_ID', /^[1-9][0-9]*$/),
    L2_TOKEN_ADDRESS: stringField(c.L2_TOKEN_ADDRESS, 'L2_TOKEN_ADDRESS', bytes32),
    ROLLUP_VERSION: stringField(c.ROLLUP_VERSION, 'ROLLUP_VERSION', /^(0|[1-9][0-9]*)$/),
  };
}
