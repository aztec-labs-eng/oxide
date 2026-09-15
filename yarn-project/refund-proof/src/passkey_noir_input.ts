// Translates the passkey vocabulary of `@oxide/oxide-lib/passkey.js` into the structured `InputMap` shape that
// `@aztec/noir-noir_js`'s `Noir.execute` expects. Field names (snake_case) and nesting must match the structs in
// `noir-projects/oxide_lib/src/passkey.nr` and `webauthn.nr`. Bytes are decimal strings, like every other `u8`.
import {
  type AccountInstancePreimage,
  type PasskeyPublicKey,
  WEBAUTHN_AUTHENTICATOR_DATA_LEN,
  WEBAUTHN_MAX_CLIENT_DATA_JSON_LEN,
  type WebAuthnAuth,
} from '@oxide/oxide-lib/passkey.js';

/* eslint-disable camelcase */

export function mapPasskeyPublicKey(passkey: PasskeyPublicKey): Record<string, unknown> {
  return {
    x: mapBytes(passkey.x, 32, 'passkey.x'),
    y: mapBytes(passkey.y, 32, 'passkey.y'),
  };
}

export function mapAccountInstancePreimage(instance: AccountInstancePreimage): Record<string, unknown> {
  return {
    contract_class_id: { inner: instance.contractClassId.toString() },
    salt: instance.salt.toString(),
    initialization_hash: instance.initializationHash.toString(),
    deployer: { inner: instance.deployer.toField().toString() },
  };
}

export function mapWebAuthnAuth(auth: WebAuthnAuth): Record<string, unknown> {
  if (auth.clientDataJSON.length > WEBAUTHN_MAX_CLIENT_DATA_JSON_LEN) {
    throw new Error(`clientDataJSON is ${auth.clientDataJSON.length} bytes, max ${WEBAUTHN_MAX_CLIENT_DATA_JSON_LEN}`);
  }
  // The circuit hashes only the first `client_data_json_len` bytes; the rest is zero padding.
  const paddedClientDataJSON = Buffer.concat([
    auth.clientDataJSON,
    Buffer.alloc(WEBAUTHN_MAX_CLIENT_DATA_JSON_LEN - auth.clientDataJSON.length),
  ]);
  return {
    authenticator_data: mapBytes(auth.authenticatorData, WEBAUTHN_AUTHENTICATOR_DATA_LEN, 'authenticatorData'),
    client_data_json: mapBytes(paddedClientDataJSON, WEBAUTHN_MAX_CLIENT_DATA_JSON_LEN, 'clientDataJSON'),
    client_data_json_len: auth.clientDataJSON.length.toString(),
    signature: mapBytes(auth.signature, 64, 'signature'),
  };
}

function mapBytes(bytes: Buffer, expectedLength: number, name: string): string[] {
  if (bytes.length !== expectedLength) {
    throw new Error(`${name} is ${bytes.length} bytes, expected ${expectedLength}`);
  }
  return Array.from(bytes, byte => byte.toString());
}
