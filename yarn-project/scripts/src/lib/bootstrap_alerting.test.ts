import { describe, expect, test } from '@jest/globals';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { fleetAlarmNames } from '../fleet/fleet_infra.js';
import { emptyManifest } from './deployment_env_manifest.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const ALERTING_TF = readFileSync(path.join(REPO_ROOT, 'infra/bootstrap/alerting.tf'), 'utf8');
const MAIN_TF = readFileSync(path.join(REPO_ROOT, 'infra/bootstrap/main.tf'), 'utf8');
const INFRA_DIRS = ['infra/bootstrap', 'infra/version', ...listModules()];

function listModules(): string[] {
  const modules = path.join(REPO_ROOT, 'infra/modules');
  return readdirSync(modules).map(name => `infra/modules/${name}`);
}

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

/** Terraform interpolations in alarm names, filled with one example deployment env and version. */
const EXAMPLE_VALUES: Record<string, string> = {
  'var.deployment_env_name': 'dev',
  'var.deployment_env': 'dev',
  'var.env_name': 'dev',
  'local.alarm_prefix': 'oxide-tee-dev-v1',
  'local.function_name': 'oxide-resolver-gateway-dev',
  'local.resolver_gateway_name': 'resolver-gateway-dev',
  // A runtime generation gateway's suffix. The module instance of that gateway renders its alarm names with the same value.
  'resolver.name': 'dev',
  'each.value.name': 'dev',
};

function fill(template: string): string {
  return template.replace(/\$\{([^}]+)\}/g, (_match, name: string) => {
    const value = EXAMPLE_VALUES[name];
    if (value === undefined) {
      throw new Error(`no example value for \${${name}} in ${template}`);
    }
    return value;
  });
}

/** Every alarm name that Terraform or the fleet scripts define, for the example env. */
function definedAlarmNames(): string[] {
  const names = INFRA_DIRS.flatMap(dir =>
    readdirSync(path.join(REPO_ROOT, dir))
      .filter(file => file.endsWith('.tf'))
      .flatMap(file => [
        ...readFileSync(path.join(REPO_ROOT, dir, file), 'utf8').matchAll(/^\s*alarm_name\s*=\s*"([^"]+)"/gm),
      ])
      .map(match => fill(match[1])),
  );
  return [...names, ...Object.values(fleetAlarmNames('dev', 'v1'))];
}

function slackPatterns(): RegExp[] {
  return [...ALERTING_TF.matchAll(/^\s*alarm_name_pattern\s*=\s*"([^"]+)"/gm)].map(
    match =>
      new RegExp(
        `^${fill(match[1])
          .replace(/[.+?^$()|[\]\\]/g, '\\$&')
          .replace(/\*/g, '.*')}$`,
      ),
  );
}

/** Composite inputs: the composite alarm that combines them posts, so the input alone does not. */
const COMPOSITE_INPUTS = new Set([
  'oxide-resolver-watcher-stalled-dev',
  'oxide-resolver-watcher-telemetry-missing-dev',
  'oxide-relayer-sdn-screener-down-dev',
]);

/** Alarms that deliberately do not post, with the reason. Another alarm reports each one's user impact. */
const NOT_POSTED: Record<string, string> = {
  'oxide-tee-dev-v1-tee-routable': 'fires during a redeploy; tee-routable-critical posts a real outage',
  'oxide-resolver-watcher-sdn-screener-down-dev':
    'fires on missing data; watcher-stalled and the collector heartbeat post',
  'oxide-tee-dev-v1-discovery-stale': 'a Cloud Map fault outside our control; the router keeps its last enclave list',
  'oxide-resolver-gateway-throttled-dev': 'throttling is the intended protection; a bot burst would post',
  'oxide-relayer-l1-operation-blocked-dev': 'a compliance record, not a fault; the relayer store is the record',
  'oxide-resolver-watcher-sipa-blocked-dev':
    'anyone can trigger it by dusting a SIPA; the resolution store is the record',
};

describe('Slack routes', () => {
  const patterns = slackPatterns();
  const routed = definedAlarmNames().filter(name => !COMPOSITE_INPUTS.has(name) && !(name in NOT_POSTED));

  test.each(routed)('alarm %s posts to Slack', name => {
    const routes = patterns.filter(pattern => pattern.test(name));
    expect({ name, routes: routes.length }).toEqual({ name, routes: 1 });
  });

  test.each(Object.keys(NOT_POSTED))('alarm %s is defined and does not post', name => {
    expect(definedAlarmNames()).toContain(name);
    expect(patterns.filter(pattern => pattern.test(name))).toEqual([]);
  });

  test('every Slack pattern matches a defined alarm', () => {
    const names = definedAlarmNames();
    const unused = patterns.filter(pattern => !names.some(name => pattern.test(name))).map(String);
    expect(unused).toEqual([]);
  });

  test('every composite input feeds a composite that posts', () => {
    for (const name of COMPOSITE_INPUTS) {
      const referenced = ['${var.deployment_env_name}', '${each.value.name}'].some(suffix =>
        ALERTING_TF.includes(name.replace(/-dev$/, `-${suffix}`)),
      );
      expect({ name, referenced }).toEqual({ name, referenced: true });
    }
  });
});
