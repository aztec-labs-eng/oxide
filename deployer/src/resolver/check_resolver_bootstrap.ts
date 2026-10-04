import { readFileSync } from 'node:fs';

import { parseJson, record, requireValue, run, stringField } from '../lib/commands.js';

function terraformValue(outputs: Record<string, unknown>, name: string): unknown {
  return record(outputs[name], `${name} output`).value;
}

export function checkResolverBootstrap(args: string[]): void {
  const [foundationFile, ...extra] = args;
  requireValue(foundationFile && extra.length === 0, 'usage: check_resolver_bootstrap FOUNDATION_OUTPUT_JSON');

  const foundation = record(parseJson(readFileSync(foundationFile), 'foundation outputs'), 'foundation outputs');
  // `terraform output -json` omits null outputs, so a retired bootstrap host has no entry at all.
  const bootstrapHost =
    foundation.bootstrap_instance_id === undefined ? null : terraformValue(foundation, 'bootstrap_instance_id');
  requireValue(bootstrapHost === null, 'the temporary database bootstrap host is still enabled');

  const secrets = record(terraformValue(foundation, 'secret_arns'), 'foundation secret ARNs');
  const appSecret = stringField(secrets['db-app'], 'db-app secret ARN');
  const response = record(
    parseJson(
      run('aws', ['secretsmanager', 'get-secret-value', '--secret-id', appSecret, '--output', 'json', '--no-cli-pager'])
        .stdout,
      'db-app secret',
    ),
    'db-app secret',
  );
  const value = record(
    parseJson(stringField(response.SecretString, 'db-app secret value'), 'db-app secret value'),
    'db-app secret value',
  );

  stringField(value.username, 'db-app username');
  stringField(value.password, 'db-app password');
  console.log('Database bootstrap host is retired and the application credential is seeded.');
}
