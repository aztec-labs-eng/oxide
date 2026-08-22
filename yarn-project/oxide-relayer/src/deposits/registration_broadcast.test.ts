import { EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import type { Tx } from '@aztec/stdlib/tx';

import { type RegistrationSweepPayload, encodeRegistrationSweepPayload } from '@oxide/l1-contracts';
import { packRegistrationPayload } from '@oxide/oxide-lib/registration_broadcast.js';

import { describe, expect, it } from '@jest/globals';

import { extractRegistrationBroadcasts, registrationSipaEventSelector } from './registration_broadcast.js';

const RECIPIENT_COMMITMENT = Fr.random();
const RECOVERY = EthAddress.random();
const POOL = EthAddress.random();
const FEE_STORE = EthAddress.random();

const SWEEP: RegistrationSweepPayload = {
  registrationData: `0x${'ab'.repeat(256)}`,
  consentSig: `0x${'cd'.repeat(65)}`,
  domainAuth: { nonce: 7n, deadline: 111n, signature: `0x${'ef'.repeat(65)}` },
  // Empty fee waiver: a paid registration.
  feeWaiver: { nonce: 0n, deadline: 0n, signature: '0x' },
};

async function fakeValues(sweep: RegistrationSweepPayload = SWEEP, resweepable = true): Promise<Fr[]> {
  const selector = await registrationSipaEventSelector();
  const payload = Buffer.from(encodeRegistrationSweepPayload(sweep).slice(2), 'hex');
  const { bytesLen, fields } = packRegistrationPayload(payload);
  return [
    selector.toField(),
    RECIPIENT_COMMITMENT,
    RECOVERY.toField(),
    POOL.toField(),
    FEE_STORE.toField(),
    new Fr(resweepable ? 1n : 0n),
    new Fr(bytesLen),
    ...fields,
  ];
}

const txWith = (values: Fr[]): Tx => ({ publicFunctionCalldata: [{ values }] }) as unknown as Tx;

describe('extractRegistrationBroadcasts', () => {
  it('recovers the routing fields and the sweep payload from the public call arguments', async () => {
    const selector = await registrationSipaEventSelector();
    const [broadcast] = extractRegistrationBroadcasts(txWith(await fakeValues()), selector);
    expect(broadcast.recipientCommitment.equals(RECIPIENT_COMMITMENT)).toBe(true);
    expect(broadcast.recoveryAddress.equals(RECOVERY)).toBe(true);
    expect(broadcast.depositPool.equals(POOL)).toBe(true);
    expect(broadcast.depositFeeStore.equals(FEE_STORE)).toBe(true);
    expect(broadcast.resweepable).toBe(true);
    expect(broadcast.sweep).toEqual(SWEEP);
  });

  it('decodes a non-resweepable broadcast', async () => {
    const selector = await registrationSipaEventSelector();
    const [broadcast] = extractRegistrationBroadcasts(txWith(await fakeValues(SWEEP, false)), selector);
    expect(broadcast.resweepable).toBe(false);
  });

  it('skips a call of the wrong length', async () => {
    const selector = await registrationSipaEventSelector();
    const values = (await fakeValues()).slice(0, -1);
    expect(extractRegistrationBroadcasts(txWith(values), selector)).toHaveLength(0);
  });

  it('skips a call with a different selector', async () => {
    const selector = await registrationSipaEventSelector();
    const values = await fakeValues();
    values[0] = Fr.random();
    expect(extractRegistrationBroadcasts(txWith(values), selector)).toHaveLength(0);
  });
});
