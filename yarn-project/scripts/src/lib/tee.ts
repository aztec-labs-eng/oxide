import { EthAddress } from '@aztec/aztec.js/addresses';
import type { AztecNode } from '@aztec/aztec.js/node';

import { RemoteTeeSigner } from '@oxide/oxide-client/remote_signer.js';
import type { BridgeContext, TeeSigner } from '@oxide/tee/types.js';

import { l2TokenAddress, portalAddress, requireEnv } from './env.js';

/**
 * Build the operator-side `BridgeContext` from `.env` and assert it matches the connected
 * node's view. Same shape (and same env var names) the enclave reads at boot — if they
 * disagree, the node URL is pointing at a different network than the enclave was built for,
 * and the attestation user_data check would fail later anyway.
 */
export async function buildBridgeContext(node: AztecNode): Promise<BridgeContext> {
  const info = await node.getNodeInfo();
  const envChainId = BigInt(requireEnv('L1_CHAIN_ID'));
  const envRollupVersion = BigInt(requireEnv('ROLLUP_VERSION'));
  if (BigInt(info.l1ChainId) !== envChainId) {
    throw new Error(
      `L1_CHAIN_ID=${envChainId} (env) disagrees with node (${info.l1ChainId}). ` +
        `Check AZTEC_NODE_URL points at the same network the enclave was built for.`,
    );
  }
  if (BigInt(info.rollupVersion) !== envRollupVersion) {
    throw new Error(
      `ROLLUP_VERSION=${envRollupVersion} (env) disagrees with node (${info.rollupVersion}). ` +
        `Check AZTEC_NODE_URL points at the same rollup the enclave was built for.`,
    );
  }
  return {
    l1Portal: EthAddress.fromString(portalAddress()),
    l1ChainId: envChainId,
    l2Bridge: l2TokenAddress(),
    rollupVersion: envRollupVersion,
  };
}

/**
 * Resolve the enclave HTTP endpoint from env. Local dev runs the enclave + proxy on the dev
 * box; prod points at the EC2 proxy. The env var is required — there is no in-process or
 * other fallback signer, so a missing value fails fast instead of silently producing
 * misleading signatures.
 */
export function enclaveUrlFromEnv(): string {
  const url = process.env.TEE_ENCLAVE_HTTP_URL;
  if (!url) {
    throw new Error(
      'TEE_ENCLAVE_HTTP_URL is required (e.g. http://127.0.0.1:8080/rpc for local dev, ' +
        'http://<ec2-eip>:8080/rpc for production).',
    );
  }
  return url;
}

export async function loadTeeSigner(node: AztecNode): Promise<TeeSigner> {
  const url = enclaveUrlFromEnv();
  // Build bridgeContext eagerly so getAttestation() can verify the user_data binding
  // (signing pk ‖ eth ‖ X25519 pk ‖ bridge) and trust the encryption pubkey before any
  // signing call seals to it. Verification is in-process now (COSE parse + ES384 sig + chain
  // walk), but we don't pass `trustedRootCertificates` because the operator doesn't have
  // AWS's Nitro root cached locally — once that's wired in, pass it here to pin trust.
  const bridgeContext = await buildBridgeContext(node);
  const signer = new RemoteTeeSigner(url, bridgeContext);
  await signer.getAttestation();
  return signer;
}
