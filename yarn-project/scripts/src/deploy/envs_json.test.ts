import { describe, expect, it } from '@jest/globals';

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The three trees each keep their own `envs.json` so moving a layer to its own account is a data edit
 * rather than a rewrite. Today they are replicas, and three copies of the same data drift with nothing
 * to notice — so this asserts they agree until the day they are meant to differ, at which point delete
 * it rather than working around it.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const TREES = ['oxide', 'resolver', 'relayer'] as const;

type EnvEntry = { account_id: string; region: string };

function envsFor(tree: string): Record<string, EnvEntry> {
  const raw = JSON.parse(readFileSync(path.join(REPO_ROOT, 'infra', tree, 'envs.json'), 'utf8')) as Record<
    string,
    EnvEntry
  >;
  // `_comment` is the file's own prose; every other key is an env.
  return Object.fromEntries(Object.entries(raw).filter(([k]) => !k.startsWith('_')));
}

describe('infra/<tree>/envs.json', () => {
  const [protocol, ...rest] = TREES.map(envsFor);

  it('declares the same envs in every tree', () => {
    for (const envs of rest) {
      expect(Object.keys(envs).sort()).toEqual(Object.keys(protocol!).sort());
    }
  });

  it('puts each env in the same account and region in every tree', () => {
    for (const envs of rest) {
      expect(envs).toEqual(protocol);
    }
  });

  it('gives every env a numeric account id and a region', () => {
    for (const [name, entry] of Object.entries(protocol!)) {
      expect(entry.account_id).toMatch(/^\d{12}$/);
      expect(entry.region).toMatch(/^[a-z]{2}-[a-z]+-\d$/);
      expect(name).toMatch(/^[a-z][a-z0-9-]*$/);
    }
  });
});
