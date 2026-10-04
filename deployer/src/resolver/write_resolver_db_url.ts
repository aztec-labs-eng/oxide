import { readFileSync, writeFileSync } from 'node:fs';

import { parseJson, record, requireValue, run, stringField } from '../lib/commands.js';

function terraformValue(outputs: Record<string, unknown>, name: string): unknown {
  return record(outputs[name], `${name} output`).value;
}

function secretValue(secretId: string): string {
  const response = record(
    parseJson(
      run('aws', ['secretsmanager', 'get-secret-value', '--secret-id', secretId, '--output', 'json', '--no-cli-pager'])
        .stdout,
      `secret ${secretId}`,
    ),
    `secret ${secretId}`,
  );
  return stringField(response.SecretString, `secret ${secretId} value`);
}

export function writeResolverDbUrl(args: string[]): void {
  const [foundationFile, runtimeFile, outputFile, ...extra] = args;
  requireValue(
    foundationFile && runtimeFile && outputFile && extra.length === 0,
    'usage: write_resolver_db_url FOUNDATION_OUTPUT_JSON RUNTIME_OUTPUT_JSON OUTPUT_FILE',
  );

  const foundation = record(parseJson(readFileSync(foundationFile), 'foundation outputs'), 'foundation outputs');
  const runtime = record(parseJson(readFileSync(runtimeFile), 'runtime outputs'), 'runtime outputs');
  const secrets = record(terraformValue(foundation, 'secret_arns'), 'foundation secret ARNs');
  const appSecret = stringField(secrets['db-app'], 'db-app secret ARN');
  stringField(secrets['db-url'], 'db-url secret ARN');
  const credential = record(parseJson(secretValue(appSecret), 'db-app credential'), 'db-app credential');

  const url = new URL('postgresql://localhost');
  url.username = stringField(credential.username, 'db-app username');
  url.password = stringField(credential.password, 'db-app password');
  url.hostname = stringField(terraformValue(runtime, 'db_proxy_endpoint'), 'DB proxy endpoint');
  url.pathname = `/${stringField(terraformValue(foundation, 'db_name'), 'database name')}`;

  // The service supplies its pinned CA bundle through pg.Pool.ssl. A URL
  // sslmode parameter would override that option in pg-connection-string.

  writeFileSync(outputFile, url.toString(), { mode: 0o600 });
}
