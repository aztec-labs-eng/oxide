import { waitForNode } from '@aztec/aztec.js/node';

import { nodeApiKey, requireEnv } from '@oxide/deploy-lib/env.js';
import type { AztecDeployment } from '@oxide/deploy-lib/state.js';
import { createNodeClient } from '@oxide/oxide-lib/aztec_node_client.js';

import { runAsScript } from '../lib/entrypoint.js';

/** The network read: the node's registry address and rollup version, unvalidated. */
export async function readAztecNodeInfo(nodeUrl: string, apiKey?: string): Promise<AztecDeployment> {
  console.error(`Resolving Aztec deployment from ${nodeUrl}`);
  const node = createNodeClient({ url: nodeUrl, apiKey });
  await waitForNode(node);
  const info = await node.getNodeInfo();
  return {
    registry: info.l1ContractAddresses.registryAddress?.toString() ?? '',
    rollupVersion: String(info.rollupVersion),
  };
}

/**
 * The checks every deploy applies to what the node reported: the rollup-version pin, when set, and a non-zero
 * registry. A rehearsal answers the read from its fixture and runs the same checks.
 */
export function validateAztecDeployment(info: AztecDeployment, pin?: string): AztecDeployment {
  console.error(`  rollupVersion=${info.rollupVersion} registry=${info.registry}`);
  if (pin && pin !== info.rollupVersion) {
    throw new Error(
      `Aztec node rollupVersion=${info.rollupVersion} ≠ pin ${pin}. A testnet reset bumps the rollup version ` +
        'and breaks the portal/L2-token domain separator. Update the version rollup-version pin ' +
        '(or clear it to track live), then re-run.',
    );
  }
  const zero = `0x${'0'.repeat(40)}`;
  if (!info.registry || info.registry.toLowerCase() === zero) {
    throw new Error(`Aztec node returned a zero/empty registry address: ${JSON.stringify(info)}`);
  }
  return { registry: info.registry, rollupVersion: info.rollupVersion };
}

export async function resolveAztecDeployment(nodeUrl: string, pin?: string, apiKey?: string): Promise<AztecDeployment> {
  return validateAztecDeployment(await readAztecNodeInfo(nodeUrl, apiKey), pin);
}

async function main(): Promise<void> {
  const d = await resolveAztecDeployment(
    requireEnv('AZTEC_NODE_URL'),
    process.env.OXIDE_ROLLUP_VERSION_PIN,
    nodeApiKey(),
  );
  process.stdout.write([`OXIDE_REGISTRY=${d.registry}`, `OXIDE_ROLLUP_VERSION=${d.rollupVersion}`, ''].join('\n'));
}

runAsScript(import.meta.url, main);
