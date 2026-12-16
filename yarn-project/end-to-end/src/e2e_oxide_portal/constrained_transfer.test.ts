// Prototype of `transfer_constrained`: the transfer variant that delivers both new notes with constrained delivery.
// The suite checks that recipients and senders discover and spend constrained notes, shows what two transfers on the
// same sequence built on the same state do, and measures the cost of both variants.
//
// Run: (cd yarn-project && yarn workspace @oxide/end-to-end run test:e2e e2e_oxide_portal/constrained_transfer)
// Set CONSTRAINED_TRANSFER_PROVE=1 to also profile both calls with a real Chonk proof (gates per circuit and proving
// time). The suite writes all measurements to bench-out/constrained_transfer.json.
import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import type { TestWallet } from '@aztec-labs/end-to-end/test-wallet/test_wallet.js';
import type { Tx } from '@aztec-labs/stdlib/tx';

import { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';
import { buildSeedCapsule } from '@oxide/oxide-client/capsules.js';
import type * as l2Ops from '@oxide/oxide-client/l2_operations.js';

import { jest } from '@jest/globals';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { Portal } from '../test_utils/portal/portal.js';
import { PortalFactory } from '../test_utils/portal/portal_factory.js';
import { RollupSetup } from '../test_utils/rollup/rollup_setup.js';

const TIMEOUT = 3_600_000;
const PROVE = process.env.CONSTRAINED_TRANSFER_PROVE === '1';
const OUTPUT_PATH = path.resolve(process.env.BENCH_OUTPUT ?? 'bench-out/constrained_transfer.json');

interface TxMeasurement {
  label: string;
  fee: string;
  daGas?: number;
  l2Gas?: number;
  feePerDaGas: string;
  feePerL2Gas: string;
  noteHashes: number;
  nullifiers: number;
  privateLogs: number;
  privateLogFields: number;
  l2ToL1Msgs: number;
}

interface ProfileMeasurement {
  label: string;
  provingMs?: number;
  totalGates: number;
  steps: { functionName: string; gateCount?: number }[];
}

function transferOp(from: AztecAddress, to: AztecAddress, amount: bigint, constrained: boolean): l2Ops.Operation {
  return { kind: 'transfer', from, to, amount, constrainedDelivery: constrained };
}

describe('transfer_constrained', () => {
  let rollupSetup: RollupSetup;
  let factory: PortalFactory;
  let alice: AztecAddress;
  let bob: AztecAddress;
  let carol: AztecAddress;
  const sentTxs = new Map<string, Tx>();
  const measurements: TxMeasurement[] = [];
  const profiles: ProfileMeasurement[] = [];
  const raceOutcomes: Record<string, string[]> = {};

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create({
      accounts: { amount: 3 },
      setupOptions: { aztecProofSubmissionEpochs: 16 },
    });
    factory = new PortalFactory(rollupSetup);
    [alice, bob, carol] = rollupSetup.context.accounts;

    // Keep every tx a wallet sends, to read the gas that its tail kernel reports.
    const { aztecNode } = rollupSetup.context;
    const sendTx = aztecNode.sendTx.bind(aztecNode);
    jest.spyOn(aztecNode, 'sendTx').mockImplementation(async (tx: Tx) => {
      sentTxs.set(tx.getTxHash().toString(), tx);
      return await sendTx(tx);
    });
  }, TIMEOUT);

  afterAll(async () => {
    mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
    writeFileSync(OUTPUT_PATH, JSON.stringify({ measurements, profiles, raceOutcomes }, null, 2));
    await rollupSetup.teardown();
  });

  async function measure(label: string, result: l2Ops.SubmitResult): Promise<TxMeasurement> {
    const { aztecNode } = rollupSetup.context;
    const { receipt } = result;
    const effect = (await aztecNode.getTxEffect(receipt.txHash))!.data;
    const gasUsed = sentTxs.get(receipt.txHash.toString())?.data.gasUsed;
    const block = await aztecNode.getBlock(receipt.blockNumber!);
    const gasFees = block!.header.globalVariables.gasFees;
    const measurement: TxMeasurement = {
      label,
      fee: receipt.transactionFee!.toString(),
      daGas: gasUsed?.daGas,
      l2Gas: gasUsed?.l2Gas,
      feePerDaGas: gasFees.feePerDaGas.toString(),
      feePerL2Gas: gasFees.feePerL2Gas.toString(),
      noteHashes: effect.noteHashes.length,
      nullifiers: effect.nullifiers.length,
      privateLogs: effect.privateLogs.length,
      privateLogFields: effect.privateLogs.reduce((acc, log) => acc + log.emittedLength, 0),
      l2ToL1Msgs: effect.l2ToL1Msgs.length,
    };
    measurements.push(measurement);
    rollupSetup.context.logger.info(`measurement ${JSON.stringify(measurement)}`);
    return measurement;
  }

  describe('discovery and cost', () => {
    let portal: Portal;

    beforeAll(async () => {
      portal = await factory.deployPortal({ mintAmount: 10_000n });
      await portal.depositAndStore(alice, 10_000n);
      // Spends the deposit, so that every measured transfer spends one note and creates a change note.
      await portal.prebuiltOps(transferOp(alice, bob, 100n, false)).submit(alice);
    });

    it(
      'measures transfer and transfer_constrained, and both notes are found and spent',
      async () => {
        const u1 = await measure(
          'transfer',
          await portal.prebuiltOps(transferOp(alice, bob, 100n, false)).submit(alice),
        );
        // The first constrained transfer creates a handshake for (alice, alice) and for (alice, bob).
        const c1 = await measure(
          'transfer_constrained, first on both pairs',
          await portal.prebuiltOps(transferOp(alice, bob, 100n, true)).submit(alice),
        );
        const c2 = await measure(
          'transfer_constrained, steady state',
          await portal.prebuiltOps(transferOp(alice, bob, 100n, true)).submit(alice),
        );
        const u2 = await measure(
          'transfer, again',
          await portal.prebuiltOps(transferOp(alice, bob, 100n, false)).submit(alice),
        );
        const c3 = await measure(
          'transfer_constrained, steady state again',
          await portal.prebuiltOps(transferOp(alice, bob, 100n, true)).submit(alice),
        );

        expect(u1.l2ToL1Msgs).toBe(0);
        expect(c2.l2ToL1Msgs).toBe(0);
        expect(u2).toMatchObject({ noteHashes: u1.noteHashes, nullifiers: u1.nullifiers, daGas: u1.daGas });
        expect(c3).toMatchObject({ noteHashes: c2.noteHashes, nullifiers: c2.nullifiers, daGas: c2.daGas });
        // The steady state adds one sequence nullifier per constrained note.
        expect(c2.nullifiers).toBe(u1.nullifiers + 2);
        expect(c1.nullifiers).toBeGreaterThan(c2.nullifiers);

        // The shared wallet finds the constrained notes of both owners.
        expect(await portal.getPrivateBalance(alice)).toBe(10_000n - 600n);
        expect(await portal.getPrivateBalance(bob)).toBe(600n);

        // A fresh wallet of alice finds her balance from onchain data alone: the constrained change note of c3.
        const freshAlice = await portal.restoreInFreshWallet(alice);
        try {
          const token = OxideTokenContract.at(portal.contract.address, freshAlice);
          expect((await token.methods.balance_of(alice).simulate({ from: alice })).result).toBe(10_000n - 600n);
        } finally {
          await freshAlice.stop();
        }

        // A fresh wallet of bob finds the notes whose tags derive from the (alice, bob) handshake: c1, c2, c3, and u2,
        // because an unconstrained send reuses an existing handshake. The two transfers before c1 used a secret that
        // derives from the two addresses, which a wallet scans only for a registered sender.
        const freshBob = await portal.restoreInFreshWallet(bob);
        try {
          const token = OxideTokenContract.at(portal.contract.address, freshBob);
          expect((await token.methods.balance_of(bob).simulate({ from: bob })).result).toBe(400n);
          await freshBob.registerSender(alice);
          expect((await token.methods.balance_of(bob).simulate({ from: bob })).result).toBe(600n);
        } finally {
          await freshBob.stop();
        }

        // Bob spends all his notes, three of them constrained, in one transfer. 600 needs all 6 notes of 100, so the
        // transfer recurses once.
        const bobSpend = await portal.prebuiltOps(transferOp(bob, alice, 600n, false)).submit(bob);
        expect(bobSpend.tokenOperation.spentNotes).toHaveLength(6);
        expect(await portal.getPrivateBalance(bob)).toBe(0n);

        // Alice spends her largest note, which is the constrained change note of c3 (10_000 - 600).
        const aliceSpend = await portal.prebuiltOps(transferOp(alice, bob, 9_400n, true)).submit(alice);
        expect(aliceSpend.tokenOperation.spentNotes.map(spent => spent.note.amount)).toEqual([9_400n]);
        expect(await portal.getPrivateBalance(alice)).toBe(600n);
        expect(await portal.getPrivateBalance(bob)).toBe(9_400n);
      },
      TIMEOUT,
    );

    it(
      'profiles both calls with a real proof',
      async () => {
        if (!PROVE) {
          return;
        }
        // Alice has one note of 600 from bob, and each profile spends it with change. The handshakes of (alice, alice)
        // and (alice, bob) exist, and (alice, carol) has none. The shared wallet makes fake proofs, so a wallet with
        // the prover enabled profiles the calls. Bob sent the note with an address-derived tag, so the wallet registers
        // bob as a sender.
        const wallet = await portal.restoreInFreshWallet(alice, { proverEnabled: true });
        try {
          await wallet.registerSender(bob);
          const token = OxideTokenContract.at(portal.contract.address, wallet);
          expect((await token.methods.balance_of(alice).simulate({ from: alice })).result).toBe(600n);
          const cases: [string, 'transfer' | 'transfer_constrained', AztecAddress][] = [
            ['transfer', 'transfer', bob],
            ['transfer_constrained, steady state', 'transfer_constrained', bob],
            ['transfer_constrained, new recipient (creates a handshake)', 'transfer_constrained', carol],
          ];
          for (const run of [1, 2]) {
            for (const [label, method, to] of cases) {
              const call = token.methods[method](alice, to, 50n, Array(7).fill(Fr.ZERO), Fr.ZERO).with({
                capsules: [buildSeedCapsule(portal.contract.address)],
              });
              const profile = await call.profile({ from: alice, profileMode: 'full', skipProofGeneration: false });
              const steps = profile.executionSteps.map(({ functionName, gateCount }) => ({ functionName, gateCount }));
              const result: ProfileMeasurement = {
                label: `${label}, run ${run}`,
                provingMs: profile.stats.timings.proving,
                totalGates: steps.reduce((acc, step) => acc + (step.gateCount ?? 0), 0),
                steps,
              };
              profiles.push(result);
              rollupSetup.context.logger.info(`profile ${JSON.stringify(result)}`);
            }
          }
        } finally {
          await wallet.stop();
        }
      },
      TIMEOUT,
    );
  });

  describe('two transfers on one sequence built on the same state', () => {
    let portal: Portal;
    let freshWallet: TestWallet;

    beforeAll(async () => {
      portal = await factory.deployPortal({ mintAmount: 10_000n });
      // Create the handshakes of (alice, alice) and (alice, bob), then empty alice's balance, so that the race spends
      // only the deposits that each wallet knows.
      await portal.depositAndStore(alice, 100n);
      await portal.prebuiltOps(transferOp(alice, bob, 60n, true)).submit(alice);
      await portal.prebuiltOps(transferOp(alice, bob, 40n, true)).submit(alice);
      expect(await portal.getPrivateBalance(alice)).toBe(0n);
      freshWallet = await portal.restoreInFreshWallet(alice);
    });

    afterAll(async () => {
      await freshWallet?.stop();
    });

    /**
     * Gives each wallet its own deposit for alice, then submits one transfer from each wallet at the same time. Each
     * transfer spends its whole deposit, so it creates no change note that the other wallet could also select.
     */
    async function race(constrained: boolean) {
      const shared = await portal.depositFor(alice, 100n);
      const fresh = await portal.depositFor(alice, 100n);
      await rollupSetup.makeInboxMessageConsumable(shared.messageKey);
      await rollupSetup.makeInboxMessageConsumable(fresh.messageKey);
      await portal.store(shared);
      await OxideTokenContract.at(portal.contract.address, freshWallet)
        .methods.store_deposit(new Fr(fresh.messageLeafIndex), fresh.amount, alice, fresh.sharedSecretSalt)
        .simulate({ from: alice });

      const results = await Promise.allSettled([
        portal.submitIn(rollupSetup.context.wallet, alice, [transferOp(alice, bob, 100n, constrained)]),
        portal.submitIn(freshWallet, alice, [transferOp(alice, bob, 100n, constrained)]),
      ]);
      const outcomes = results.map(r => (r.status === 'fulfilled' ? 'included' : `failed: ${String(r.reason)}`));
      raceOutcomes[constrained ? 'transfer_constrained' : 'transfer'] = outcomes;
      for (const [i, r] of results.entries()) {
        if (r.status === 'fulfilled') {
          await measure(`race winner, ${constrained ? 'transfer_constrained' : 'transfer'}, wallet ${i}`, r.value);
        }
      }
      rollupSetup.context.logger.info(`race constrained=${constrained}: ${JSON.stringify(outcomes)}`);
      return results;
    }

    it(
      'includes both transfers when both use transfer',
      async () => {
        const results = await race(false);
        expect(results.map(r => r.status)).toEqual(['fulfilled', 'fulfilled']);
      },
      TIMEOUT,
    );

    it(
      'includes only one transfer when both use transfer_constrained',
      async () => {
        const results = await race(true);
        expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
        const rejected = results.find(r => r.status === 'rejected');
        expect(String(rejected?.reason)).toMatch(/Nullifier conflict/);
      },
      TIMEOUT,
    );
  });
});
