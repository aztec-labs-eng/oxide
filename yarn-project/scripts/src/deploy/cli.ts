import { runAsScript } from '../lib/entrypoint.js';
import { run } from './desired/cli.js';

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] === 'adopt-fleet') {
    const { adoptFleet } = await import('./adopt_fleet.js');
    await adoptFleet(argv.slice(1));
  } else {
    await run(argv);
  }
}

runAsScript(import.meta.url, main);
