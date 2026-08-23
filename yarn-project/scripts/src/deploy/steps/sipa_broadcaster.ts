import { createAztecNodeClient } from '@aztec/aztec.js/node';

import { hydrateProcessEnvForResolver, parseEnvFlag } from '@oxide/deploy-lib/env.js';
import { resolverLedger } from '@oxide/deploy-lib/ledger.js';
import type { Precondition } from '@oxide/deploy-lib/preconditions.js';
import { ResolverState } from '@oxide/deploy-lib/resolver_state.js';
import { getOrCreateAccount, setupContext } from '@oxide/deploy-lib/setup.js';
import { SIPABroadcasterContract } from '@oxide/noir-contracts.js/SIPABroadcaster';

import { runAsScript } from '../../lib/entrypoint.js';
import { mirrorL2AccountFromStore } from '../../lib/operator_alias.js';
import type { StepOpts } from '../cli_args.js';
import { ensureL2AccountIn } from '../ensure_l2_account.js';

/**
 * The env's L2 `SIPABroadcaster`: resolver-service publishes funded-SIPA notes through it, oxide-relayer pages
 * its logs to discover deposits and L1 operations, and clients read their notes back to re-derive a SIPA.
 *
 * It belongs to the resolver rather than the protocol because no protocol contract references it — not the L2
 * token, not the portal, not the Pool — and the smoke test never touches it. It is delivery machinery.
 *
 * It is also not per-release. The contract takes no constructor arguments and stores no addresses: the deposit
 * pool and fee store travel as arguments on every `broadcast_sipa` call, and the relayer already discriminates
 * on them, so one broadcaster serves every version on a rollup. What it cannot survive is the rollup being
 * replaced, so the ledger keys the task on the rollup version and on nothing else.
 */
export async function run(opts?: StepOpts): Promise<void> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  const force = opts?.force ?? process.argv.includes('--force');
  const plan = opts?.plan ?? process.argv.includes('--plan');
  const state = ResolverState.forEnv(env);
  const ledger = resolverLedger(state);

  const [nodeUrl, recorded] = await Promise.all([state.aztecNodeUrl(), state.getSipaBroadcaster()]);
  // Read the rollup from the node, not from SSM: this step's whole correctness is the rollup identity, and no
  // earlier node records it env-wide.
  const { rollupVersion } = await createAztecNodeClient(nodeUrl).getNodeInfo();
  const inputs = { rollupVersion: String(rollupVersion) };

  if (!(await ledger.pending('deploy-sipa-broadcaster', inputs, { force }))) {
    console.log(`SIPABroadcaster ${recorded} already deployed on rollup ${rollupVersion}. Re-deploy with --force.`);
    return;
  }

  if (plan) {
    console.log(
      `--plan: would provision the env's L2 broadcaster account and deploy a SIPABroadcaster on rollup ` +
        `${rollupVersion}${recorded ? ` (replacing ${recorded}, deployed against an earlier rollup)` : ''}. ` +
        'No L2 txs, no SSM writes.',
    );
    return;
  }

  await hydrateProcessEnvForResolver(state);

  // The env's own L2 account, so this node needs no version to pay with. Provisioning bridges fee juice, so it
  // runs before the context that spends it.
  const account = await ensureL2AccountIn(state, 'broadcaster', ALIAS);
  console.log(`Broadcaster L2 account: ${account.address}`);

  const claim = await ledger.claim('deploy-sipa-broadcaster', inputs, { force });
  if (!claim) {
    console.log('deploy-sipa-broadcaster: already complete for this rollup — skipping.');
    return;
  }

  await mirrorL2AccountFromStore(state, 'broadcaster', ALIAS);
  const ctx = await setupContext({ aliases: [ALIAS] });
  const deployer = await getOrCreateAccount(ALIAS, ctx);

  console.log(`Deploying L2 SIPABroadcasterContract on rollup ${rollupVersion} (real proof, ~10s)...`);
  const { contract, receipt } = await SIPABroadcasterContract.deploy(ctx.wallet).send({ from: deployer.address });
  const address = contract.address.toString();
  console.log(`  L2 SIPABroadcasterContract: ${address} (tx ${receipt.txHash.toString()})`);

  await state.setSipaBroadcaster(address);
  await claim.complete({ sipaBroadcaster: address, rollupVersion: inputs.rollupVersion });
  console.log(`Recorded the env SIPABroadcaster: ${address}`);
}

/** The alias the account is mirrored under; env-scoped, so it carries no version. */
const ALIAS = 'broadcaster';

/** The node URL is the only input, and no other node produces it — an operator supplies it once. */
export function preconditions(opts: StepOpts): Precondition[] {
  const state = ResolverState.forEnv(opts.env);
  return [
    {
      name: 'aztec-node-url',
      producedBy: 'resolver:seed',
      check: async () =>
        (await state.getAztecNodeUrl())
          ? undefined
          : `no Aztec node for '${opts.env}' — oxide resolver seed --env ${opts.env} --aztec-node-url <url>`,
    },
  ];
}

runAsScript(import.meta.url, run);
