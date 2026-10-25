import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { createEthereumChain } from '@aztec-labs/ethereum/chain';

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
import * as l1Ops from '@oxide/oxide-client/l1_operations.js';
import { signRefundDestinationOf } from '@oxide/oxide-client/sign_refund_destination.js';
import { fetchSipaEvents } from '@oxide/oxide-client/sipa_events.js';
import { computeRecipientCommitment } from '@oxide/oxide-lib/recipient_commitment.js';

import { type Address, type Hex, createPublicClient, http } from 'viem';

import { deriveBootstrapKey } from '../lib/account_keys.js';
import { computeDepositRefundNullifier } from '../lib/deposit_refund_nullifier.js';
import { parseExecutorCall } from './executor_call.js';
import { recipientKeysFor } from './recipient_keys.js';

/**
 * Frozen-deposit refund for SIPA (stealth) deposits on an already-frozen portal: recover every deposit
 * swept to `<recipient-alias>` that was absorbed into a proven L2 block but never spent on L2. The
 * direct-deposit sibling (`ops:refund-frozen-deposit`) replays a residual JSON; here there is none, so
 * the deposit facts are re-derived from chain state: the token contract's SIPA events carry each deposit's
 * `shared_secret_salt`, and the portal's `Deposit` event (indexed by the recipient commitment that secret commits
 * to) carries the message key + inbox leaf index. Each unspent deposit gets the TEE-signed
 * finalisation + `frozen_deposit_refund` Noir proof and a `refundFrozenDeposit` submission returning
 * `amount` to `<l1-recipient>`.
 *
 * `--assume-unclaimed` skips the spent-filter: the simulate runs against the pending chain, so a spend the
 * freeze erased (a spend tx in a block past the freeze checkpoint) makes it reject a deposit that is unspent
 * in frozen history — the state the TEE and portal actually judge.
 *
 * Deposits are independent: one that is already refunded on L1 is skipped, and one whose refund fails is reported
 * and stepped over, so a single bad deposit never strands the rest. A run with any failure exits non-zero.
 *
 * Usage: ops:refund-swept-deposit <recipient-alias> <l1-recipient> [--assume-unclaimed]
 */
async function main() {
  const alias = process.argv[2];
  const l1RecipientStr = process.argv[3];
  const assumeUnclaimed = process.argv.includes('--assume-unclaimed');
  if (!alias || !l1RecipientStr) {
    throw new Error('Usage: yarn workspace @oxide/scripts ops:refund-swept-deposit <recipient-alias> <l1-recipient>');
  }
  const l1Recipient = EthAddress.fromString(l1RecipientStr);

  const { accounts, node, wallet, teeSigner, portal, l2Token } = await setupContext({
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

  const recipient = accounts[alias].address;
  const stored = loadAccount(alias);
  const recipientKeys = await recipientKeysFor(stored);
  const masterNullifierHidingKey = recipientKeys.l2RecipientMasterNullifierHidingKey;

  // Same discovery path as the deposit sync: the metadata record (keyed by the account's L1 smart
  // account) names the resolver whose L2 account published the SIPA events; each event's shared_secret_salt
  // identifies one deposit.
  const chain = createEthereumChain([env.ethereumHost()], Number(env.requireEnv('L1_CHAIN_ID'))).chainInfo;
  const publicClient = createPublicClient({ chain, transport: http(env.ethereumHost()), ccipRead: false });
  const registry = await readAccountMetadataRegistry(publicClient, env.nameRegistryAddress());
  const bootstrap = deriveBootstrapKey(stored.secret).address;
  const l1Account = predictAccountAddressLocally(env.accountFactoryAddress(), bootstrap);
  if (!(await hasUserRecord(publicClient, registry, l1Account))) {
    throw new Error(`${alias} has no AccountMetadataRegistry record — it can hold no SIPA deposits.`);
  }
  const user = await getUserRecord(publicClient, registry, l1Account);

  const sender =
    env.resolverL2Address() ??
    AztecAddress.fromStringUnsafe(
      (await readResolverOperator(publicClient, registry, user.resolverOperator)).l2Address,
    );
  await wallet.registerSender(sender, `resolver:${alias}`).catch(() => {});
  const events = await fetchSipaEvents(wallet, l2Token.address, recipient);
  if (events.length === 0) {
    throw new Error(`${alias} has no SIPA events — nothing to refund.`);
  }
  console.log(`${alias}: ${events.length} SIPA event(s); scanning portal Deposit events...`);

  // Free-tier RPCs cap `eth_getLogs` ranges, so scan only the last N blocks.
  const head = await publicClient.getBlockNumber();
  const lookback = env.logLookbackBlocks();
  const fromBlock = head > lookback ? head - lookback : 0n;

  const portalDomain = await portal.getPortalDomain();
  const executorCall = parseExecutorCall(process.argv, l1Recipient);
  const refundDestinationSignature = await signRefundDestinationOf(recipientKeys.l2Recipient.signer, executorCall);

  let refunded = 0n;
  let alreadyRefunded = 0;
  const failures: string[] = [];
  for (const event of events) {
    const sharedSecretSalt = event.sharedSecretSalt;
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
      // A deposit the token rejects as a deposit hint is already spent (or recorded); the simulate is the same
      // spent-filter the deposit sync relies on. It sees pending state, so --assume-unclaimed bypasses it when the
      // spend was erased by the freeze.
      if (!assumeUnclaimed) {
        try {
          await l2Token.methods
            .store_deposit(new Fr(leafIndex), amount, recipient, sharedSecretSalt)
            .simulate({ from: recipient });
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          console.log(`  skipping deposit (inbox ${leafIndex}): ${reason.split('\n')[0]}`);
          continue;
        }
      }

      const nullifier = await computeDepositRefundNullifier(portalDomain, {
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
        `Refunding swept deposit ${amount} (inbox leaf ${leafIndex}) for ${alias} → L1 ${l1Recipient.toString()}`,
      );
      try {
        const { txHash } = await l1Ops.refundFrozenDeposit(
          { portal, chain: node, signer: teeSigner, l2Token: l2Token.address },
          {
            executorCall,
            amount,
            sharedSecretSalt,
            ...recipientKeys,
            messageKey: Fr.fromHexString(log.args.key!),
            messageLeafIndex: leafIndex,
            refundDestinationSignature,
          },
          { waitForReceipt: true },
        );
        console.log(`  L1 refundFrozenDeposit tx: ${txHash}`);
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
    throw new Error(`no unspent swept deposit refunded for ${alias}.`);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
