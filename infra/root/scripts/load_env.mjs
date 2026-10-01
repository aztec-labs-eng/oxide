#!/usr/bin/env node
// Load deployment inputs from SSM by catalog name, for workflows and local runs.
// TARGET_ENVIRONMENT selects /oxide/<environment>/deploy; when STACK_ID is set, its values win.
//   --github-env  append to $GITHUB_ENV for the rest of the job
//   (default)     print `export` lines for tools/deploy/bash/shared/load_deploy_env.sh to evaluate
// Secrets are masked in GitHub Actions logs. Only names and SSM paths are ever printed.
import { randomBytes } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { checkAccount, checkStackId, environmentPrefix, resolve } from './deploy_env.mjs';

const usage = 'usage: load_env.mjs [--github-env] [TARGET=]NAME...';

try {
  const args = process.argv.slice(2);
  const githubEnv = args[0] === '--github-env';
  const mappings = (githubEnv ? args.slice(1) : args).map(arg => {
    const match = /^(?:([A-Z][A-Z0-9_]*)=)?([A-Z][A-Z0-9_]*)$/.exec(arg);
    if (!match) throw new Error(usage);
    return { target: match[1] ?? match[2], name: match[2] };
  });
  if (!mappings.length) throw new Error(usage);
  if (githubEnv && !process.env.GITHUB_ENV) throw new Error('--github-env needs GITHUB_ENV');

  const environment = process.env.TARGET_ENVIRONMENT;
  const stack = checkStackId(process.env.STACK_ID);
  checkAccount(environment);
  const values = resolve(environment, stack, [...new Set(mappings.map(mapping => mapping.name))]);

  // Workflow commands unescape %, CR, and LF, and mask one line at a time.
  const escape = line => line.replaceAll('%', '%25');
  const masks = [...values.values()].filter(value => value.secret)
    .flatMap(value => value.value.split(/\r?\n/)).map(line => line.trim()).filter(Boolean)
    .map(line => `::add-mask::${escape(line)}`);
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
  const prefix = `${environmentPrefix(environment)}/`;

  const script = [];
  if (githubEnv) {
    for (const mask of masks) console.log(mask);
  } else if (process.env.GITHUB_ACTIONS === 'true') {
    for (const mask of masks) script.push(`printf '%s\\n' ${quote(mask)}`);
  }
  for (const { target, name } of mappings) {
    const loaded = values.get(name);
    if (!loaded) {
      console.error(`${target}: not set (optional ${name})`);
      continue;
    }
    console.error(`${target}: ${loaded.path.slice(prefix.length)}`);
    if (githubEnv) {
      const delimiter = `EOF_${randomBytes(16).toString('hex')}`;
      appendFileSync(process.env.GITHUB_ENV, `${target}<<${delimiter}\n${loaded.value}\n${delimiter}\n`);
    } else {
      script.push(`export ${target}=${quote(loaded.value)}`);
    }
  }
  if (!githubEnv) process.stdout.write(`${script.join('\n')}\n`);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
