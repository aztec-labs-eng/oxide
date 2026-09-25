import { runAsScript } from '../lib/entrypoint.js';
import { run } from './desired/cli.js';

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] === 'seed-label') {
    const { seedLabelCommand } = await import('./seed_label.js');
    await seedLabelCommand(argv.slice(1));
  } else if (argv[0] === 'smoke') {
    const { smokeCommand } = await import('./smoke.js');
    await smokeCommand(argv.slice(1));
  } else {
    await run(argv);
  }
}

runAsScript(import.meta.url, main);
