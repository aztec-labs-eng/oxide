import type { InitialAccountData } from '@aztec/accounts/testing';
import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { BatchCall, toSimulateOptions } from '@aztec/aztec.js/contracts';
import { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import { getLogger, setup } from '@aztec/end-to-end/fixtures/utils.js';
import type { TestWallet } from '@aztec/end-to-end/test-wallet/test_wallet.js';
import { poseidon2Hash } from '@aztec/foundation/crypto/poseidon';
import type { BlockHash } from '@aztec/stdlib/block';
import { Capsule, type TxHash, type TxReceipt } from '@aztec/stdlib/tx';

import {
  NOTE_SIGNATURE_CAPSULE_SLOT,
  buildSeedCapsule,
  buildStrictModeCapsule,
  buildTeeExitMessageHashesCapsule,
  buildTeeMetadataCapsule,
  buildTeeNotesCapsule,
  buildTeeRequiredNullifiersCapsule,
} from '@oxide/oxide-client/capsules.js';
import { produceAncestorEffectsHints } from '@oxide/oxide-client/index.js';
import * as ops from '@oxide/oxide-client/operations.js';
import { buildSpendMetadata } from '@oxide/oxide-client/spend_metadata.js';
import {
  type SpendMetadata,
  buildTokenOperation,
  collectTokenEffects,
} from '@oxide/oxide-client/token_operations_collector.js';
import { checkAncestorEffectsHints } from '@oxide/tee/index.js';
import { LocalTeeSigner } from '@oxide/tee/signer.js';
import { BridgeContext, type TeeSigner } from '@oxide/tee/types.js';
import { TEEMetadata } from '@oxide/tee/types.js';

import { jest } from '@jest/globals';

import { AssertedTokenContractContract } from '../artifacts/AssertedTokenContract.js';

const TIMEOUT = 300_000;

describe('e2e_asserted_token', () => {
  let contract: AssertedTokenContractContract;
  let wallet: TestWallet;
  let aztecNode: AztecNode;
  let accounts: AztecAddress[];
  let initialFundedAccounts: InitialAccountData[];
  let teardown: () => Promise<void>;
  const logger = getLogger();

  async function buildSpendMetadataFor(owner: AztecAddress, creationTxHash: TxHash): Promise<SpendMetadata> {
    const entry = initialFundedAccounts.find(a => a.address.equals(owner));
    if (!entry) {
      throw new Error(`No initialFundedAccounts entry for owner ${owner}`);
    }
    return buildSpendMetadata({
      secret: entry.secret,
      salt: entry.salt,
      signingKey: entry.signingKey,
      creationTxHash,
    });
  }

  jest.setTimeout(TIMEOUT);

  /**
   * Smoke-tests the ancestor effects proof system: produces hints for the given tx
   * and verifies them against the anchor block.
   */
  async function verifyAncestorEffects(txHash: TxHash, anchorBlockHash: BlockHash) {
    logger.info(`Verifying ancestor effects for tx ${txHash} against anchor block ${anchorBlockHash}`);
    const { effects, hints } = await produceAncestorEffectsHints(aztecNode, txHash, anchorBlockHash);
    await checkAncestorEffectsHints(effects, hints, anchorBlockHash);
    logger.info(`Ancestor effects verification succeeded for tx ${txHash}`);
  }

  function createTeeSigner() {
    // This test never exercises deposits/exits, so the L1 bridge fields are unused
    const bridgeContext: BridgeContext = {
      l1Portal: EthAddress.ZERO,
      l1ChainId: 0n,
      l2Bridge: contract.address,
      rollupVersion: 0n,
      constantSecret: Fr.ZERO,
      constantSecretHash: Fr.ZERO,
    };
    return LocalTeeSigner.random(bridgeContext);
  }

  beforeAll(async () => {
    ({ teardown, wallet, accounts, initialFundedAccounts, aztecNode } = await setup(2));

    ({ contract } = await AssertedTokenContractContract.deploy(wallet, EthAddress.ZERO).send({ from: accounts[0] }));
    logger.info(`AssertedTokenContract deployed at ${contract.address}`);
  }, TIMEOUT);

  afterAll(() => teardown());

  /**
   * Mint isn't a bridge op so it doesn't fit `oxide-client/operations`. Inlined here using
   * the same simulate -> sign -> assemble shape the three bridge ops use, with `signProofMode = true`.
   */
  async function mint(signer: TeeSigner, amount: bigint, owner: AztecAddress): Promise<TxReceipt> {
    logger.info('Minting tokens');

    const seedCapsule = buildSeedCapsule(contract.address);
    const resetCall = contract.methods.reset_note_index();
    const mintSimCall = contract.methods.mint(owner, amount).with({ capsules: [seedCapsule] });

    const simPayload = await new BatchCall(wallet, [resetCall, mintSimCall]).request({});
    const simResult = await wallet.simulateTx(simPayload, toSimulateOptions({ from: owner }));
    const anchorBlockHeader = simResult.publicInputs.constants.anchorBlockHeader;
    const collected = collectTokenEffects(contract.address, simResult.offchainEffects);

    // Mint has no nullified notes.
    const tokenOperation = await buildTokenOperation(aztecNode, anchorBlockHeader, collected, []);

    const { signatures, requiredNullifiers, teeNotes, exitMessageHashes } = await signer.signTokenOperation(
      tokenOperation,
      true,
    );

    const signatureCapsules = await Promise.all(
      tokenOperation.createdNotes.map(async (note, i) => {
        const slot = await poseidon2Hash([NOTE_SIGNATURE_CAPSULE_SLOT, note.randomness]);
        const sig = signatures[i];
        return new Capsule(contract.address, slot, [sig.sLo, sig.sHi, sig.eLo, sig.eHi]);
      }),
    );

    const mintCall = contract.methods
      .mint(owner, amount)
      .with({ capsules: [seedCapsule, buildStrictModeCapsule(contract.address), ...signatureCapsules] });
    const publishDaCall = contract.methods.publish_da().with({
      capsules: [
        buildTeeNotesCapsule(contract.address, teeNotes),
        buildTeeRequiredNullifiersCapsule(contract.address, requiredNullifiers),
        buildTeeMetadataCapsule(
          contract.address,
          new TEEMetadata(signer.publicKey.x, signer.publicKey.y, await tokenOperation.anchorBlockHeader.hash()),
        ),
        buildTeeExitMessageHashesCapsule(contract.address, exitMessageHashes),
      ],
    });

    const { receipt } = await new BatchCall(wallet, [resetCall, mintCall, publishDaCall]).send({ from: owner });
    return receipt;
  }

  async function transfer(signer: TeeSigner, from: AztecAddress, to: AztecAddress, amount: bigint): Promise<TxReceipt> {
    logger.info(`Transferring ${amount} from ${from} to ${to}`);
    const { receipt } = await ops.transfer({ wallet, node: aztecNode, signer, contract }, from, to, amount, nullified =>
      buildSpendMetadataFor(nullified.owner, nullified.creationTxHash),
    );
    return receipt;
  }

  async function balanceOf(owner: AztecAddress): Promise<bigint> {
    return (await contract.methods.balance_of_private(owner).simulate({ from: owner })).result;
  }

  async function assertBalance(address: AztecAddress, expectedBalance: bigint) {
    expect(await balanceOf(address)).toBe(expectedBalance);
  }

  it(
    'mints and transfers funds, verifying note discovery',
    async () => {
      const [alice, bob] = accounts;
      const mintAmount = 100n;
      const transferAmount = 40n;
      const transferBackAmount = 10n;

      // Collect receipts for ancestor effects verification.
      const receipts: TxReceipt[] = [];

      // Create and register the signer.
      const signer = await createTeeSigner();
      await contract.methods
        .add_approved_signer_unchecked(signer.publicKey.x, signer.publicKey.y)
        .send({ from: alice });

      // Initial balances: both zero.
      await assertBalance(alice, 0n);
      await assertBalance(bob, 0n);

      // Mint tokens to Alice.
      const mintReceipt = await mint(signer, mintAmount, alice);
      receipts.push(mintReceipt);
      await assertBalance(alice, mintAmount);
      await assertBalance(bob, 0n);

      // Alice transfers to Bob.
      // This succeeds only if Alice's minted note was discovered by the PXE.
      const transferReceipt = await transfer(signer, alice, bob, transferAmount);
      receipts.push(transferReceipt);
      await assertBalance(alice, mintAmount - transferAmount);
      await assertBalance(bob, transferAmount);

      // Verify the mint tx using the transfer's block as anchor.
      await verifyAncestorEffects(mintReceipt.txHash, transferReceipt.blockHash!);

      // Bob transfers back to Alice.
      // This succeeds only if Bob's transferred note was discovered by the PXE.
      const transferBackReceipt = await transfer(signer, bob, alice, transferBackAmount);
      receipts.push(transferBackReceipt);
      await assertBalance(alice, mintAmount - transferAmount + transferBackAmount);
      await assertBalance(bob, transferAmount - transferBackAmount);

      // Verify the first two txs using the last block as anchor.
      for (const receipt of receipts.slice(0, -1)) {
        await verifyAncestorEffects(receipt.txHash, transferBackReceipt.blockHash!);
      }

      logger.info('All operations succeeded: note discovery and ancestor effects verification working correctly');
    },
    TIMEOUT,
  );
});
