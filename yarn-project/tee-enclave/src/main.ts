// Enclave application entry point.
//
// This process always listens on plain TCP loopback (default 127.0.0.1:5001). The HTTP front
// end is the standalone proxy in `yarn-project/tee-proxy/`, run alongside this process:
//   - Local dev:  proxy (HTTP :8080) → TCP loopback → this process
//   - Production: proxy (HTTP :8080) → TCP loopback → socat (oxide-tee-vsock-bridge.service)
//                 → VSOCK → this process inside the Nitro enclave
// Node lacks native AF_VSOCK support, so socat handles the VSOCK leg in prod.
//
// All keys live exclusively in this process's memory; on restart they're lost and the operator
// must re-register a fresh signer with the L1 portal.
//
// The bridge context (l1Portal, chainId, l2Bridge, rollupVersion) is read from env at boot.
// In production these env vars are baked into the EIF via Dockerfile ARGs so they end up
// inside PCR0; in local-dev they come straight from `scripts/.env`. The protocol-wide
// constant secret is hardcoded in `@oxide/tee/types.ts` as `BRIDGE_CONSTANT_SECRET`.
import { Barretenberg } from '@aztec/bb.js';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { EthAddress } from '@aztec/stdlib/block';

import type { BridgeContext } from '@oxide/tee/types.js';

import { type AttestationProvider, NsmAttestationProvider, StubAttestationProvider } from './attestation.js';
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

function attestationProviderFromArgs(args: readonly string[]): AttestationProvider {
  if (args.includes('--stub-attestation')) {
    console.warn('[oxide-tee enclave] WARNING: using STUB attestation provider — never deploy this to production');
    return new StubAttestationProvider();
  }
  return new NsmAttestationProvider();
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const bridgeContext = bridgeContextFromEnv();
  console.log(
    `[oxide-tee enclave] bridge: l1Portal=${bridgeContext.l1Portal} l1ChainId=${bridgeContext.l1ChainId} ` +
      `l2Bridge=${bridgeContext.l2Bridge} rollupVersion=${bridgeContext.rollupVersion}`,
  );

  const session = await EnclaveSession.create(bridgeContext, attestationProviderFromArgs(args));
  console.log(`[oxide-tee enclave] generated keys eth=${session.bootAttestation.ethAddress}`);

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

main().catch(err => {
  console.error('[oxide-tee enclave] fatal:', err);
  process.exit(1);
});
