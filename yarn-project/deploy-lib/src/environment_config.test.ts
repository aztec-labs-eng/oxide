/* eslint-disable camelcase -- tests deliberately mutate external contract keys */
import { describe, expect, it } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';

import {
  ENVIRONMENTS_PATH,
  environmentContract,
  environmentFor,
  parseEnvironmentContract,
  supportedEnvironments,
} from './environment_config.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

describe('canonical environment contract', () => {
  it('parses the checked-in contract and exposes its data-defined allow-list', () => {
    expect(supportedEnvironments()).toEqual(['dev', 'prod', 'staging']);
    expect(environmentFor('staging').tier).toBe('testnet');
    expect(environmentFor('staging').aws.account_id).toBe('936303389581');
    expect(() => environmentFor('preview')).toThrow(/not supported/);
  });

  it('has byte-for-data parity with the cold shell resolver', () => {
    const shell = JSON.parse(
      execFileSync(path.join(REPO_ROOT, 'deploy', 'config.sh'), ['environment', '--env', 'staging', '--json'], {
        encoding: 'utf8',
      }),
    ) as unknown;
    expect(shell).toEqual(environmentFor('staging'));
  });

  it('accepts a new staging-like name without a code allow-list change', () => {
    const source = readFileSync(ENVIRONMENTS_PATH, 'utf8');
    const document = environmentContract();
    const fixture = {
      ...document,
      environments: { ...document.environments, 'staging-eu': document.environments.staging! },
    };
    expect(parseEnvironmentContract(stringify(fixture)).environments['staging-eu']?.tier).toBe('testnet');
    expect(source).not.toContain('staging-eu:');

    const directory = mkdtempSync(path.join(tmpdir(), 'oxide-environments-'));
    const contractPath = path.join(directory, 'environments.yaml');
    try {
      writeFileSync(contractPath, stringify(fixture));
      const shell = JSON.parse(
        execFileSync(path.join(REPO_ROOT, 'deploy', 'config.sh'), ['environment', '--env', 'staging-eu', '--json'], {
          encoding: 'utf8',
          env: { ...process.env, OXIDE_ENVIRONMENTS_FILE: contractPath },
        }),
      ) as { name: string; tier: string };
      expect(shell).toMatchObject({ name: 'staging-eu', tier: 'testnet' });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rejects duplicate and cross-account operator roles', () => {
    const document = environmentContract();
    const operator = document.environments.staging!.aws.operator_principal_arns[0]!;
    const duplicate = structuredClone(document);
    duplicate.environments.staging!.aws.operator_principal_arns = [operator, operator];
    expect(() => parseEnvironmentContract(stringify(duplicate))).toThrow(/operators must be unique/);

    const crossAccount = structuredClone(document);
    crossAccount.environments.staging!.aws.operator_principal_arns = [operator.replace('936303389581', '000000000000')];
    expect(() => parseEnvironmentContract(stringify(crossAccount))).toThrow(/operator account mismatch/);
  });

  it('keeps only the two declared production bootstrap policies tier-derived', () => {
    expect(environmentFor('prod').tier).toBe('production');
    expect(environmentFor('prod').chain.l1_chain_id).toBe('1');
    expect(environmentFor('prod').lifecycle.ephemeral).toBe(false);
  });

  it('rejects malformed CIDRs and undeclared contract fields', () => {
    const malformedCidr = structuredClone(environmentContract());
    malformedCidr.environments.staging!.network_access.account_public_cidr = '999.0.0.1/32';
    expect(() => parseEnvironmentContract(stringify(malformedCidr))).toThrow(/IPv4 CIDR/);

    const withUnknownField = JSON.parse(JSON.stringify(environmentContract())) as Record<string, unknown>;
    withUnknownField['unexpected'] = true;
    expect(() => parseEnvironmentContract(stringify(withUnknownField))).toThrow(/unrecognized key/i);
  });
});
