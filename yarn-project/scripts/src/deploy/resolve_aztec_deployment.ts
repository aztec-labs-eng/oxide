import { createAztecNodeClient, waitForNode } from '@aztec/aztec.js/node';

import { requireEnvVar } from '@oxide/deploy-lib/config.js';
import type { AztecDeployment } from '@oxide/deploy-lib/state.js';

import { runAsScript } from '../lib/entrypoint.js';

/**
 * Resolve the node's Aztec deployment tuple (L1 chain + registry + rollupVersion).
 *
 * Throws if `pin` doesn't match the resolved version.
 */
export async function resolveAztecDeployment(nodeUrl: string, pin?: string): Promise<AztecDeployment> {
  console.error(`Resolving Aztec deployment from ${nodeUrl}`);
  const node = createAztecNodeClient(nodeUrl);
  await waitForNode(node);
  const info = await node.getNodeInfo();

  const { registryAddress } = info.l1ContractAddresses;
  const chainId = String(info.l1ChainId);
  const rollupVersion = String(info.rollupVersion);
  console.error(`  chainId=${chainId} rollupVersion=${rollupVersion} registry=${registryAddress}`);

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

  return { chainId, registry: registryAddress.toString(), rollupVersion };
}

/** Standalone: print the deployment as `OXIDE_*=…` lines on stdout for ad-hoc shell use. */
async function main(): Promise<void> {
  const d = await resolveAztecDeployment(requireEnvVar('AZTEC_NODE_URL'), process.env.OXIDE_ROLLUP_VERSION_PIN);
  process.stdout.write(
    [`OXIDE_CHAIN_ID=${d.chainId}`, `OXIDE_REGISTRY=${d.registry}`, `OXIDE_ROLLUP_VERSION=${d.rollupVersion}`, ''].join(
      '\n',
    ),
  );
}

runAsScript(import.meta.url, main);
