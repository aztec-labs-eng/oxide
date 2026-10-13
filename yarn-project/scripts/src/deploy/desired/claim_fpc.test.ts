import { describe, expect, it } from '@jest/globals';

import { deriveClaimFpcAddress } from './claim_fpc.js';

/** The ClaimFPC counterfactuals for the three networks. The wallet team derives its pins (`CLAIM_FPC_ADDRESS_PINS`)
 *  from the real artifact via `getContractInstanceFromInstantiationParams`. The class id is the `claim_fpc`
 *  contract class all three were minted against; a toolchain bump moves it and every address below.
 *
 *  The wallet pins use the V2 contract address domain separator, and this derivation reproduced them exactly.
 *  aztec 6.0.0-nightly.20261013 replaces it with V3 (AztecProtocol/aztec-packages#25521), which moves every
 *  address. The addresses below are the V3 addresses of the same class id, salts and password hashes. */
const CLASS_ID = '0x302eef07488415309a38be86695bc85293867d69deff4182c8dc9e49da8f5a69';
const SALT_V3 = '0x0000000000000000000000000000000000000000636c61696d5f6670635f7633';
const SALT_V4 = '0x0000000000000000000000000000000000000000636c61696d5f6670635f7634';

const CLAIM_FPC_PINS = [
  {
    network: 'sandbox',
    salt: SALT_V3,
    passwordHash: '0x228c6e38025dec30f8a4bf6971f00e3b50ba6a604cca1dfcdeb8cb18ae2e4701',
    address: '0x2d01628220c0ccf4e9d40d785da38120782f26ff9c6480e10da75471a1ac9d15',
  },
  {
    network: 'testnet',
    salt: SALT_V4,
    passwordHash: '0x1114f3631e1b6c488135cdb276c329a31736cd74a1755352346fddcc5185253c',
    address: '0x2c84214ac712ae8e1fa537e132cced3969875b85b79ce6eac41b4bb91cc4af74',
  },
  {
    network: 'mainnet',
    salt: SALT_V3,
    passwordHash: '0x1114f3631e1b6c488135cdb276c329a31736cd74a1755352346fddcc5185253c',
    address: '0x2a889ccccd40cef616df3d9f6e4f376ace3d17bb8e57722c29aa95311db9fa15',
  },
];

const inputs = { classId: '0x1111', passwordHash: '0x2222', salt: '0x05' };

describe('deriveClaimFpcAddress', () => {
  it('is deterministic and moves with the salt', async () => {
    const a = await deriveClaimFpcAddress(inputs);
    expect(a).toBe(await deriveClaimFpcAddress(inputs));
    expect(a).toMatch(/^0x[0-9a-f]{64}$/);
    expect(a).not.toBe(await deriveClaimFpcAddress({ ...inputs, salt: '0x06' }));
  });

  it('moves with the class id and the password hash', async () => {
    const a = await deriveClaimFpcAddress(inputs);
    expect(a).not.toBe(await deriveClaimFpcAddress({ ...inputs, classId: '0x1112' }));
    expect(a).not.toBe(await deriveClaimFpcAddress({ ...inputs, passwordHash: '0x2223' }));
  });

  // Our hand-built constructor ABI must agree with their artifact-driven derivation, or the funder deposits
  // to an address they will never deploy at. Immutable both sides, so this is the only place to catch it.
  it.each(CLAIM_FPC_PINS)('reproduces the $network counterfactual', async pin => {
    expect(await deriveClaimFpcAddress({ classId: CLASS_ID, passwordHash: pin.passwordHash, salt: pin.salt })).toBe(
      pin.address,
    );
  });
});
