import { GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { GetParameterCommand, PutParameterCommand } from '@aws-sdk/client-ssm';
import { describe, expect, it } from '@jest/globals';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { RehearsalStore } from './rehearsal_store.js';

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-store-'));
  const path = join(dir, 'fixture.json');
  writeFileSync(
    path,
    JSON.stringify({
      parameters: { '/oxide/staging/l1/chain-id': { value: '11155111', type: 'String' } },
      secrets: { 'oxide/staging/portal-deployer-key': '0x01' },
    }),
  );
  return path;
}

describe('RehearsalStore', () => {
  it('copies the fixture, answers the SSM and Secrets commands, and persists every write before it returns', async () => {
    const fixturePath = fixture();
    const storePath = join(fixturePath, '..', 'store.json');
    const store = RehearsalStore.fromFixture(fixturePath, storePath);

    const ssm = store.ssmClient();
    const read = (await ssm.send(new GetParameterCommand({ Name: '/oxide/staging/l1/chain-id' }))) as {
      Parameter: { Value: string };
    };
    expect(read.Parameter.Value).toBe('11155111');
    await ssm.send(
      new PutParameterCommand({ Name: '/oxide/staging/versions/v9/portal', Value: '0xab', Type: 'String' }),
    );

    const reopened = RehearsalStore.open(storePath);
    expect(reopened.getParameter('/oxide/staging/versions/v9/portal')).toEqual({ value: '0xab', type: 'String' });
    const secret = (await reopened
      .secretsClient()
      .send(new GetSecretValueCommand({ SecretId: 'oxide/staging/portal-deployer-key' }))) as { SecretString: string };
    expect(secret.SecretString).toBe('0x01');

    expect(
      JSON.parse(readFileSync(fixturePath, 'utf8')).parameters['/oxide/staging/versions/v9/portal'],
    ).toBeUndefined();
  });

  it('rejects a missing parameter and a missing secret the way the AWS clients do', async () => {
    const fixturePath = fixture();
    const store = RehearsalStore.fromFixture(fixturePath, join(fixturePath, '..', 'store2.json'));
    await expect(store.ssmClient().send(new GetParameterCommand({ Name: '/nope' }))).rejects.toMatchObject({
      name: 'ParameterNotFound',
    });
    await expect(store.secretsClient().send(new GetSecretValueCommand({ SecretId: 'nope' }))).rejects.toMatchObject({
      name: 'ResourceNotFoundException',
    });
  });

  it('refuses to copy a fixture over an existing store', () => {
    const fixturePath = fixture();
    const storePath = join(fixturePath, '..', 'store3.json');
    RehearsalStore.fromFixture(fixturePath, storePath);
    expect(() => RehearsalStore.fromFixture(fixturePath, storePath)).toThrow(/already exists/);
  });
});
