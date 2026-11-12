import path from 'node:path';

import { ROOT, loadRuntimeConfig } from './config.js';
import { loadLocalSeeds } from './seeds.js';

const runtime = loadRuntimeConfig();
const seeds = await loadLocalSeeds(runtime.seedsDirectory);
console.log(
  JSON.stringify(
    {
      seedsDirectory: path.relative(ROOT, seeds.directory),
      seedHash: seeds.hash,
      bridges: Object.keys(seeds.bridges),
      features: Object.keys(seeds.features),
      proofs: 'mock',
      timing: runtime.timing,
      funding: runtime.funding,
    },
    null,
    2,
  ),
);
