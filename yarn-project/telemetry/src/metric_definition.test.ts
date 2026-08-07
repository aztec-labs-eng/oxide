import { describe, expect, it } from '@jest/globals';

import { defineAttribute, defineMetric, validateRegistry } from './metric_definition.js';

const KIND = defineAttribute({
  name: 'oxide.test.kind',
  description: 'Test kind.',
  valueType: 'string',
  allowedValues: ['one', 'two'] as const,
  privacy: 'Finite test value.',
});

const COUNT = defineMetric({
  kind: 'counter',
  name: 'oxide.test.count',
  description: 'Test count.',
  unit: '{item}',
  valueType: 'int',
  requiredAttributes: [KIND] as const,
  optionalAttributes: [],
});

describe('validateRegistry', () => {
  it('accepts a bounded registry', () => {
    expect(() => validateRegistry([KIND], [COUNT])).not.toThrow();
  });

  it('rejects duplicate names and unrestricted attributes', () => {
    expect(() => validateRegistry([KIND, KIND], [COUNT])).toThrow(/Duplicate telemetry attribute/);
    const unrestricted = defineAttribute({
      name: 'oxide.test.freeform',
      description: 'Unsafe free-form value.',
      valueType: 'string',
      privacy: 'Test.',
    });
    expect(() => validateRegistry([unrestricted], [])).toThrow(/finite domain or bounded validator/);
  });

  it('rejects namespace collisions and invalid histogram boundaries', () => {
    const child = defineAttribute({
      name: 'oxide.test.count.detail',
      description: 'Colliding child.',
      valueType: 'string',
      allowedValues: ['one'] as const,
      privacy: 'Finite test value.',
    });
    expect(() => validateRegistry([child], [COUNT])).toThrow(/namespace collision/);

    const histogram = defineMetric({
      kind: 'histogram',
      name: 'oxide.test.duration',
      description: 'Test duration.',
      unit: 's',
      valueType: 'double',
      requiredAttributes: [],
      optionalAttributes: [],
      histogramBoundaries: [1, 0.5],
    });
    expect(() => validateRegistry([], [histogram])).toThrow(/positive, ascending/);
  });
});
