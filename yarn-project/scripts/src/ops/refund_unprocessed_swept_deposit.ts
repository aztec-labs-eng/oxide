import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { L1_TO_L2_MSG_SUBTREE_HEIGHT } from '@aztec/constants';
import { createEthereumChain } from '@aztec/ethereum/chain';
import { InboxContract } from '@aztec/ethereum/contracts';
import { MerkleTreeCalculator, shaMerkleHash } from '@aztec/foundation/trees';

import { load as loadAccount } from '@oxide/deploy-lib/account_store.js';
import * as env from '@oxide/deploy-lib/env.js';
import { setupContext } from '@oxide/deploy-lib/setup.js';
import {
  OxidePortalEventsAbi,
  getUserRecord,
  hasUserRecord,
  predictAccountAddressLocally,
  readAccountMetadataRegistry,
  readResolverOperator,
} from '@oxide/l1-contracts';
import { fetchSipaNotes, registerBroadcaster } from '@oxide/oxide-client/broadcaster.js';
import * as l1Ops from '@oxide/oxide-client/l1_operations.js';
import { computeRecipientCommitment } from '@oxide/oxide-lib/recipient_commitment.js';

import { type Address, type Hex, createPublicClient, http } from 'viem';

import { deriveBootstrapKey } from '../lib/account_keys.js';
import { computeDepositRefundNullifier, portalContextOf } from '../lib/deposit_refund_nullifier.js';
import { parseExecutorCall } from './executor_call.js';
import { recipientKeysFor } from './recipient_keys.js';

const SUBTREE_SIZE = 1 << L1_TO_L2_MSG_SUBTREE_HEIGHT;

/**
 * Unprocessed-deposit refund for SIPA (stealth) deposits on an already-frozen portal: recover every deposit
 * swept to `<recipient-alias>` whose L1→L2 message was posted to the inbox but never absorbed within frozen
 * history (its absorption block, if any, lies past the freeze checkpoint). The residual-JSON sibling
 * (`ops:refund-unprocessed-deposit`) replays a file; here the deposit facts are re-derived from chain state
 * like `ops:refund-swept-deposit`: the Broadcaster notes carry each deposit's shared secret salt, and the
 * portal's `Deposit` event
 * (emitted at sweep time) carries the inbox leaf index. The leaf's inbox subtree
 * sibling path is recomputed from the Inbox's `MessageSent` events, and the TEE-signed finalisation +
 * `unprocessed_deposit_refund` Noir proof settle through `OxidePortal.refundUnprocessedDeposit`, returning
 * `amount` to `<l1-recipient>`.
 *
 * No spent-filter applies: absorption and spends live in erased or pending history the portal ignores; the
 * TEE and circuit judge frozen history and reject anything invalid.
 *
 * Deposits are independent: one that is already refunded on L1 is skipped, and one whose refund fails is reported
 * and stepped over, so a single bad deposit never strands the rest. A run with any failure exits non-zero.
 *
 * Usage: ops:refund-unprocessed-swept-deposit <recipient-alias> <l1-recipient>
 */

/** Sibling path for the leaf's inbox subtree, recomputed from `MessageSent` events (lookback-capped). */
async function buildInboxSiblingPath(inbox: InboxContract, messageLeafIndex: bigint, fromBlock: bigint): Promise<Fr[]> {
  const subtreeIndex = Number(messageLeafIndex % BigInt(SUBTREE_SIZE));
  const checkpointNumber = messageLeafIndex / BigInt(SUBTREE_SIZE) + 1n;

  const logs = await inbox.getContract().getEvents.MessageSent({ checkpointNumber }, { fromBlock, toBlock: 'latest' });
  const leaves = logs
    .sort((a, b) => Number(a.args.index! - b.args.index!))
    .map(log => Fr.fromString(log.args.hash!).toBuffer());

  const calculator = await MerkleTreeCalculator.create(L1_TO_L2_MSG_SUBTREE_HEIGHT, undefined, (l, r) =>
    Promise.resolve(shaMerkleHash(l, r)),
  );
  const tree = await calculator.computeTree(leaves);
  return tree.getSiblingPath(subtreeIndex).map(buf => Fr.fromBuffer(buf));
}

