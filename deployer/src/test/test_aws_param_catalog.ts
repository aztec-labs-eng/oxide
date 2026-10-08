import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const read = (file: string) => readFileSync(path.join(root, file), 'utf8');
type Entry = {
  scope?: string;
  kind?: string;
  managedBy?: string;
  ref?: string;
  default?: string;
  secretName?: string;
  fields?: string[] | Record<string, string>;
  value?: string;
};
type Manifest = { schemaVersion: number; vars: Record<string, Entry>; secrets: Record<string, Entry> };
const manifests = Object.fromEntries(
  ['root', 'relayer', 'resolver', 'tee'].map(unit => [unit, JSON.parse(read(`infra/${unit}/env.json`)) as Manifest]),
) as Record<string, Manifest>;
const names = new Map<string, { unit: string; section: 'vars' | 'secrets'; entry: Entry }>();
for (const [unit, manifest] of Object.entries(manifests)) {
  for (const section of ['vars', 'secrets'] as const) {
    for (const [name, entry] of Object.entries(manifest[section])) {
      assert.ok(!names.has(name), `duplicate input ${name}`);
      names.set(name, { unit, section, entry });
      if (entry.fields && !Array.isArray(entry.fields)) {
        for (const alias of Object.keys(entry.fields)) {
          assert.ok(!names.has(alias), `duplicate field alias ${alias}`);
          names.set(alias, { unit, section, entry });
        }
      }
    }
  }
}

test('all infra manifests use one schema and references preserve value type', () => {
  const kinds = new Set([
    'input',
    'ethereum-key',
    'ethereum-keystore',
    'aztec-key',
    'claim-fpc-password',
    'aztec-initializerless-account',
    'aztec-schnorr-account',
    'db-credential',
  ]);
  for (const [unit, manifest] of Object.entries(manifests)) {
    assert.deepEqual(Object.keys(manifest), ['schemaVersion', 'vars', 'secrets'], unit);
    assert.equal(manifest.schemaVersion, 2, unit);
    for (const section of ['vars', 'secrets'] as const) {
      for (const [name, entry] of Object.entries(manifest[section])) {
        assert.match(name, /^[A-Z][A-Z0-9_]*$/);
        if (entry.ref) {
          assert.equal(names.get(entry.ref)?.section, section, `${name} changes type`);
          assert.equal(entry.secretName, undefined, `${name} duplicates a referenced value`);
        } else {
          assert.ok(['environment', 'unit', 'l2'].includes(entry.scope ?? ''), `${name} has no scope`);
          assert.ok(entry.managedBy || kinds.has(entry.kind ?? ''), `${name} has no producer`);
          assert.equal(Boolean(entry.secretName), section === 'secrets', `${name} storage differs`);
        }
        if (entry.default) assert.equal(names.get(entry.default)?.section, section, `${name} default changes type`);
        if (section === 'secrets') assert.equal(entry.value, undefined, `${name} embeds a secret`);
      }
    }
  }
});

test('Terraform owned deployment vars are declared and no secret is an SSM parameter', () => {
  const terraform = [...read('infra/root/deploy_parameters.tf').matchAll(/^\s+([A-Z][A-Z0-9_]*)\s*=/gm)].map(
    match => match[1]!,
  );
  assert.ok(terraform.length > 0);
  for (const name of terraform) {
    assert.equal(manifests.root!.vars[name]?.managedBy, 'terraform', name);
    assert.equal(names.get(name)?.section, 'vars');
  }
  for (const [name, value] of names) {
    if (value.section === 'secrets') assert.ok(!terraform.includes(name), name);
  }
});

test('runtime shared connections are references and unit identities have no environment fallback', () => {
  assert.equal(manifests.relayer!.vars.RELAYER_DEPLOYMENT_ENV_MANIFEST_URL, undefined);
  for (const name of ['RELAYER_PAYOUT_TOKENS', 'RELAYER_EXCLUDE_PORTALS']) {
    assert.equal(manifests.relayer!.vars[name]?.scope, 'unit');
    assert.equal(manifests.relayer!.vars[name]?.kind, 'input');
  }
  for (const unit of ['relayer', 'resolver', 'tee']) {
    const manifest = manifests[unit]!;
    const rpc = Object.values(manifest.secrets).find(entry => entry.ref === 'L1_RPC_URL');
    assert.ok(rpc && !rpc.secretName, `${unit} needs shared RPC reference`);
    const node = Object.values(manifest.vars).find(entry => entry.ref === 'AZTEC_NODE_URL');
    assert.ok(node, `${unit} needs shared node reference`);
  }
  for (const name of [
    'RELAYER_L1_PRIVATE_KEY',
    'RESOLVER_PRIVATE_KEY',
    'RESOLVER_L2_ACCOUNT',
    'RESOLVER_DB_APP',
    'REGISTRAR_L1_PRIVATE_KEY',
    'REGISTRAR_AZTEC_OPERATOR',
  ]) {
    const entry = names.get(name)?.entry;
    assert.equal(entry?.scope, 'unit', name);
    assert.equal(entry?.default, undefined, name);
  }
});

test('workflow loader names are declared by a manifest', () => {
  const workflowDirectory = path.join(root, '.github/workflows');
  const workflows = readdirSync(workflowDirectory).map(file =>
    readFileSync(path.join(workflowDirectory, file), 'utf8'),
  );
  const combined = workflows
    .join('\n')
    .replace(/\\\n\s*/g, ' ')
    .replace(/run: >-\s*/g, 'run: ');
  const loaded = [
    ...combined.matchAll(
      /(?:load_aws_params --github-env|load_deploy_env\.sh)((?:\s+(?:[A-Z][A-Z0-9_]*=)?[A-Z][A-Z0-9_]*(?=\s|$))+)/g,
    ),
  ].flatMap(match =>
    (match[1] ?? '')
      .trim()
      .split(/\s+/)
      .map(mapping => mapping.split('=').at(-1)!),
  );
  assert.ok(loaded.length > 0);
  for (const name of loaded) assert.ok(names.has(name), `workflow loads unknown input ${name}`);
});
