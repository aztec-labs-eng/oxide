import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { L1_TO_L2_MSG_SUBTREE_HEIGHT } from '@aztec/constants';
import { createEthereumChain } from '@aztec/ethereum/chain';
import { InboxContract } from '@aztec/ethereum/contracts';
import { MerkleTreeCalculator, shaMerkleHash } from '@aztec/foundation/trees';

import { OxidePortalEventsAbi, getUser, predictAccountAddressLocally, readResolver } from '@oxide/l1-contracts';
import type { ProcessWithdrawalRequest } from '@oxide/l1-contracts/pool.js';
import { buildProcessRefundUnprocessedDepositRequest } from '@oxide/oxide-client/atlatl/index.js';
import * as l1Ops from '@oxide/oxide-client/l1_operations.js';
import { fetchSipaNoteSecrets, registerSipaBroadcaster } from '@oxide/oxide-client/sipa.js';
import { computeRecipientHash } from '@oxide/oxide-lib/content_hash.js';

import { type Address, type Hex, createPublicClient, http } from 'viem';

import { deriveBootstrapKey } from '../lib/account_keys.js';
import { load as loadAccount } from '../lib/account_store.js';
import { parseStringFlag } from '../lib/aws_env.js';
import * as env from '../lib/env.js';
import { emitRefundL1Operation } from '../lib/l1_operation_payload.js';
import { setupContext } from '../lib/setup.js';
import { driveUntilFreezeWitnessBlock } from '../lib/wait_freeze_archive.js';
import { recipientKeysFor } from './recipient_keys.js';

const SUBTREE_SIZE = 1 << L1_TO_L2_MSG_SUBTREE_HEIGHT;

