import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { createEthereumChain } from '@aztec/ethereum/chain';

import * as accountStore from '@oxide/deploy-lib/account_store.js';
import * as env from '@oxide/deploy-lib/env.js';
import type { ScriptContext } from '@oxide/deploy-lib/setup.js';
import {
  SipaIntent,
  encodeDepositIntentData,
  getSipaSweeps,
  getUserRecord,
  hasUserRecord,
  predictAccountAddressLocally,
  predictSIPA,
  readAccountMetadataRegistry,
  readResolverOperator,
  readSIPAImplementation,
} from '@oxide/l1-contracts';
import { fetchSipaNotes, registerSipaBroadcaster } from '@oxide/oxide-client/broadcaster.js';
import { computeRecipientCommitment } from '@oxide/oxide-lib/recipient_commitment.js';
import { deriveRecoveryAddress } from '@oxide/resolver-lib/resolution.js';
import { Secp256k1Point } from '@oxide/resolver-lib/secp256k1_point.js';

import { type Address, type Hex, createPublicClient, http, keccak256 } from 'viem';

import { deriveBootstrapKey, deriveUserKey } from './account_keys.js';

/**
 * Rebuild `alias`'s unspent-deposit capsules from chain state. The wallet's PXE is ephemeral, so the deposit hints
 * the token reads (`balance_of` counts notes + unspent deposits) are gone on every boot. This re-derives them:
 *
 *   1. Read the account's AccountMetadataRegistry record (keyed by its L1 account) to learn its resolver.
 *   2. Register the resolver's L2 publishing account as a note sender so the PXE can discover the SIPA notes.
 *   3. Page the recipient's SIPA notes off the SIPABroadcaster; each carries the deposit's `shared_secret_salt` and
 *      the SIPA's `resweepable` flag.
 *   4. For each note, recompute the SIPA's create2 address and read its `Sweep` events for `(inboxIndex, amount)`.
 *   5. Record each swept-but-unspent deposit via the token's `store_deposit` utility.
 *
 * No-op for an alias with no AccountMetadataRegistry record (it can hold no SIPA deposits). Idempotent: the token rejects
 * deposits already spent or already recorded, which we treat as terminal skips.
 */
export async function syncDeposits(ctx: ScriptContext, alias: string): Promise<void> {
  const { secret, address: recipient } = accountStore.load(alias);

  const l1RpcUrl = env.ethereumHost();
  const chain = createEthereumChain([l1RpcUrl], Number(env.requireEnv('L1_CHAIN_ID'))).chainInfo;
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl), ccipRead: false });
  const registry = await readAccountMetadataRegistry(publicClient, env.nameRegistryAddress());
  const sipaFactory = env.sipaFactoryAddress();

  // The account's L1 address is the deterministic factory deployment of its bootstrap key; the metadata record is
  // keyed by it. A zero resolver operator means no record, so the account holds no SIPA deposits.
  const bootstrap = deriveBootstrapKey(secret).address;
  const l1Account = predictAccountAddressLocally(env.accountFactoryAddress(), bootstrap);
  if (!(await hasUserRecord(publicClient, registry, l1Account))) {
    console.log(`  [sync] ${alias} has no AccountMetadataRegistry record; skipping SIPA discovery.`);
    return;
  }
  const user = await getUserRecord(publicClient, registry, l1Account);
  const resolverOperator = await readResolverOperator(publicClient, registry, user.resolverOperator);

  // The SIPA notes are delivered under the resolver→recipient tag, so the recipient must know the resolver's
  // L2 publishing account to discover them. Overridable by env variable, for the cases where the resolver has moved on.
  const sender = env.resolverL2Address() ?? AztecAddress.fromStringUnsafe(resolverOperator.l2Address);
  await ctx.wallet.registerSender(sender, `resolver:${alias}`).catch(() => {});

  const broadcaster = await registerSipaBroadcaster(ctx.node, ctx.wallet, env.sipaBroadcasterAddress());
  const notes = await fetchSipaNotes(broadcaster, recipient);
  if (notes.length === 0) {
    console.log(`  [sync] ${alias}: no SIPA notes.`);
    return;
  }

  // The recovery address is the recipient's public key tweaked by the message secret — both known here.
  // The key is the local derivation, not the registry record. If the record were changed, e.g. through
  // `AccountMetadataRegistry.updatePublicKey`, the address computed here would be wrong for every SIPA resolved under
  // the new key, and their sweeps would never be found.
  const userKey = deriveUserKey(secret);
  const publicKey = new Secp256k1Point(userKey.publicKey.x, userKey.publicKey.y);
  const rollupVersion = BigInt(env.requireEnv('ROLLUP_VERSION'));

  // Free-tier RPCs cap `eth_getLogs` ranges, so scan each SIPA's Sweep over only the last N blocks.
  const head = await publicClient.getBlockNumber();
  const lookback = env.logLookbackBlocks();
  const sweepFromBlock = head > lookback ? head - lookback : 0n;

  // A received deposit's intent is the recipient commitment alone; the SIPA address commits to its keccak. The
  // implementation is the one the operator's pool is pointed at — the same one the resolution derived against,
  // because a pool's pointer is written once.
  const implementation = await readSIPAImplementation(
    publicClient,
    sipaFactory,
    resolverOperator.oxidePortal,
    SipaIntent.Deposit,
  );
  let recorded = 0;
  for (const note of notes) {
    const recipientCommitment = await computeRecipientCommitment(note.sharedSecretSalt, recipient);
    const recoveryAddress = deriveRecoveryAddress(publicKey, note.sharedSecretSalt);
    const intentHash = keccak256(encodeDepositIntentData(recipientCommitment.toString() as Hex));
    const sipa = await predictSIPA(
      publicClient,
      sipaFactory,
      implementation,
      intentHash,
      recoveryAddress.toString() as Address,
      rollupVersion,
      note.resweepable,
    );

    const sweeps = await getSipaSweeps(publicClient, sipa, sweepFromBlock);
    for (const sweep of sweeps) {
      const inboxIndex = new Fr(sweep.index);
      try {
        await ctx.l2Token.methods
          .store_deposit(inboxIndex, sweep.amount, recipient, note.sharedSecretSalt)
          .simulate({ from: recipient });
        recorded++;
      } catch (err) {
        // Already spent, already recorded, or not yet mirrored into L2 state.
        const reason = err instanceof Error ? err.message : String(err);
        console.log(`  [sync] skipped SIPA ${sipa} (inbox ${sweep.index}): ${reason}`);
      }
    }
  }
  console.log(`  [sync] ${alias}: ${notes.length} SIPA note(s), recorded ${recorded} unspent deposit(s).`);
}
