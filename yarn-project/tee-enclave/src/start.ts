// Enclave-runtime entry point. `main.ts` wires `NsmAttestationProvider` and calls
// `startEnclave(provider)` to set up env reading, portal-context derivation, session creation,
// and the RPC server.
import { Barretenberg } from '@aztec/bb.js';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { EthAddress } from '@aztec/stdlib/block';

import type { AttestationProvider } from '@oxide/oxide-lib/attestation.js';
import type { PortalContext } from '@oxide/oxide-lib/types.js';

import { EnclaveSession, startRpcServer } from './rpc.js';

// `@aztec/foundation/crypto/poseidon` uses the async `Barretenberg.initSingleton()` on Node,
// and `Barretenberg.new()` calls `initSRSChonk(getDefaultSrsSize())` with a default of 2^20 —
// which lazily downloads the 64 MB BN254 G1 file from crs.aztec-cdn.foundation the first time
// poseidon2Hash runs. Inside the enclave there is no outbound network, so the first sign
// request fails with "TypeError: fetch failed". Force srsSize=1 so the 128-byte minimal G1
// we bake into the image at /app/.bb-crs is sufficient. The grumpkin CRS is loaded full-size
// regardless (~16 MB), already pre-downloaded.
(Barretenberg.prototype as { getDefaultSrsSize: () => number }).getDefaultSrsSize = () => 1;

const LISTEN_PORT = parseInt(process.env.OXIDE_TEE_LISTEN_PORT ?? '5001', 10);

function requireEnv(name: string): string {
  const v = process.env[name];
  if (v === undefined || v === '') {
    throw new Error(`Missing required env var ${name} — see scripts/.env.example`);
  }
  return v;
}

function portalContextFromEnv(): PortalContext {
  return {
    l1Portal: EthAddress.fromString(requireEnv('PORTAL_ADDRESS')),
    l1ChainId: BigInt(requireEnv('L1_CHAIN_ID')),
    l2Portal: AztecAddress.fromStringUnsafe(requireEnv('L2_TOKEN_ADDRESS')),
    rollupVersion: BigInt(requireEnv('ROLLUP_VERSION')),
  };
}

/**
 * Boot the enclave runtime against the supplied attestation provider. Reads portal context from
 * env, generates ephemeral keys, fetches the boot attestation, and starts the TCP RPC server on
 * loopback. Resolves once the server is listening; rejects on bind error.
 */
export async function startEnclave(attestationProvider: AttestationProvider): Promise<void> {
  const portalContext = portalContextFromEnv();
  console.log(
    `[oxide-tee enclave] portal: l1Portal=${portalContext.l1Portal} l1ChainId=${portalContext.l1ChainId} ` +
      `l2Portal=${portalContext.l2Portal} rollupVersion=${portalContext.rollupVersion}`,
  );

  const session = await EnclaveSession.create(portalContext, attestationProvider);
  console.log(
    `[oxide-tee enclave] generated keys ` +
      `secp256k1Pub=(0x${session.bootAttestation.userData.publicKeyX.toString()}, 0x${session.bootAttestation.userData.publicKeyY.toString()})`,
  );

  const server = startRpcServer(session, { host: '127.0.0.1', port: LISTEN_PORT }, err =>
    console.error('[oxide-tee enclave] socket error:', err),
  );
  server.on('listening', () => {
    console.log(`[oxide-tee enclave] listening on 127.0.0.1:${LISTEN_PORT}`);
  });
  server.on('error', err => {
    console.error('[oxide-tee enclave] server error:', err);
    process.exit(1);
  });
}
