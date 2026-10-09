import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { createEthereumChain } from '@aztec-labs/ethereum/chain';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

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
  readTableSIPAImplementation,
} from '@oxide/l1-contracts';
import { fetchSipaEvents } from '@oxide/oxide-client/sipa_events.js';
import { computeRecipientCommitment } from '@oxide/oxide-lib/recipient_commitment.js';
import { deriveRecoveryCommitment } from '@oxide/resolver-lib/resolution.js';

import { type Hex, createPublicClient, http, keccak256 } from 'viem';

import { deriveBootstrapKey } from './account_keys.js';

/** Loads token's SIPA events and from that derives info about deposits and stores them. */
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

  // The SIPA events are delivered under the resolver→recipient tag, so the recipient must know the resolver's
  // L2 publishing account to discover them. Overridable by env variable, for the cases where the resolver has moved on.
  const sender = env.resolverL2Address() ?? AztecAddress.fromStringUnsafe(resolverOperator.l2Address);
  await ctx.wallet.registerSender(sender, `resolver:${alias}`).catch(() => {});

  const events = await fetchSipaEvents(ctx.wallet, ctx.l2Token.address, recipient);
  if (events.length === 0) {
    console.log(`  [sync] ${alias}: no SIPA events.`);
    return;
  }

  const rollupVersion = BigInt(env.requireEnv('ROLLUP_VERSION'));

  // Free-tier RPCs cap `eth_getLogs` ranges, so scan each SIPA's Sweep over only the last N blocks.
  const head = await publicClient.getBlockNumber();
  const lookback = env.logLookbackBlocks();
  const sweepFromBlock = head > lookback ? head - lookback : 0n;

  // A received deposit's intent is the recipient commitment alone; the SIPA address commits to its keccak. The
  // implementation is the one the operator's pool is pointed at — the same one the resolution derived against,
  // because a pool's pointer is written once.
  const implementation = await readTableSIPAImplementation(publicClient, sipaFactory, SipaIntent.Deposit);
  const forwardingTable = env.forwardingTableAddress();
  let recorded = 0;
  for (const event of events) {
    const recipientCommitment = await computeRecipientCommitment(event.sharedSecretSalt, recipient);
    // The recovery commitment binds the salt and the locally derived `l1Account`, not registry state.
    const recoveryCommitment = deriveRecoveryCommitment(event.sharedSecretSalt, EthAddress.fromString(l1Account));
    const intentHash = keccak256(encodeDepositIntentData(recipientCommitment.toString() as Hex));
    const sipa = await predictSIPA(
      publicClient,
      sipaFactory,
      implementation,
      forwardingTable,
      intentHash,
      recoveryCommitment.toString() as Hex,
      rollupVersion,
      event.resweepable,
    );

    const sweeps = await getSipaSweeps(publicClient, sipa, sweepFromBlock);
    for (const sweep of sweeps) {
      if (sweep.portal && sweep.portal.toLowerCase() !== ctx.portal.address.toString().toLowerCase()) {
        continue;
      }
      const inboxIndex = new Fr(sweep.index);
      try {
        await ctx.l2Token.methods
          .store_deposit(inboxIndex, sweep.amount, recipient, event.sharedSecretSalt)
          .simulate({ from: recipient });
        recorded++;
      } catch (err) {
        // Already spent, already recorded, or not yet mirrored into L2 state.
        const reason = err instanceof Error ? err.message : String(err);
        console.log(`  [sync] skipped SIPA ${sipa} (inbox ${sweep.index}): ${reason}`);
      }
    }
  }
  console.log(`  [sync] ${alias}: ${events.length} SIPA event(s), recorded ${recorded} unspent deposit(s).`);
}
