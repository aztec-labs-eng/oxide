import { createAztecNodeClient, waitForNode } from '@aztec/aztec.js/node';

import { runAsScript } from '../lib/entrypoint.js';
import { requireEnv } from '../lib/env.js';
import type { AztecDeployment } from '../lib/state.js';

/**
 * Resolve one version's Aztec deployment (inbox / outbox / rollup / registry + rollupVersion) from its
 * Aztec node. The node is the single source of truth: this reads the same `getNodeInfo()` the L2 step
 * reads, so the L1 portal and the L2 token bind to the same rollup contract set by construction.
 *
 * `pin` (the version's optional rollup-version pin): when set, fail unless the live rollupVersion
 * matches it. A testnet reset bumps rollupVersion and silently breaks the domain separator the portal
 * + L2 token bake in, so a pinned version refuses to deploy against a drifted node.
 */
export async function resolveAztecDeployment(nodeUrl: string, pin?: string): Promise<AztecDeployment> {
  console.error(`Resolving Aztec deployment from ${nodeUrl}`);
  const node = createAztecNodeClient(nodeUrl);
  await waitForNode(node);
  const info = await node.getNodeInfo();

  const { inboxAddress, outboxAddress, registryAddress, rollupAddress } = info.l1ContractAddresses;
  const rollupVersion = String(info.rollupVersion);
  console.error(
    `  rollupVersion=${rollupVersion} registry=${registryAddress} inbox=${inboxAddress} ` +
      `outbox=${outboxAddress} rollup=${rollupAddress}`,
  );

  if (pin && pin !== rollupVersion) {
    throw new Error(
      `Aztec node rollupVersion=${rollupVersion} ≠ pin ${pin}. A testnet reset bumps the rollup version ` +
        'and breaks the portal/L2-token domain separator. Update the version rollup-version pin ' +
        '(or clear it to track live), then re-run.',
    );
  }

  const zero = `0x${'0'.repeat(40)}`;
  for (const addr of [inboxAddress, outboxAddress, registryAddress, rollupAddress]) {
    if (!addr || addr.toString().toLowerCase() === zero) {
      throw new Error(
        `Aztec node returned a zero/empty L1 contract address: ${JSON.stringify(info.l1ContractAddresses)}`,
      );
    }
  }

  return {
    inbox: inboxAddress.toString(),
    outbox: outboxAddress.toString(),
    rollup: rollupAddress.toString(),
    registry: registryAddress.toString(),
    rollupVersion,
  };
}

/** Standalone: print the deployment as `OXIDE_*=…` lines on stdout for ad-hoc shell use. */
async function main(): Promise<void> {
  const d = await resolveAztecDeployment(requireEnv('AZTEC_NODE_URL'), process.env.OXIDE_ROLLUP_VERSION_PIN);
  process.stdout.write(
    [
      `OXIDE_INBOX=${d.inbox}`,
      `OXIDE_OUTBOX=${d.outbox}`,
      `OXIDE_ROLLUP=${d.rollup}`,
      `OXIDE_REGISTRY=${d.registry}`,
      '',
    ].join('\n'),
  );
}

runAsScript(import.meta.url, main);
