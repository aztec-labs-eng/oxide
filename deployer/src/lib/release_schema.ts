import { hex96, record, stringField } from './commands.js';

export type Measurements = { PCR0: string; PCR1: string; PCR2: string };

export const bucketPattern = /^[a-z0-9][a-z0-9.-]+$/;

export function parseMeasurements(value: unknown): Measurements {
  const m = record(value, 'measurements');
  return {
    PCR0: stringField(m.PCR0, 'PCR0', hex96),
    PCR1: stringField(m.PCR1, 'PCR1', hex96),
    PCR2: stringField(m.PCR2, 'PCR2', hex96),
  };
}
