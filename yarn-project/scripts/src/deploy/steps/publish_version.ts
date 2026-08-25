import { buildStaleness } from '@oxide/deploy-lib/build_digest.js';
import type { Precondition } from '@oxide/deploy-lib/preconditions.js';

import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { StepOpts } from '../cli_args.js';

export { run } from './publish_manifest.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');

/** Preconditions for the environment-owned publication node. Artifact discovery itself performs the
 * final detailed validation; these checks make graph plans point at the producing build step. */
export function preconditions(_opts: StepOpts): Precondition[] {
  const required = [
    'noir-projects/frozen_notes_refund/target/keys/vk',
    'noir-projects/frozen_deposit_refund/target/keys/vk',
    'noir-projects/unprocessed_deposit_refund/target/keys/vk',
    'yarn-project/noir-contracts.js/artifacts/oxide_token_contract-OxideToken.json',
    'l1-contracts/out/OxidePortal.sol/OxidePortal.json',
    'yarn-project/tee-enclave/dest',
  ];
  return [
    {
      name: 'artifacts-current',
      producedBy: 'build',
      check: () => Promise.resolve(buildStaleness(REPO_ROOT)),
    },
    {
      name: 'release-artifacts-built',
      producedBy: 'build',
      check: () => {
        const missing = required.filter(relative => !existsSync(path.join(REPO_ROOT, relative)));
        return Promise.resolve(
          missing.length === 0 ? undefined : `release artifact inputs missing: ${missing.join(', ')} — run the build`,
        );
      },
    },
  ];
}