/**
 * Unprocessed-deposit refund for SIPA (stealth) deposits on an already-frozen portal: recover every deposit
 * swept to `<recipient-alias>` whose L1→L2 message was posted to the inbox but never absorbed within frozen
 * history (its absorption block, if any, lies past the freeze checkpoint). The residual-JSON sibling
 * (`ops:refund-unprocessed-deposit`) replays a file; here the deposit facts are re-derived from chain state
 * like `ops:refund-swept-deposit`: the SIPABroadcaster notes carry each deposit's `message_secret`, and the
 * portal's `Deposit` event (emitted at sweep time) carries the inbox leaf index. The leaf's inbox subtree
 * sibling path is recomputed from the Inbox's `MessageSent` events, and the TEE-signed finalisation +
 * `unprocessed_deposit_refund` Noir proof settle through `OxidePortal.refundUnprocessedDeposit`, returning
 * `amount` to `<l1-recipient>`.
 *
 * No claimed-filter applies: absorption and claims live in erased or pending history the portal ignores; the
 * TEE and circuit judge frozen history and reject anything invalid.
 *
 * `--emit-l1-op <file>` builds the same proofs but, instead of submitting, writes an L1-operation payload
 * (a tipped `Pool.processWithdrawals` batch) for a current-version relayer to execute; `--tip <wei>` is the
 * user-funded processor tip bound into each proof (default 0 — the exit subsidy manager pays the relayer).
 *
 * Usage: ops:refund-unprocessed-swept-deposit <recipient-alias> <l1-recipient> [--emit-l1-op <file>] [--tip <wei>]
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
  const emitPath = parseStringFlag(process.argv, 'emit-l1-op');
  const processorTip = BigInt(parseStringFlag(process.argv, 'tip') ?? '0');
  if (!alias || !l1RecipientStr) {
    throw new Error(
      'Usage: yarn workspace @oxide/scripts ops:refund-unprocessed-swept-deposit <recipient-alias> <l1-recipient> ' +
        '[--emit-l1-op <file>] [--tip <wei>]',
    );
  }
  const l1Recipient = EthAddress.fromString(l1RecipientStr);

  const { accounts, node, wallet, paymentMethod, teeSigner, portal, l2Token, l1Client } = await setupContext({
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

  // refundUnprocessedDeposit resolves the freeze archive, which needs the witness-reference block (freeze
  // checkpoint end + 1); wait for the tip to get there. Post-freeze blocks cannot absorb the leaf into the
  // frozen archive the proof verifies against, so the unprocessed invariant is preserved.
  await driveUntilFreezeWitnessBlock(portal, node, wallet, paymentMethod);

  const recipient = accounts[alias].address;
  const stored = loadAccount(alias);
  const { addressPreimage, masterTaggingSecretKey } = await recipientKeysFor(stored);

  // Same discovery path as ops:refund-swept-deposit: the Registry record names the resolver whose L2
  // account published the SIPA notes; each note's message_secret identifies one deposit.
  const chain = createEthereumChain([env.ethereumHost()], Number(env.requireEnv('L1_CHAIN_ID'))).chainInfo;
  const publicClient = createPublicClient({ chain, transport: http(env.ethereumHost()), ccipRead: false });
  const registry = env.registryAddress();
  const bootstrap = deriveBootstrapKey(stored.secret).address;
  const l1Account = predictAccountAddressLocally(env.accountFactoryAddress(), bootstrap);
  const user = await getUser(publicClient, registry, l1Account);
  if (/^0x0+$/i.test(user.resolver)) {
    throw new Error(`${alias} has no Registry record — it can hold no SIPA deposits.`);
  }

  const sender =
    env.resolverL2Address() ??
    AztecAddress.fromString((await readResolver(publicClient, registry, user.resolver)).l2Address);
  await wallet.registerSender(sender, `resolver:${alias}`).catch(() => {});
  const broadcaster = await registerSipaBroadcaster(node, wallet, env.sipaBroadcasterAddress());
  const secrets = await fetchSipaNoteSecrets(broadcaster, recipient);
  if (secrets.length === 0) {
    throw new Error(`${alias} has no SIPA notes — nothing to refund.`);
  }
  console.log(`${alias}: ${secrets.length} SIPA note(s); scanning portal Deposit events...`);

  // Free-tier RPCs cap `eth_getLogs` ranges, so scan only the last N blocks. The leaf's subtree filled at
  // sweep time, so the same window bounds the MessageSent scan.
  const head = await publicClient.getBlockNumber();
  const lookback = env.logLookbackBlocks();
  const fromBlock = head > lookback ? head - lookback : 0n;

  const { inboxAddress } = (await node.getNodeInfo()).l1ContractAddresses;
  const inbox = new InboxContract(l1Client, inboxAddress);

  let refunded = 0n;
  const requests: ProcessWithdrawalRequest[] = [];
  for (const messageSecret of secrets) {
    const recipientHash = computeRecipientHash(messageSecret, recipient);
    const logs = await publicClient.getContractEvents({
      address: portal.address.toString() as Address,
      abi: OxidePortalEventsAbi,
      eventName: 'Deposit',
      args: { recipientHash: recipientHash.toString() as Hex },
      fromBlock,
      toBlock: 'latest',
    });
    if (logs.length === 0) {
      console.log(
        `  no Deposit event for recipientHash ${recipientHash.toString()} — not swept, or older than the lookback window; skipping.`,
      );
      continue;
    }
    for (const log of logs) {
      const amount = log.args.amount!;
      const leafIndex = log.args.index!;
      const inboxSiblingPath = await buildInboxSiblingPath(inbox, leafIndex, fromBlock);

      console.log(
        `Refunding unprocessed deposit ${amount} (inbox leaf ${leafIndex}) for ${alias} → L1 ${l1Recipient.toString()}`,
      );
      const refundArgs = {
        l1Recipient,
        amount,
        messageSecret,
        l2Recipient: recipient,
        l2RecipientAddressPreimage: addressPreimage,
        l2RecipientMasterTaggingSecretKey: masterTaggingSecretKey,
        messageLeafIndex: leafIndex,
        inboxSiblingPath,
      };
      if (emitPath) {
        requests.push(
          await buildProcessRefundUnprocessedDepositRequest(
            { portal, node, signer: teeSigner, l2Token: l2Token.address },
            { ...refundArgs, processorTip },
          ),
        );
      } else {
        const { txHash } = await l1Ops.refundUnprocessedDeposit(
          { portal, node, signer: teeSigner, l2Token: l2Token.address },
          refundArgs,
          { waitForReceipt: true },
        );
        console.log(`  L1 refundUnprocessedDeposit tx: ${txHash}`);
      }
      refunded += amount;
    }
  }
  if (refunded === 0n) {
    throw new Error(`no unprocessed swept deposit refunded for ${alias}.`);
  }
  if (emitPath) {
    await emitRefundL1Operation(portal, emitPath, requests);
  }
  console.log(`REFUNDED_TOTAL=${refunded}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
