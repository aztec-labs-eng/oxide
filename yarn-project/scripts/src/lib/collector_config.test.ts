import { Metrics } from '@oxide/telemetry';

import { describe, expect, test } from '@jest/globals';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const CONFIG = readFileSync(path.join(REPO_ROOT, 'infra/modules/otel-collector/config.yaml.tftpl'), 'utf8');

/** The resource attributes every declaration carries; the collector stamps them on every datapoint. */
const BASE_DIMENSIONS = new Set(['service.name', 'deployment.environment.name', 'service.version']);

interface Declaration {
  dimensionSets: string[][];
  selector: string;
}

/** The `metric_declarations` of the application exporter, read from the template text. */
function declarations(): Declaration[] {
  const start = CONFIG.indexOf('metric_declarations:');
  const section = CONFIG.slice(start, CONFIG.indexOf('awsemf/internal:', start));
  return section
    .split(/\n\s*- dimensions:/)
    .slice(1)
    .map(chunk => {
      const [dimensionText, selectorText] = chunk.split('metric_name_selectors:');
      const dimensionSets = [...dimensionText.replace(/#.*$/gm, '').matchAll(/\[([^[\]]+)\]/g)].map(match =>
        match[1].split(',').map(name => name.trim()),
      );
      const selectors = JSON.parse(selectorText.trim().split('\n')[0]) as string[];
      expect(selectors).toHaveLength(1);
      return { dimensionSets, selector: selectors[0] };
    });
}

/**
 * Every metric name an anchored selector can match. Selectors use only literal characters, escaped dots and
 * nested `(a|b)` groups, so the set is finite; any other regex syntax fails the test instead of passing silently.
 */
function expandSelector(selector: string): string[] {
  expect(selector.startsWith('^') && selector.endsWith('$')).toBe(true);
  const body = selector.slice(1, -1);
  let position = 0;
  function sequence(): string[] {
    let results = [''];
    while (position < body.length && body[position] !== '|' && body[position] !== ')') {
      let options: string[];
      const char = body[position];
      if (char === '\\') {
        options = [body[position + 1]];
        position += 2;
      } else if (char === '(') {
        position++;
        options = alternation();
        expect(body[position]).toBe(')');
        position++;
      } else if (/[a-z0-9_]/.test(char)) {
        options = [char];
        position++;
      } else {
        throw new Error(`unsupported selector syntax ${JSON.stringify(char)} in ${selector}`);
      }
      results = results.flatMap(prefix => options.map(option => prefix + option));
    }
    return results;
  }
  function alternation(): string[] {
    const results = sequence();
    while (body[position] === '|') {
      position++;
      results.push(...sequence());
    }
    return results;
  }
  const names = alternation();
  expect(position).toBe(body.length);
  return names;
}

const REGISTRY = new Map(
  Metrics.METRIC_DEFINITIONS.map(definition => [
    definition.name as string,
    {
      required: definition.requiredAttributes.map(attribute => attribute.name as string),
      allowed: new Set(
        [...definition.requiredAttributes, ...definition.optionalAttributes].map(attribute => attribute.name as string),
      ),
    },
  ]),
);

const NAMED = declarations().filter(declaration => declaration.selector !== '.*');

describe('collector metric declarations', () => {
  test('keeps the catch-all declaration for the base dimension set', () => {
    const catchAll = declarations().filter(declaration => declaration.selector === '.*');
    expect(catchAll).toHaveLength(1);
    expect(catchAll[0].dimensionSets).toEqual([[...BASE_DIMENSIONS]]);
  });

  test.each(NAMED.map(declaration => [declaration.selector, declaration] as const))(
    'selector %s names only registered metrics and their attributes',
    (_selector, declaration) => {
      for (const name of expandSelector(declaration.selector)) {
        const metric = REGISTRY.get(name);
        expect({ name, registered: metric !== undefined }).toEqual({ name, registered: true });
        for (const set of declaration.dimensionSets) {
          const extra = set.filter(dimension => !BASE_DIMENSIONS.has(dimension) && !metric!.allowed.has(dimension));
          expect({ name, extra }).toEqual({ name, extra: [] });
        }
      }
    },
  );

  const attributed = [...REGISTRY]
    .filter(([, metric]) => metric.required.length > 0)
    .map(([name, metric]) => ({ name, required: metric.required }));

  test.each(attributed)('metric $name has a dimension set with its required attributes', ({ name, required }) => {
    const sets = NAMED.filter(declaration => expandSelector(declaration.selector).includes(name)).flatMap(
      declaration => declaration.dimensionSets,
    );
    const covered = sets.some(set => required.every(attribute => set.includes(attribute)));
    expect({ name, covered }).toEqual({ name, covered: true });
  });
});
