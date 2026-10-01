#!/usr/bin/env node
// Copy the Terraform outputs that env.json names (kind "root-output") into SSM, where deployment
// workflows load them. Run after every apply of this root:
//   node infra/root/scripts/export_outputs.mjs dev
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { aws, catalog, checkAccount, environmentFacts, getParameters, parameterPath } from './deploy_env.mjs';

const [environment, ...extra] = process.argv.slice(2);
if (!environment || extra.length) throw new Error('usage: node infra/root/scripts/export_outputs.mjs ENVIRONMENT');
process.env.AWS_PROFILE ||= environmentFacts(environment).profile;
checkAccount(environment);

const outputs = JSON.parse(execFileSync('terraform', ['output', '-json'], {
  cwd: join(dirname(fileURLToPath(import.meta.url)), '..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
}));
const entries = catalog.entries.filter(entry => entry.kind === 'root-output');
const values = entries.map(entry => {
  const [head, ...rest] = entry.output.split('.');
  const value = rest.reduce((current, key) => current?.[key], outputs[head]?.value);
  if (typeof value !== 'string' || !value || /[\r\n]/.test(value)) {
    throw new Error(`Terraform output ${entry.output} is missing or not a single-line string`);
  }
  return value;
});

const current = getParameters(environment, entries.map(entry => parameterPath(environment, undefined, entry.parameter)));
const temporary = mkdtempSync(join(tmpdir(), 'oxide-root-outputs-'));
try {
  entries.forEach((entry, index) => {
    const name = parameterPath(environment, undefined, entry.parameter);
    if (current.get(name)?.Value === values[index]) {
      console.log(`current ${name}`);
      return;
    }
    const input = join(temporary, 'put-parameter.json');
    writeFileSync(input, JSON.stringify({
      Name: name, Type: 'String', Value: values[index], Overwrite: true,
      Description: `infra/root output ${entry.output}`,
    }));
    aws(environment, ['ssm', 'put-parameter', '--cli-input-json', `file://${input}`]);
    console.log(`${current.has(name) ? 'update' : 'create'} ${name}`);
  });
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
