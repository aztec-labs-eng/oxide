import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';
import { submitAttestedOperation } from '@oxide/oxide-client/attested_operations.js';
import { getUserPayloadHash } from '@oxide/oxide-lib/content_hash.js';

import { jest } from '@jest/globals';

import { PortalFactory } from '../test_utils/portal/portal_factory.js';
import { RollupSetup } from '../test_utils/rollup/rollup_setup.js';

jest.setTimeout(3_600_000);

describe('bounded attested operation', () => {
  let rollup: RollupSetup;
  beforeAll(async () => {
    rollup = await RollupSetup.create({ accounts: { amount: 2 } });
  });
  afterAll(async () => {
    await rollup?.teardown();
  });

  it('proves a signed operation and restores recipient and change from keys', async () => {
    const [alice, bob] = rollup.context.accounts;
    const portal = await new PortalFactory(rollup).deployPortal({ mintAmount: 1_000n });
    await portal.depositAndStore(alice, 1_000n);
    await portal.prebuiltOps({ kind: 'transfer', from: alice, to: bob, amount: 1n }).submit(alice);
    const aliceWallet = await portal.restoreInFreshWallet(alice, { proverEnabled: true });
    try {
      const token = OxideTokenContract.at(portal.contract.address, aliceWallet);
      let signingAttempts = 0;
      const advancingSigner = new Proxy(portal.signer, {
        get(target, property, receiver) {
          if (property === 'signTokenOperation') {
            return async (...args: Parameters<typeof target.signTokenOperation>) => {
              const signed = await target.signTokenOperation(...args);
              signingAttempts++;
              if (signingAttempts === 1) {
                // Advance the real chain after planning and signing, before the hardened call proves.
                await portal.prebuiltOps({ kind: 'transfer', from: bob, to: bob, amount: 1n }).submit(bob);
              }
              return signed;
            };
          }
          const value = Reflect.get(target, property, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      await submitAttestedOperation({ wallet: aliceWallet, chain: rollup.context.aztecNode }, alice, {
        contract: token,
        signer: advancingSigner,
        resolveSpendMetadata: portal.resolveSpendMetadata,
        intent: {
          from: alice,
          to: bob,
          amount: 100n,
          withdraw: false,
          executor: EthAddress.ZERO,
          userPayloadHash: Fr.ZERO,
          proverTip: 0n,
        },
      });
      expect(signingAttempts).toBe(2);
    } finally {
      await aliceWallet.stop();
    }
    const restoredAlice = await portal.restoreInFreshWallet(alice);
    const restoredBob = await portal.restoreInFreshWallet(bob, { proverEnabled: true });
    try {
      const aliceToken = OxideTokenContract.at(portal.contract.address, restoredAlice);
      const bobToken = OxideTokenContract.at(portal.contract.address, restoredBob);
      expect((await aliceToken.methods.hardened_balance_of(alice).simulate({ from: alice })).result).toBe(899n);
      expect((await bobToken.methods.hardened_balance_of(bob).simulate({ from: bob })).result).toBe(100n);
      await submitAttestedOperation({ wallet: restoredBob, chain: rollup.context.aztecNode }, bob, {
        contract: bobToken,
        signer: portal.signer,
        resolveSpendMetadata: portal.resolveSpendMetadata,
        intent: {
          from: bob,
          to: alice,
          amount: 40n,
          withdraw: false,
          executor: EthAddress.ZERO,
          userPayloadHash: Fr.ZERO,
          proverTip: 0n,
        },
      });
      expect((await bobToken.methods.hardened_balance_of(bob).simulate({ from: bob })).result).toBe(60n);
      const recipient = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);
      const before = await portal.getPublicTokenBalance(recipient);
      const result = await submitAttestedOperation({ wallet: restoredBob, chain: rollup.context.aztecNode }, bob, {
        contract: bobToken,
        signer: portal.signer,
        resolveSpendMetadata: portal.resolveSpendMetadata,
        intent: {
          from: bob,
          to: AztecAddress.ZERO,
          amount: 50n,
          withdraw: true,
          executor: recipient,
          userPayloadHash: getUserPayloadHash(Buffer.alloc(0)),
          proverTip: 0n,
        },
        withdrawal: { userPayload: Buffer.alloc(0), recoveryMemo: Buffer.from('attested payout') },
      });
      await rollup.waitForReceiptProven(result.receipt);
      await portal.finalizeRecoveredWithdrawal(bob, result.receipt.txHash);
      expect((await portal.getPublicTokenBalance(recipient)) - before).toBe(50n);
      expect((await bobToken.methods.hardened_balance_of(bob).simulate({ from: bob })).result).toBe(10n);
    } finally {
      await restoredAlice.stop();
      await restoredBob.stop();
    }
  });
});
