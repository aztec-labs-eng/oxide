import { waitForNode } from '@aztec/aztec.js/node';

import type { AztecDeployment } from '@oxide/deploy-lib/state.js';
import { createNodeClient } from '@oxide/oxide-lib/aztec_node_client.js';

/** What the node reports before validation: its L1 chain id, registry address and rollup version. */
export interface AztecNodeInfo extends AztecDeployment {
  l1ChainId: string;
}

/** The network read: the node's L1 chain id, registry address and rollup version, unvalidated. */
export async function readAztecNodeInfo(nodeUrl: string, apiKey?: string): Promise<AztecNodeInfo> {
  console.error(`Resolving Aztec deployment from ${nodeUrl}`);
  const node = createNodeClient({ url: nodeUrl, apiKey });
  await waitForNode(node);
  const info = await node.getNodeInfo();
  return {
    l1ChainId: String(info.l1ChainId),
    registry: info.l1ContractAddresses.registryAddress?.toString() ?? '',
    rollupVersion: String(info.rollupVersion),
  };
}

/** What the deployment env expects of the node: its own L1 chain and, when set, the rollup-version pin. */
export interface AztecNodeExpectation {
  deploymentEnv: string;
  chainId: string;
  rollupVersionPin?: string;
}

/**
 * The checks every deploy applies to what the node reported, before any transaction: the node settles on this
 * deployment env's L1, the rollup-version pin holds when set, and the registry is non-zero. A rehearsal answers
 * the read from its fixture and runs the same checks.
 */
export function validateAztecDeployment(info: AztecNodeInfo, expected: AztecNodeExpectation): AztecDeployment {
  console.error(`  l1ChainId=${info.l1ChainId} rollupVersion=${info.rollupVersion} registry=${info.registry}`);
  if (info.l1ChainId !== expected.chainId) {
    throw new Error(
      `Aztec node reports L1 chain id ${info.l1ChainId}, but ${expected.deploymentEnv} expects ${expected.chainId}. ` +
        'The node settles on another chain than this deployment env; fix the aztec-node-url before any broadcast.',
    );
  }
  const pin = expected.rollupVersionPin;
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
