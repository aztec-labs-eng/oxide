// Export selected SSM parameters and Secrets Manager values to a shell or GitHub Actions job.
import { randomBytes } from 'node:crypto';
import { appendFileSync } from 'node:fs';

import { checkAccount, checkRollupVersion, checkUnitId, resolve } from './lib/aws_param_helpers.js';

const usage = 'usage: load_aws_params [--github-env] [TARGET=]NAME...';

export function loadAwsParams(args: string[]): void {
  const githubEnv = args[0] === '--github-env';
  const mappings = (githubEnv ? args.slice(1) : args).map(arg => {
    const match = /^(?:([A-Z][A-Z0-9_]*)=)?([A-Z][A-Z0-9_]*)$/.exec(arg);
    if (!match) throw new Error(usage);
    return { target: match[1] ?? match[2]!, name: match[2]! };
  });
  if (!mappings.length) throw new Error(usage);
  if (githubEnv && !process.env.GITHUB_ENV) throw new Error('--github-env needs GITHUB_ENV');

  const environment = process.env.TARGET_ENVIRONMENT ?? '';
  const unitId = checkUnitId(process.env.UNIT_ID);
  const l2 = checkRollupVersion(process.env.ROLLUP_VERSION);
  checkAccount(environment);
  const values = resolve(environment, unitId, [...new Set(mappings.map(mapping => mapping.name))], l2);

  // Workflow commands unescape %, CR, and LF, and mask one line at a time.
  const escape = (line: string): string => line.replaceAll('%', '%25');
  const masks = [...values.values()]
    .filter(value => value.secret)
    .flatMap(value => value.value.split(/\r?\n/))
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => `::add-mask::${escape(line)}`);
  const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

  const script: string[] = [];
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
    console.error(`${target}: ${loaded.path}`);
    if (githubEnv) {
      const delimiter = `EOF_${randomBytes(16).toString('hex')}`;
      appendFileSync(process.env.GITHUB_ENV!, `${target}<<${delimiter}\n${loaded.value}\n${delimiter}\n`);
    } else {
      script.push(`export ${target}=${quote(loaded.value)}`);
    }
  }
  if (!githubEnv) process.stdout.write(`${script.join('\n')}\n`);
}
