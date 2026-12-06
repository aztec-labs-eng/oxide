import { Linter } from 'eslint';
import assert from 'node:assert/strict';
import test from 'node:test';
import tseslint from 'typescript-eslint';

import fileNameMatchesPrimaryExport from './file-name-matches-primary-export.js';

function lint(code, filename) {
  const linter = new Linter();
  return linter.verify(
    code,
    [
      {
        files: ['**/*.ts'],
        languageOptions: { parser: tseslint.parser },
        plugins: {
          oxide: {
            rules: {
              'file-name-matches-primary-export': fileNameMatchesPrimaryExport,
            },
          },
        },
        rules: {
          'oxide/file-name-matches-primary-export': 'error',
        },
      },
    ],
    { filename },
  );
}

test('requires a class export to match the file name', () => {
  const messages = lint('export class RateLimiter {}', 'src/limiter.ts');

  assert.deepEqual(
    messages.map(message => message.message),
    ['Rename this file to "rate_limiter.ts" to match RateLimiter.'],
  );
});

test('accepts a matching class export', () => {
  assert.deepEqual(lint('export class RateLimiter {}', 'src/rate_limiter.ts'), []);
});

test('allows an entry-point or shared-type file name', () => {
  for (const filename of ['src/index.ts', 'src/main.ts', 'src/types.ts']) {
    assert.deepEqual(lint('export interface RateLimiter {}', filename), []);
  }
});

test('allows a role-named file with a type and exported function', () => {
  assert.deepEqual(
    lint(
      'export type RateLimiterConfig = {}; export function createRateLimiter(): RateLimiterConfig { return {}; }',
      'src/rate_limiting.ts',
    ),
    [],
  );
});

test('uses one exported type when the file has no exported class', () => {
  assert.deepEqual(lint('export interface RateLimiter {}', 'src/rate_limiter.ts'), []);
});

test('allows a role-named file with multiple exported classes', () => {
  assert.deepEqual(lint('export class RateLimiter {} export class RateLimitStore {}', 'src/rate_limiting.ts'), []);
});

test('allows dropping a Contract suffix from the file name', () => {
  assert.deepEqual(lint('export class PoolContract {}', 'src/pool.ts'), []);
});

test('still accepts a file name that keeps the Contract suffix', () => {
  assert.deepEqual(lint('export class PoolContract {}', 'src/pool_contract.ts'), []);
});
