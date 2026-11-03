import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';

import type { AuthKeyEntry, UserRecordArg } from '@oxide/l1-contracts';

import { describe, expect, it, jest } from '@jest/globals';
import type { Address, Hex, PublicClient } from 'viem';

import { buildAddPasskeySipa, findPasskey, passkeyMetadata } from './add_passkey.js';

const OWNER: Address = '0x00000000000000000000000000000000000000aa';
const CREDENTIAL_B: Hex = '0xb1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1';
const CREDENTIAL_C: Hex = '0xc1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1';
const WALLET_KEY_B: Hex = '0x0b0b0b';
const WALLET_KEY_C: Hex = '0x0c0c0c0c';
const CREDENTIAL_D: Hex = '0xd1d1d1d1';
const SIPA_FACTORY: Address = '0x00000000000000000000000000000000000000f1';
const IMPLEMENTATION: Address = '0x00000000000000000000000000000000000000f2';
const NAME_PORTAL: Address = '0x00000000000000000000000000000000000000f5';
const METADATA_REGISTRY: Address = '0x00000000000000000000000000000000000000f6';
// The SIPA and the user operation hash of `buildFixedAddition`.
const SIPA: Address = '0xbaf6ff3C078BE0F88c287dAb3fE933a7cFcC521B';
const USER_OP_HASH: Hex = '0x0b153e778344bb213b7b7db024e47e1e7dd92d5cb4788ff064a5f5da030eac39';

const AUTH_KEYS: AuthKeyEntry[] = [
  { key: { qx: '0x01', qy: '0x02' }, metadata: '0x' },
  { key: { qx: '0x03', qy: '0x04' }, metadata: passkeyMetadata(CREDENTIAL_B, WALLET_KEY_B) },
  { key: { qx: '0x05', qy: '0x06' }, metadata: passkeyMetadata(CREDENTIAL_C, WALLET_KEY_C) },
  { key: { qx: '0x07', qy: '0x08' }, metadata: passkeyMetadata(CREDENTIAL_D, '0x') },
];

const publicClient = {
  chain: { id: 31337 },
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

describe('buildAddPasskeySipa', () => {
  const args = {
    sipaFactory: OWNER,
    implementation: OWNER,
    forwardingTable: OWNER,
    metadataRegistry: OWNER,
    namePortal: OWNER,
    rollupVersion: 1n,
    owner: OWNER,
    record: { rollupVersion: 1n } as UserRecordArg,
    recipient: AztecAddress.fromBigIntUnsafe(1n),
    add: { passkey: AUTH_KEYS[1].key, credentialId: CREDENTIAL_B, encryptedWalletKey: WALLET_KEY_B },
  };

  it('rejects a record of another rollup version', async () => {
    await expect(
      buildAddPasskeySipa(publicClient, { ...args, record: { rollupVersion: 2n } as UserRecordArg }),
    ).rejects.toThrow('The record names rollup version 2, but the passkey addition names 1');
  });

  it('rejects a zero recipient', async () => {
    await expect(buildAddPasskeySipa(publicClient, { ...args, recipient: AztecAddress.ZERO })).rejects.toThrow(
      'A passkey addition needs a recipient that is not zero',
    );
  });

  it('computes the SIPA address and the user operation hash of the passkey addition', async () => {
    const { sipa, userOpHash } = await buildFixedAddition(factoryClient());

    expect(sipa).toBe(SIPA);
    expect(userOpHash).toBe(USER_OP_HASH);
  });

  it('rejects a SIPA that the factory does not predict', async () => {
    const other: Address = '0x00000000000000000000000000000000000000e1';
    await expect(buildFixedAddition(factoryClient(() => Promise.resolve(other)))).rejects.toThrow(
      `The SIPA factory ${SIPA_FACTORY} predicts ${other}, not the SIPA ${SIPA}`,
    );
  });

  it('rejects a name portal that the SIPA implementation does not notify', async () => {
    const other: Address = '0x00000000000000000000000000000000000000e2';
    await expect(buildFixedAddition(factoryClient(), { namePortal: other })).rejects.toThrow(
      `The AddPasskey SIPA ${IMPLEMENTATION} notifies the name portal ${NAME_PORTAL}, not ${other}`,
    );
  });

  it('rejects a metadata registry that is not the current one', async () => {
    const other: Address = '0x00000000000000000000000000000000000000e3';
    await expect(buildFixedAddition(factoryClient(), { metadataRegistry: other })).rejects.toThrow(
      `The current metadata registry is ${METADATA_REGISTRY}, not ${other}`,
    );
  });

  it('rejects a factory that does not answer', async () => {
    await expect(
      buildFixedAddition(factoryClient(() => Promise.reject(new Error('execution reverted')))),
    ).rejects.toThrow(`The SIPA factory ${SIPA_FACTORY} did not confirm the SIPA ${SIPA}`);
  });

  it('rejects a client without a configured chain', async () => {
    await expect(buildAddPasskeySipa({ ...publicClient, chain: undefined } as PublicClient, args)).rejects.toThrow(
      'The public client needs a configured chain',
    );
  });
});

/** A client of a chain that holds the SIPA implementation, and whose SIPA factory answers with `predictSIPA`. */
function factoryClient(predictSIPA: () => Promise<unknown> = () => Promise.resolve(SIPA)): PublicClient {
  const reads: Record<string, () => Promise<unknown>> = {
    getNonce: () => Promise.resolve(3n),
    NAME_REGISTRY: () => Promise.resolve('0x00000000000000000000000000000000000000f4'),
    NAME_PORTAL: () => Promise.resolve(NAME_PORTAL),
    accountMetadataRegistry: () => Promise.resolve(METADATA_REGISTRY),
    predictSIPA,
  };
  return {
    chain: { id: 31337 },
    readContract: ({ functionName }: { functionName: string }) => reads[functionName](),
  } as unknown as PublicClient;
}

/** A passkey addition with fixed inputs. The shared secret salt is random, so a fixed one pins the SIPA. */
async function buildFixedAddition(
  publicClient: PublicClient,
  overrides: Partial<Parameters<typeof buildAddPasskeySipa>[1]> = {},
) {
  jest.spyOn(Fr, 'random').mockReturnValue(new Fr(5n));
  try {
    return await buildAddPasskeySipa(publicClient, {
      sipaFactory: SIPA_FACTORY,
      implementation: IMPLEMENTATION,
      forwardingTable: '0x00000000000000000000000000000000000000f3',
      metadataRegistry: METADATA_REGISTRY,
      namePortal: NAME_PORTAL,
      rollupVersion: 1n,
      owner: OWNER,
      record: {
        l2Address: `0x${'12'.repeat(32)}`,
        rollupVersion: 1n,
        publicKey: { x: 1n, y: 2n },
        resolverOperator: '0x00000000000000000000000000000000000000ff',
      },
      recipient: AztecAddress.fromBigIntUnsafe(1n),
      add: {
        passkey: { qx: `0x${'03'.repeat(32)}`, qy: `0x${'04'.repeat(32)}` },
        credentialId: CREDENTIAL_B,
        encryptedWalletKey: WALLET_KEY_B,
      },
      ...overrides,
    });
  } finally {
    jest.restoreAllMocks();
  }
}
