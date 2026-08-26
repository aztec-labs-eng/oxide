import { describe, expect, it } from '@jest/globals';

import { secretResidueCandidates } from './secret_residue.js';

const tags = [
  { Key: 'oxide:env', Value: 'staging' },
  { Key: 'oxide:managed-by', Value: 'terraform' },
];

describe('ephemeral Secrets Manager residue cleanup', () => {
  it('selects exact tagged environment secrets and records pending deletion', () => {
    expect(
      secretResidueCandidates('staging', [
        { ARN: 'arn:active', Name: 'oxide/staging/resolver/circuit-key', Tags: tags },
        { ARN: 'arn:pending', Name: 'oxide/staging/l1-rpc-url', Tags: tags, DeletedDate: new Date(0) },
        { ARN: 'arn:dev', Name: 'oxide/dev/l1-rpc-url', Tags: tags },
      ]),
    ).toEqual([
      { arn: 'arn:pending', name: 'oxide/staging/l1-rpc-url', pendingDeletion: true },
      { arn: 'arn:active', name: 'oxide/staging/resolver/circuit-key', pendingDeletion: false },
    ]);
  });

  it('refuses a same-prefix secret without exact Terraform ownership tags', () => {
    expect(() =>
      secretResidueCandidates('staging', [
        {
          ARN: 'arn:ambiguous',
          Name: 'oxide/staging/operator-owned',
          Tags: [{ Key: 'oxide:env', Value: 'staging' }],
        },
      ]),
    ).toThrow('Nothing was force-deleted');
  });

  it('ignores secrets outside the exact environment prefix', () => {
    expect(
      secretResidueCandidates('staging', [
        { ARN: 'arn:other', Name: 'oxide/staging-copy/l1-rpc-url', Tags: tags },
        { ARN: 'arn:retained-key', Name: 'oxide-staging-wrapped-key', Tags: tags },
      ]),
    ).toEqual([]);
  });
});
