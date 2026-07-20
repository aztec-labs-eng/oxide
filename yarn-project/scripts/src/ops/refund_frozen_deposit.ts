import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';

import * as l1Ops from '@oxide/oxide-client/l1_operations.js';

import { readFileSync } from 'node:fs';

import { load as loadAccount } from '../lib/account_store.js';
import { setupContext } from '../lib/setup.js';
import { driveUntilFreezeWitnessBlock } from '../lib/wait_freeze_archive.js';
import { recipientKeysFor } from './recipient_keys.js';

/**
 * Frozen-deposit refund on an already-frozen v4 portal: a deposit whose L1->L2 message WAS absorbed into a
 * proven L2 block before the freeze but was never claimed on L2. Reconstructs the deposit message from the
 * residual JSON `ops:deposit-only` recorded, builds the TEE-signed finalisation + `frozen_deposit_refund`
 * Noir proof, and submits `OxidePortal.refundFrozenDeposit` to return `amount` to `<l1-recipient>`.
 *
 * Usage: ops:refund-frozen-deposit <recipient-alias> <l1-recipient> <residual-json>
 */
async function main() {
  const alias = process.argv[2];
  const l1RecipientStr = process.argv[3];
  const residualFile = process.argv[4];
  if (!alias || !l1RecipientStr || !residualFile) {
    throw new Error(
      'Usage: yarn workspace @oxide/scripts ops:refund-frozen-deposit <recipient-alias> <l1-recipient> <residual-json>',
    );
  }
  const l1Recipient = EthAddress.fromString(l1RecipientStr);
  const residual = JSON.parse(readFileSync(residualFile, 'utf8'));

  const { accounts, node, wallet, paymentMethod, teeSigner, portal, l2Token } = await setupContext({
    aliases: [alias],
    tee: true,
    portal: true,
    l2Token: true,
  });

  if (!(await portal.isFrozen())) {
    throw new Error(
      `Portal ${portal.address} is not frozen; the frozen-deposit refund is only available after freeze.`,
    );
  }

  // refundFrozenDeposit resolves the freeze archive, which needs the witness-reference block (freeze
  // checkpoint end + 1). Right after the freeze the L2 tip can still sit at the freeze checkpoint, so
  // wait for the tip to reach that block + 2, self-driving filler blocks if needed.
  await driveUntilFreezeWitnessBlock(portal, node, wallet, paymentMethod);

  const l2Recipient = accounts[alias].address;
  if (AztecAddress.fromStringUnsafe(residual.recipient).toString() !== l2Recipient.toString()) {
    throw new Error(`Residual recipient ${residual.recipient} != loaded ${alias} address ${l2Recipient.toString()}`);
  }
  const stored = loadAccount(alias);
  const { addressPreimage, masterTaggingSecretKey, masterNullifierHidingKey } = await recipientKeysFor(stored);

  const amount = BigInt(residual.amount);
  console.log(`Refunding frozen deposit ${amount} for ${alias} → L1 ${l1Recipient.toString()}`);

  const { txHash } = await l1Ops.refundFrozenDeposit(
    { portal, node, signer: teeSigner, l2Token: l2Token.address },
    {
      l1Recipient,
      amount,
      sharedSecretSalt: Fr.fromString(residual.sharedSecretSalt),
      l2Recipient,
      l2RecipientAddressPreimage: addressPreimage,
      l2RecipientMasterTaggingSecretKey: masterTaggingSecretKey,
      l2RecipientMasterNullifierHidingKey: masterNullifierHidingKey,
      messageKey: Fr.fromString(residual.messageKey),
      messageLeafIndex: BigInt(residual.messageLeafIndex),
    },
    { waitForReceipt: true },
  );
  console.log(`Done. L1 refundFrozenDeposit tx: ${txHash}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
