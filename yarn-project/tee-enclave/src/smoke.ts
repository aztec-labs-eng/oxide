// End-to-end smoke check for the enclave RPC pipe. Brings up an in-process EnclaveSession on
// loopback TCP (kernel-picked port), points a RemoteTeeSigner at it, and asserts getAttestation
// returns user_data binding the keys to the synthetic bridge context.
// Run with: node yarn-project/tee-enclave/dest/smoke.js
import { EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { AztecAddress } from '@aztec/stdlib/aztec-address';

import type { BridgeContext } from '@oxide/tee/types.js';

import * as assert from 'node:assert';
import type { AddressInfo } from 'node:net';

import { StubAttestationProvider, buildAttestationUserData } from './attestation.js';
import { RemoteTeeSigner, TcpTransport } from './remote_signer.js';
import { EnclaveSession, startRpcServer } from './rpc.js';

async function main(): Promise<void> {
  const bridgeContext: BridgeContext = {
    l1Portal: EthAddress.fromString('0x' + '11'.repeat(20)),
    l1ChainId: 31337n,
    l2Bridge: AztecAddress.fromField(new Fr(42n)),
    rollupVersion: 1n,
  };

  const session = await EnclaveSession.create(bridgeContext, new StubAttestationProvider());
  const server = startRpcServer(session, { host: '127.0.0.1', port: 0 });
  await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;

  try {
    const remote = new RemoteTeeSigner(new TcpTransport('127.0.0.1', port));
    const attestation1 = await remote.getAttestation();
    const attestation2 = await remote.getAttestation();

    const expectedUserData = buildAttestationUserData(remote.publicKey, remote.ethAddress, bridgeContext);
    // The stub embeds user_data verbatim after a "STUB-ATTEST" prefix.
    const stubPrefix = Buffer.from('STUB-ATTEST');
    const embeddedUserData = attestation1.attestation.subarray(stubPrefix.length);

    assert.deepStrictEqual(attestation1, attestation2, 'getAttestation() must be idempotent');
    assert.ok(attestation1.attestation.subarray(0, stubPrefix.length).equals(stubPrefix), 'stub prefix');
    assert.ok(embeddedUserData.equals(expectedUserData), 'user_data must match expected hash');

    console.log('smoke: ok');
  } finally {
    server.close();
  }
}

main().catch(err => {
  console.error('smoke FAILED:', err);
  process.exit(1);
});