async function main() {
  const alias = process.argv[2];
  const l1RecipientStr = process.argv[3];
  if (!alias || !l1RecipientStr) {
    throw new Error(
      'Usage: yarn workspace @oxide/scripts ops:refund-unprocessed-swept-deposit <recipient-alias> <l1-recipient>',
    );
  }
  const l1Recipient = EthAddress.fromString(l1RecipientStr);

  const { accounts, node, wallet, teeSigner, portal, l2Token, l1Client } = await setupContext({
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

  const recipient = accounts[alias].address;
  const stored = loadAccount(alias);
  const recipientKeys = await recipientKeysFor(stored);
  const masterNullifierHidingKey = recipientKeys.l2RecipientMasterNullifierHidingKey;

  // Same discovery path as ops:refund-swept-deposit: the metadata record names the resolver whose L2
  // account published the SIPA notes; each note's shared secret salt identifies one deposit.
  const chainId = BigInt(env.requireEnv('L1_CHAIN_ID'));
  const chain = createEthereumChain([env.ethereumHost()], Number(chainId)).chainInfo;
  const publicClient = createPublicClient({ chain, transport: http(env.ethereumHost()), ccipRead: false });
  const nameRegistry = env.nameRegistryAddress();
  const registry = await readAccountMetadataRegistry(publicClient, nameRegistry);
  const bootstrap = deriveBootstrapKey(stored.secret).address;
  const l1Account = predictAccountAddressLocally(env.accountFactoryAddress(), bootstrap);
  if (!(await hasUserRecord(publicClient, registry, l1Account))) {
    throw new Error(`${alias} has no AccountMetadataRegistry record — it can hold no SIPA deposits.`);
  }
  const user = await getUserRecord(publicClient, registry, l1Account);
  const resolverOperator = await readResolverOperator(publicClient, registry, user.resolverOperator);

  const sender = env.resolverL2Address() ?? AztecAddress.fromStringUnsafe(resolverOperator.l2Address);
  await wallet.registerSender(sender, `resolver:${alias}`).catch(() => {});
  const broadcaster = await registerBroadcaster(node, wallet, env.broadcasterAddress());
  const notes = await fetchSipaNotes(broadcaster, recipient);
  if (notes.length === 0) {
    throw new Error(`${alias} has no SIPA notes — nothing to refund.`);
  }
  console.log(`${alias}: ${notes.length} SIPA note(s); scanning portal Deposit events...`);

  // Free-tier RPCs cap `eth_getLogs` ranges, so scan only the last N blocks. The leaf's subtree filled at
  // sweep time, so the same window bounds the MessageSent scan.
  const head = await publicClient.getBlockNumber();
  const lookback = env.logLookbackBlocks();
  const fromBlock = head > lookback ? head - lookback : 0n;

  const { inboxAddress } = (await node.getNodeInfo()).l1ContractAddresses;
  const inbox = new InboxContract(l1Client, inboxAddress);

  const portalContext = await portalContextOf(portal);

  let refunded = 0n;
  let alreadyRefunded = 0;
  const failures: string[] = [];
  for (const note of notes) {
    const sharedSecretSalt = note.sharedSecretSalt;
    const recipientCommitment = await computeRecipientCommitment(sharedSecretSalt, recipient);
    const logs = await publicClient.getContractEvents({
      address: portal.address.toString() as Address,
      abi: OxidePortalEventsAbi,
      eventName: 'Deposit',
      args: { recipientCommitment: recipientCommitment.toString() as Hex },
      fromBlock,
      toBlock: 'latest',
    });
    if (logs.length === 0) {
      console.log(
        `  no Deposit event for recipientCommitment ${recipientCommitment.toString()} — not swept, or older than the lookback window; skipping.`,
      );
      continue;
    }
    for (const log of logs) {
      const amount = log.args.amount!;
      const leafIndex = log.args.index!;

      const nullifier = await computeDepositRefundNullifier(portalContext, {
        sharedSecretSalt,
        recipient,
        amount,
        messageLeafIndex: leafIndex,
        masterNullifierHidingKey,
      });
      if (await portal.isRefundNullifierSpent(nullifier)) {
        console.log(`  deposit (inbox leaf ${leafIndex}) is already refunded on L1; skipping.`);
        alreadyRefunded++;
        continue;
      }

      console.log(
        `Refunding unprocessed deposit ${amount} (inbox leaf ${leafIndex}) for ${alias} → L1 ${l1Recipient.toString()}`,
      );
      try {
        const inboxSiblingPath = await buildInboxSiblingPath(inbox, leafIndex, fromBlock);
        const { txHash } = await l1Ops.refundUnprocessedDeposit(
          { portal, chain: node, signer: teeSigner, l2Token: l2Token.address },
          {
            executorCall: parseExecutorCall(process.argv, l1Recipient),
            amount,
            sharedSecretSalt,
            ...recipientKeys,
            messageLeafIndex: leafIndex,
            inboxSiblingPath,
          },
          { waitForReceipt: true },
        );
        console.log(`  L1 refundUnprocessedDeposit tx: ${txHash}`);
        refunded += amount;
      } catch (err) {
        const reason = (err instanceof Error ? err.message : String(err)).split('\n')[0];
        // A receipt-level revert carries no reason string, so re-read the marker: set means a refund landed in the
        // window between the check above and this submission, which is a skip rather than a failure.
        if (await portal.isRefundNullifierSpent(nullifier)) {
          console.log(`  deposit (inbox leaf ${leafIndex}) was refunded concurrently; skipping. (${reason})`);
          alreadyRefunded++;
          continue;
        }
        console.error(`  refund failed for deposit (inbox leaf ${leafIndex}): ${reason}`);
        failures.push(`inbox leaf ${leafIndex}: ${reason}`);
      }
    }
  }
  console.log(`REFUNDED_TOTAL=${refunded}`);
  if (alreadyRefunded > 0) {
    console.log(`ALREADY_REFUNDED=${alreadyRefunded}`);
  }
  if (failures.length > 0) {
    throw new Error(`${failures.length} deposit(s) failed to refund for ${alias}:\n  ${failures.join('\n  ')}`);
  }
  if (refunded === 0n && alreadyRefunded === 0) {
    throw new Error(`no unprocessed swept deposit refunded for ${alias}.`);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
