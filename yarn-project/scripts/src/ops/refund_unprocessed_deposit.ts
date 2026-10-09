import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { InboxContract } from '@aztec/ethereum/contracts';

import { load as loadAccount } from '@oxide/deploy-lib/account_store.js';
import { setupContext } from '@oxide/deploy-lib/setup.js';
import * as l1Ops from '@oxide/oxide-client/l1_operations.js';

import { readFileSync } from 'node:fs';

import { parseExecutorCall } from './executor_call.js';
import { recipientKeysFor } from './recipient_keys.js';

/**
 * Unprocessed-deposit refund on an already-frozen v4 portal: a deposit whose L1->L2 message was posted to
 * the inbox but NEVER pulled into a proven L2 block before the freeze. Reconstructs the deposit message
 * from the residual JSON, recomputes the inbox subtree sibling path, builds the TEE-signed finalisation +
 * `unprocessed_deposit_refund` Noir proof, and submits `OxidePortal.refundUnprocessedDeposit`.
 *
 * Usage: ops:refund-unprocessed-deposit <recipient-alias> <l1-recipient> <residual-json>
 */
async function main() {
  const alias = process.argv[2];
  const l1RecipientStr = process.argv[3];
  const residualFile = process.argv[4];
  if (!alias || !l1RecipientStr || !residualFile) {
    throw new Error(
      'Usage: yarn workspace @oxide/scripts ops:refund-unprocessed-deposit <recipient-alias> <l1-recipient> <residual-json>',
    );
  }
  const l1Recipient = EthAddress.fromString(l1RecipientStr);
  const residual = JSON.parse(readFileSync(residualFile, 'utf8'));

  const { accounts, node, teeSigner, portal, l2Token, l1Client } = await setupContext({
    aliases: [alias],
    tee: true,
    portal: true,
    l2Token: true,
  });

  if (!(await portal.isFrozen())) {
    throw new Error(
      `Portal ${portal.address} is not frozen; the unprocessed-deposit refund is only available after freeze.`,
    );
  }

  const l2Recipient = accounts[alias].address;
  if (AztecAddress.fromStringUnsafe(residual.recipient).toString() !== l2Recipient.toString()) {
    throw new Error(`Residual recipient ${residual.recipient} != loaded ${alias} address ${l2Recipient.toString()}`);
  }
  const recipient = await recipientKeysFor(loadAccount(alias));

  const messageLeafIndex = BigInt(residual.messageLeafIndex);
  const { inboxAddress } = (await node.getNodeInfo()).l1ContractAddresses;
  const inbox = new InboxContract(l1Client, inboxAddress);

  const amount = BigInt(residual.amount);
  console.log(`Refunding unprocessed deposit ${amount} for ${alias} → L1 ${l1Recipient.toString()}`);

  const { txHash } = await l1Ops.refundUnprocessedDeposit(
    { portal, chain: node, signer: teeSigner, l2Token: l2Token.address },
    {
      executorCall: parseExecutorCall(process.argv, l1Recipient),
      amount,
      sharedSecretSalt: Fr.fromString(residual.sharedSecretSalt),
      ...recipient,
      messageLeafIndex,
      l1BlockNumber: BigInt(residual.depositL1Block),
      inbox,
    },
    { waitForReceipt: true },
  );
  console.log(`Done. L1 refundUnprocessedDeposit tx: ${txHash}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
