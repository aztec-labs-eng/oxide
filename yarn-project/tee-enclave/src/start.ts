// Shared enclave-runtime entry point. Both `@oxide/tee-enclave` (production, NSM provider) and
// `@oxide/tee-local` (dev, synthetic-CA provider) call `startEnclave(provider)` from their thin
// `main.ts` wrappers. The provider is the only thing that varies between flavours; everything
// else (env reading, bridge-context derivation, session creation, RPC server) is shared.
import { Barretenberg } from '@aztec/bb.js';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { EthAddress } from '@aztec/stdlib/block';

import type { AttestationProvider } from '@oxide/oxide-lib/attestation.js';
import type { BridgeContext } from '@oxide/oxide-lib/types.js';

import { EnclaveSession, startRpcServer } from './rpc.js';

// `@aztec/foundation/crypto/poseidon` uses the async `Barretenberg.initSingleton()` on Node,
// and `Barretenberg.new()` calls `initSRSChonk(getDefaultSrsSize())` with a default of 2^20 —
// which lazily downloads the 64 MB BN254 G1 file from crs.aztec-cdn.foundation the first time
// poseidon2Hash runs. Inside the enclave there is no outbound network, so the first sign
// request fails with "TypeError: fetch failed". Force srsSize=1 so the 128-byte minimal G1
// we bake into the image at /app/.bb-crs is sufficient. The grumpkin CRS is loaded full-size
// regardless (~4 MB), already pre-downloaded.
(Barretenberg.prototype as { getDefaultSrsSize: () => number }).getDefaultSrsSize = () => 1;

const LISTEN_PORT = parseInt(process.env.OXIDE_TEE_LISTEN_PORT ?? '5001', 10);

function requireEnv(name: string): string {
  const v = process.env[name];
  if (v === undefined || v === '') {
    throw new Error(`Missing required env var ${name} — see scripts/.env.example`);
  }
  return v;
}

function bridgeContextFromEnv(): BridgeContext {
  return {
    l1Portal: EthAddress.fromString(requireEnv('PORTAL_ADDRESS')),
    l1ChainId: BigInt(requireEnv('L1_CHAIN_ID')),
    l2Bridge: AztecAddress.fromString(requireEnv('L2_TOKEN_ADDRESS')),
    rollupVersion: BigInt(requireEnv('ROLLUP_VERSION')),
  };
}

/**
 * Boot the enclave runtime against the supplied attestation provider. Reads bridge context from
 * env, generates ephemeral keys, fetches the boot attestation, and starts the TCP RPC server on
 * loopback. Resolves once the server is listening; rejects on bind error.
 */
export async function startEnclave(attestationProvider: AttestationProvider): Promise<void> {
  const bridgeContext = bridgeContextFromEnv();
  console.log(
    `[oxide-tee enclave] bridge: l1Portal=${bridgeContext.l1Portal} l1ChainId=${bridgeContext.l1ChainId} ` +
      `l2Bridge=${bridgeContext.l2Bridge} rollupVersion=${bridgeContext.rollupVersion}`,
  );

  const session = await EnclaveSession.create(bridgeContext, attestationProvider);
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
