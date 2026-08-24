import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Preconditions } from '../env_graph.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');

interface PrerequisiteDocument {
  schema_version: 1;
  ready: boolean;
  components: { id: string; status: string; detail: string }[];
}

export const preconditions: Preconditions = ({ env }) => {
  return [
    {
      name: 'canonical account prerequisites are ready',
      // Preconditions are async by contract; this cold-checkout subprocess intentionally completes synchronously.
      // eslint-disable-next-line require-await
      async check() {
        const result = spawnSync(path.join(REPO_ROOT, 'oxide'), ['prerequisites', 'check', '--env', env, '--json'], {
          encoding: 'utf8',
          env: process.env,
        });
        let document: PrerequisiteDocument;
        try {
          document = JSON.parse(result.stdout) as PrerequisiteDocument;
        } catch {
          return `prerequisite checker failed: ${result.stderr.trim() || 'invalid JSON output'}`;
        }
        if (document.schema_version !== 1) {
          return 'prerequisite checker returned an unsupported JSON schema';
        }
        if (document.ready) {
          return undefined;
        }
        const unmet = document.components
          .filter(component => component.status !== 'OK')
          .map(component => `${component.id}=${component.status}`)
          .join(', ');
        return `${unmet}; run \`oxide prerequisites provision --env ${env}\`, then recheck.`;
      },
    },
  ];
};
