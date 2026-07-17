import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { createEthereumChain } from '@aztec/ethereum/chain';

import { OxidePortalEventsAbi, getUser, predictAccountAddressLocally, readResolver } from '@oxide/l1-contracts';
import type { ProcessWithdrawalRequest } from '@oxide/l1-contracts/pool.js';
import { buildProcessRefundFrozenDepositRequest } from '@oxide/oxide-client/atlatl/index.js';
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

/**
 * Frozen-deposit refund for SIPA (stealth) deposits on an already-frozen portal: recover every deposit
 * swept to `<recipient-alias>` that was absorbed into a proven L2 block but never claimed on L2. The
 * direct-deposit sibling (`ops:refund-frozen-deposit`) replays a residual JSON; here there is none, so
 * the deposit facts are re-derived from chain state: the SIPABroadcaster notes carry each deposit's
 * `message_secret`, and the portal's `Deposit` event (indexed by the recipient hash that secret commits
 * to) carries the message key + inbox leaf index. Each unclaimed deposit gets the TEE-signed
 * finalisation + `frozen_deposit_refund` Noir proof and a `refundFrozenDeposit` submission returning
 * `amount` to `<l1-recipient>`.
 *
 * `--assume-unclaimed` skips the claimed-filter: the simulate runs against the pending chain, so a claim the
 * freeze erased (a claim tx in a block past the freeze checkpoint) makes it reject a deposit that is unclaimed
 * in frozen history — the state the TEE and portal actually judge.
 *
 * `--emit-l1-op <file>` builds the same proofs but, instead of submitting, writes an L1-operation payload
 * (a tipped `Pool.processWithdrawals` batch) for a current-version relayer to execute; `--tip <wei>` is the
 * user-funded processor tip bound into each proof (default 0 — the exit subsidy manager pays the relayer).
 *
 * Usage: ops:refund-swept-deposit <recipient-alias> <l1-recipient> [--assume-unclaimed] [--emit-l1-op <file>] [--tip <wei>]
 */
async function main() {
  const alias = process.argv[2];
  const l1RecipientStr = process.argv[3];
  const assumeUnclaimed = process.argv.includes('--assume-unclaimed');
  const emitPath = parseStringFlag(process.argv, 'emit-l1-op');
  const processorTip = BigInt(parseStringFlag(process.argv, 'tip') ?? '0');
  if (!alias || !l1RecipientStr) {
    throw new Error(
      'Usage: yarn workspace @oxide/scripts ops:refund-swept-deposit <recipient-alias> <l1-recipient> ' +
        '[--assume-unclaimed] [--emit-l1-op <file>] [--tip <wei>]',
    );
  }
  const l1Recipient = EthAddress.fromString(l1RecipientStr);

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
  // checkpoint end + 1); wait for the tip to get there.
  await driveUntilFreezeWitnessBlock(portal, node, wallet, paymentMethod);

  const recipient = accounts[alias].address;
  const stored = loadAccount(alias);
  const { addressPreimage, masterTaggingSecretKey } = await recipientKeysFor(stored);

  // Same discovery path as the lazy-claiming sync: the Registry record (keyed by the account's L1 smart
  // account) names the resolver whose L2 account published the SIPA notes; each note's message_secret
  // identifies one deposit.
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

  // Free-tier RPCs cap `eth_getLogs` ranges, so scan only the last N blocks.
  const head = await publicClient.getBlockNumber();
  const lookback = env.logLookbackBlocks();
  const fromBlock = head > lookback ? head - lookback : 0n;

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
      // A deposit the token rejects as an unclaimed-deposit hint is already claimed (or recorded); the
      // simulate is the same claimed-filter the lazy-claiming sync relies on. It sees pending state, so
      // --assume-unclaimed bypasses it when the claim was erased by the freeze.
      if (!assumeUnclaimed) {
        try {
          await l2Token.methods
            // eslint-disable-next-line camelcase
            .store_unclaimed_deposit(new Fr(leafIndex), amount, recipient, { message_secret: messageSecret })
            .simulate({ from: recipient });
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          console.log(`  skipping deposit (inbox ${leafIndex}): ${reason.split('\n')[0]}`);
          continue;
        }
      }

      console.log(
        `Refunding swept deposit ${amount} (inbox leaf ${leafIndex}) for ${alias} → L1 ${l1Recipient.toString()}`,
      );
      const refundArgs = {
        l1Recipient,
        amount,
        messageSecret,
        l2Recipient: recipient,
        l2RecipientAddressPreimage: addressPreimage,
        l2RecipientMasterTaggingSecretKey: masterTaggingSecretKey,
        messageKey: Fr.fromHexString(log.args.key!),
        messageLeafIndex: leafIndex,
      };
      if (emitPath) {
        requests.push(
          await buildProcessRefundFrozenDepositRequest(
            { portal, node, signer: teeSigner, l2Token: l2Token.address },
            { ...refundArgs, processorTip },
          ),
        );
      } else {
        const { txHash } = await l1Ops.refundFrozenDeposit(
          { portal, node, signer: teeSigner, l2Token: l2Token.address },
          refundArgs,
          { waitForReceipt: true },
        );
        console.log(`  L1 refundFrozenDeposit tx: ${txHash}`);
      }
      refunded += amount;
    }
  }
  if (refunded === 0n) {
    throw new Error(`no unclaimed swept deposit refunded for ${alias}.`);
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
