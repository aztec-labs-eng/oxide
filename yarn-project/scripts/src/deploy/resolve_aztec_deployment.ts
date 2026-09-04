import { waitForNode } from '@aztec/aztec.js/node';

import { nodeApiKey, requireEnv } from '@oxide/deploy-lib/env.js';
import type { AztecDeployment } from '@oxide/deploy-lib/state.js';
import { createNodeClient } from '@oxide/oxide-lib/aztec_node_client.js';

import { runAsScript } from '../lib/entrypoint.js';

/**
 * Resolve node's Aztec deployment (registry + rollupVersion)
 *
 * Throws if `pin` doesn't match the resolved version.
 */
export async function resolveAztecDeployment(nodeUrl: string, pin?: string, apiKey?: string): Promise<AztecDeployment> {
  console.error(`Resolving Aztec deployment from ${nodeUrl}`);
  const node = createNodeClient({ url: nodeUrl, apiKey });
  await waitForNode(node);
  const info = await node.getNodeInfo();

  const { registryAddress } = info.l1ContractAddresses;
  const rollupVersion = String(info.rollupVersion);
  console.error(`  rollupVersion=${rollupVersion} registry=${registryAddress}`);

  if (pin && pin !== rollupVersion) {
    throw new Error(
      `Aztec node rollupVersion=${rollupVersion} ≠ pin ${pin}. A testnet reset bumps the rollup version ` +
        'and breaks the portal/L2-token domain separator. Update the version rollup-version pin ' +
        '(or clear it to track live), then re-run.',
    );
  }

  const zero = `0x${'0'.repeat(40)}`;
  if (!registryAddress || registryAddress.toString().toLowerCase() === zero) {
    throw new Error(`Aztec node returned a zero/empty registry address: ${JSON.stringify(info.l1ContractAddresses)}`);
  }

  return { registry: registryAddress.toString(), rollupVersion };
}

/** Standalone: print the deployment as `OXIDE_*=…` lines on stdout for ad-hoc shell use. */
async function main(): Promise<void> {
  const d = await resolveAztecDeployment(
    requireEnv('AZTEC_NODE_URL'),
    process.env.OXIDE_ROLLUP_VERSION_PIN,
    nodeApiKey(),
  );
  process.stdout.write([`OXIDE_REGISTRY=${d.registry}`, `OXIDE_ROLLUP_VERSION=${d.rollupVersion}`, ''].join('\n'));
}

runAsScript(import.meta.url, main);
