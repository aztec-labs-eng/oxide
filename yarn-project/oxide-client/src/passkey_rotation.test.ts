import type { AuthKeyEntry } from '@oxide/l1-contracts';

import { describe, expect, it } from '@jest/globals';
import type { Address, Hex, PublicClient } from 'viem';

import { findPasskey, passkeyMetadata } from './passkey_rotation.js';

const OWNER: Address = '0x00000000000000000000000000000000000000aa';
const CREDENTIAL_B: Hex = '0xb1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1';
const CREDENTIAL_C: Hex = '0xc1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1';
const WALLET_KEY_B: Hex = '0x0b0b0b';
const WALLET_KEY_C: Hex = '0x0c0c0c0c';
const CREDENTIAL_D: Hex = '0xd1d1d1d1';

const AUTH_KEYS: AuthKeyEntry[] = [
  { key: { qx: '0x01', qy: '0x02' }, metadata: '0x' },
  { key: { qx: '0x03', qy: '0x04' }, metadata: passkeyMetadata(CREDENTIAL_B, WALLET_KEY_B) },
  { key: { qx: '0x05', qy: '0x06' }, metadata: passkeyMetadata(CREDENTIAL_C, WALLET_KEY_C) },
  { key: { qx: '0x07', qy: '0x08' }, metadata: passkeyMetadata(CREDENTIAL_D, '0x') },
];

const publicClient = {
  readContract: ({ address, functionName }: { address: Address; functionName: string }) => {
    if (address !== OWNER || functionName !== 'getAuthKeys') {
      throw new Error(`unexpected read of ${functionName} on ${address}`);
    }
    return Promise.resolve(AUTH_KEYS);
  },
} as unknown as PublicClient;

describe('findPasskey', () => {
  it('finds the auth key that names the credential ID', async () => {
    expect(await findPasskey(publicClient, OWNER, CREDENTIAL_C)).toEqual({
      index: 2n,
      passkey: AUTH_KEYS[2].key,
      encryptedWalletKey: WALLET_KEY_C,
    });
  });

  it('finds an auth key with an empty encrypted wallet key', async () => {
    expect(await findPasskey(publicClient, OWNER, CREDENTIAL_D)).toEqual({
      index: 3n,
      passkey: AUTH_KEYS[3].key,
      encryptedWalletKey: '0x',
    });
  });

  it('returns undefined for a credential ID that no auth key names', async () => {
    expect(await findPasskey(publicClient, OWNER, '0xe1e1e1e1')).toBeUndefined();
  });
});
