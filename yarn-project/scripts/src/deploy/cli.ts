import { runAsScript } from '../lib/entrypoint.js';
import { run } from './desired/cli.js';

async function main(): Promise<void> {
  await run(process.argv.slice(2));
}

runAsScript(import.meta.url, main);
