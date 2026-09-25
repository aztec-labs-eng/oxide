import { describe, expect, test } from '@jest/globals';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { emptyManifest } from './deployment_env_manifest.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const ALERTING_TF = readFileSync(path.join(REPO_ROOT, 'infra/bootstrap/alerting.tf'), 'utf8');
const MAIN_TF = readFileSync(path.join(REPO_ROOT, 'infra/bootstrap/main.tf'), 'utf8');

/** The body of one `resource "<type>" "<name>" { ... }` block, up to the first closing brace at column 0. */
function resourceBlock(type: string, name: string): string {
  const start = ALERTING_TF.indexOf(`resource "${type}" "${name}" {`);
  if (start === -1) {
    throw new Error(`alerting.tf has no ${type}.${name}`);
  }
  return ALERTING_TF.slice(start, ALERTING_TF.indexOf('\n}\n', start));
}

function hclString(block: string, attribute: string): string {
  const match = block.match(new RegExp(`^\\s*${attribute}\\s*=\\s*"((?:[^"\\\\]|\\\\.)*)"`, 'm'));
  if (!match) {
    throw new Error(`block has no string attribute ${attribute}`);
  }
  return match[1].replace(/\\"/g, '"');
}

describe('deployment env manifest health check', () => {
  const check = resourceBlock('aws_route53_health_check', 'deployment_env_manifest');

  test.each(['staging', 'prod'])('probes the key that the %s deploy publishes to', env => {
    const spec = JSON.parse(readFileSync(path.join(REPO_ROOT, 'deployments', `${env}.json`), 'utf8'));
    const key = hclString(MAIN_TF, 'deployment_env_manifest_key')
      .replace('${var.deployment_env_name}', env)
      .replace('${local.deployment_env_manifest_schema}', hclString(MAIN_TF, 'deployment_env_manifest_schema'));
    expect(hclString(check, 'resource_path')).toBe('/${local.deployment_env_manifest_key}');
    expect(key).toBe(spec.manifest.key);
  });

  test('matches the schema marker as the publisher serializes it', () => {
    const published = `${JSON.stringify(emptyManifest(), null, 2)}\n`;
    const marker = hclString(check, 'search_string').replace(
      '${local.deployment_env_manifest_schema}',
      hclString(MAIN_TF, 'deployment_env_manifest_schema'),
    );
    expect(published).toContain(marker);
    expect(marker).toBe(`"schemaVersion": "${emptyManifest().schemaVersion}"`);
  });
});
