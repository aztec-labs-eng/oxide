import { describe, expect, test } from '@jest/globals';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { emptyManifest } from './deployment_env_manifest.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const ALERTING_TF = readFileSync(path.join(REPO_ROOT, 'infra/bootstrap/alerting.tf'), 'utf8');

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

  test('probes the document that deploys publish', () => {
    // The desired-state deploy (deploy/desired/manifest.ts) writes `<deployment-env>.v4.json`.
    expect(hclString(check, 'resource_path')).toBe('/${var.deployment_env_name}.v4.json');
  });

  test('matches the schema marker as the publisher serializes it', () => {
    const published = `${JSON.stringify(emptyManifest(), null, 2)}\n`;
    const marker = hclString(check, 'search_string');
    expect(published).toContain(marker);
    expect(marker).toBe(`"schemaVersion": "${emptyManifest().schemaVersion}"`);
  });
});
