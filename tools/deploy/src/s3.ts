import { parseJson, record, run } from './lib/commands.js';

export function awsJson(region: string, args: string[]): Record<string, unknown> {
  return record(parseJson(run('aws', [
    's3api', ...args, '--region', region, '--output', 'json', '--no-cli-pager',
  ]).stdout, 'AWS response'), 'AWS response');
}
