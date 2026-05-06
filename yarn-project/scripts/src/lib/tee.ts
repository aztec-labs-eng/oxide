import { EthAddress } from '@aztec/aztec.js/addresses';
import { GrumpkinScalar } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import { Buffer32 } from '@aztec/foundation/buffer';
import { Grumpkin } from '@aztec/foundation/crypto/grumpkin';
import { Secp256k1Signer } from '@aztec/foundation/crypto/secp256k1-signer';

import {
  HttpTransport,
  RemoteTeeSigner,
  type RemoteTeeSignerTransport,
  TcpTransport,
  VsockTransport,
} from '@oxide/tee-enclave/remote_signer.js';
import { LocalTeeSigner } from '@oxide/tee/signer.js';
import { type BridgeContext, type TeeSigner } from '@oxide/tee/types.js';

import type { Hex } from 'viem';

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
 * Picks an enclave transport from env. Priority: HTTP > VSOCK > TCP. Returns `undefined` to
 * mean "no remote enclave configured" — caller falls back to in-process `LocalTeeSigner`.
 */
export function enclaveTransportFromEnv(): { transport: RemoteTeeSignerTransport; label: string } | undefined {
  if (process.env.TEE_ENCLAVE_HTTP_URL) {
    const url = process.env.TEE_ENCLAVE_HTTP_URL;
    return { transport: new HttpTransport(url), label: `http ${url}` };
  }
  if (process.env.TEE_ENCLAVE_VSOCK_CID) {
    const cid = parseInt(process.env.TEE_ENCLAVE_VSOCK_CID, 10);
    const port = parseInt(process.env.TEE_ENCLAVE_VSOCK_PORT ?? '5000', 10);
    return { transport: new VsockTransport(cid, port), label: `vsock cid=${cid} port=${port}` };
  }
  if (process.env.TEE_ENCLAVE_TCP_HOST) {
    const host = process.env.TEE_ENCLAVE_TCP_HOST;
    const port = parseInt(process.env.TEE_ENCLAVE_TCP_PORT ?? '5001', 10);
    return { transport: new TcpTransport(host, port), label: `tcp ${host}:${port}` };
  }
  return undefined;
}

export async function loadTeeSigner(node: AztecNode): Promise<TeeSigner> {
  const remote = enclaveTransportFromEnv();
  if (remote) {
    // Build bridgeContext eagerly so getAttestation() can verify the user_data binding
    // (signing pk ‖ eth ‖ X25519 pk ‖ bridge) and trust the encryption pubkey before any
    // signing call seals to it. allowUnverifiedNitro is needed until in-process COSE/CBOR
    // parsing lands; until then the operator vouches for the attestation out-of-band.
    const bridgeContext = await buildBridgeContext(node);
    const signer = new RemoteTeeSigner(remote.transport, bridgeContext, { allowUnverifiedNitro: true });
    await signer.getAttestation();
    return signer;
  }

  // In-process dev path: keys come from env.
  const teeEthPrivateKey = requireEnv('TEE_ETH_PRIVATE_KEY') as Hex;
  const teeGrumpkinPrivateKey = GrumpkinScalar.fromHexString(requireEnv('TEE_GRUMPKIN_PRIVATE_KEY'));
  const grumpkinPub = await Grumpkin.mul(Grumpkin.generator, teeGrumpkinPrivateKey);
  const ecdsaSigner = new Secp256k1Signer(Buffer32.fromString(teeEthPrivateKey));
  const bridgeContext = await buildBridgeContext(node);
  return new LocalTeeSigner(teeGrumpkinPrivateKey, grumpkinPub, ecdsaSigner, bridgeContext);
}
