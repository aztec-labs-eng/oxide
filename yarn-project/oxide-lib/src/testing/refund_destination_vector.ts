// A refund destination signed by `TEST_PASSKEY` (see `webauthn_vector.ts`), also pinned in
// `noir-projects/refund_lib/src/refund_destination_signature.nr`.
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import type { WebAuthnAuth } from '../account_address.js';

export const TEST_EXECUTOR = EthAddress.fromString('0x000000000000000000000000000000000000e5ec');
export const TEST_USER_PAYLOAD_HASH = new Fr(0x9a71n);
export const TEST_REFUND_COMMITMENT = Fr.fromString(
  '0x00c238a192a025ad117f821471a6d271cb6f10d6ec5fe7602c4aa49862b35bbf',
);
export const TEST_WEBAUTHN: WebAuthnAuth = {
  authenticatorData: Buffer.from('06cc72c2e66ce5754ea5792ba3919b3e4935e7019a1723e25cabde1134efc6f90500000007', 'hex'),
  clientDataJSON: Buffer.from(
    '{"type":"webauthn.get","challenge":"AMI4oZKgJa0Rf4IUcabScctvENbsX-dgLEqkmGKzW78","origin":"https://stub.passkey.test","crossOrigin":false}',
    'utf8',
  ),
  signature: Buffer.from(
    'eed102fe37f137562505e2ef9f4e83e3c39646f20fe3de69aee13c804563c7834218be0f3791f5a1315eed5b037e81795cccec57c3ba2c3fc1c8f0fbd7b41f02',
    'hex',
  ),
};
