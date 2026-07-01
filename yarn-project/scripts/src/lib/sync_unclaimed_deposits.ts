import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { createEthereumChain } from '@aztec/ethereum/chain';

import { SIPAAbi, getUser, predictDepositAddress, readResolver } from '@oxide/l1-contracts';
import { fetchSipaNoteSecrets, registerSipaBroadcaster } from '@oxide/oxide-client/sipa.js';
import { computeStealthRecipientHash } from '@oxide/oxide-lib/content_hash.js';
import { deriveRecoveryAddress } from '@oxide/resolver-lib/resolution.js';
import { Secp256k1Point } from '@oxide/resolver-lib/secp256k1_point.js';

import { type Address, type Hex, createPublicClient, getAbiItem, http } from 'viem';

import { deriveStealthKey } from './account_keys.js';
import * as accountStore from './account_store.js';
import * as env from './env.js';
import type { ScriptContext } from './setup.js';

const SWEEP_EVENT = getAbiItem({ abi: SIPAAbi, name: 'Sweep' });

/**
 * Rebuild `alias`'s unclaimed-deposit capsules from chain state. The wallet's PXE is ephemeral, so the
 * lazy-claiming hints the token reads (`balance_of_private` counts notes + unclaimed deposits) are gone
 * on every boot. This re-derives them:
 *
 *   1. Read the account's Registry record (keyed by its L1 account) to learn its resolver.
 *   2. Register the resolver's L2 publishing account as a note sender so the PXE can discover the SIPA notes.
 *   3. Page the recipient's SIPA notes off the SIPABroadcaster; each carries the deposit's `message_secret`.
 *   4. For each note, recompute the SIPA's create2 address and read its `Sweep` events for `(inboxIndex, amount)`.
 *   5. Record each swept-but-unclaimed deposit via the token's `store_unclaimed_deposit` utility.
 *
 * No-op for an alias with no Registry record (it can hold no SIPA deposits). Idempotent: the token rejects
 * deposits already claimed or already recorded, which we treat as terminal skips.
 */
export async function syncUnclaimedDeposits(ctx: ScriptContext, alias: string): Promise<void> {
  const stored = accountStore.loadStored(alias);
  if (!stored.l1Account) {
    console.log(`  [sync] ${alias} has no registered L1 account; skipping SIPA discovery.`);
    return;
  }
  const recipient = AztecAddress.fromString(stored.address);

  const l1RpcUrl = env.ethereumHost();
  const chain = createEthereumChain([l1RpcUrl], Number(env.requireEnv('L1_CHAIN_ID'))).chainInfo;
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl), ccipRead: false });
  const registry = env.registryAddress();

  const user = await getUser(publicClient, registry, stored.l1Account as Address);
  if (/^0x0+$/i.test(user.resolver)) {
    console.log(`  [sync] ${alias} has no resolver in the Registry; skipping.`);
    return;
  }
  const resolver = await readResolver(publicClient, registry, user.resolver);

  // The SIPA notes are delivered under the resolver→recipient tag, so the recipient must know the resolver's
  // L2 publishing account to discover them.
  await ctx.wallet.registerSender(AztecAddress.fromString(resolver.l2Address), `resolver:${alias}`).catch(() => {});

  const broadcaster = await registerSipaBroadcaster(ctx.node, ctx.wallet, env.sipaBroadcasterAddress());
  const secrets = await fetchSipaNoteSecrets(broadcaster, recipient);
  if (secrets.length === 0) {
    console.log(`  [sync] ${alias}: no SIPA notes.`);
    return;
  }

  // The recovery address is the recipient's stealth key tweaked by the message secret — both known here.
  const stealthKey = deriveStealthKey(Fr.fromHexString(stored.secret));
  const stealthPublicKey = new Secp256k1Point(stealthKey.publicKey.x, stealthKey.publicKey.y);
  const rollupVersion = BigInt(env.requireEnv('ROLLUP_VERSION'));

  let recorded = 0;
  for (const messageSecret of secrets) {
    const recipientHash = computeStealthRecipientHash(messageSecret, recipient);
    const recoveryAddress = deriveRecoveryAddress(stealthPublicKey, messageSecret);
    const sipa = await predictDepositAddress(
      publicClient,
      registry,
      recipientHash.toString() as Hex,
      recoveryAddress.toString() as Address,
      rollupVersion,
      resolver.depositPool,
      resolver.depositFeeStore,
    );

    const sweeps = await publicClient.getLogs({ address: sipa, event: SWEEP_EVENT, fromBlock: 'earliest' });
    for (const sweep of sweeps) {
      const inboxIndex = new Fr(sweep.args.index!);
      const amount = sweep.args.amount!;
      try {
        await ctx.l2Token.methods
          // eslint-disable-next-line camelcase
          .store_unclaimed_deposit(inboxIndex, amount, recipient, { message_secret: messageSecret })
          .simulate({ from: recipient });
        recorded++;
      } catch (err) {
        // Already claimed, already recorded, or not yet mirrored into L2 state.
        const reason = err instanceof Error ? err.message : String(err);
        console.log(`  [sync] skipped SIPA ${sipa} (inbox ${sweep.args.index}): ${reason}`);
      }
    }
  }
  console.log(`  [sync] ${alias}: ${secrets.length} SIPA note(s), recorded ${recorded} unclaimed deposit(s).`);
}
