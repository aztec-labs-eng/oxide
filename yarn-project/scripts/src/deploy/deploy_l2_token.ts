import { EthAddress } from '@aztec/aztec.js/addresses';

import { hydrateProcessEnvFor, parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { tokenAddress } from '@oxide/deploy-lib/env.js';
import { getOrCreateAccount, setupContext } from '@oxide/deploy-lib/setup.js';
import { VersionState } from '@oxide/deploy-lib/state.js';
import { TestERC20Abi } from '@oxide/l1-contracts';
import { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';
import { SIPABroadcasterContract } from '@oxide/noir-contracts.js/SIPABroadcaster';

import { runAsScript } from '../lib/entrypoint.js';
import { mirrorOperatorFromSsm } from '../lib/operator_alias.js';
import type { StepOpts } from './cli_args.js';

/**
 * The L2 half of the per-version deploy. Deploys this version's L2 `OxideToken` (bound to the
 * already-deployed L1 portal, mirroring the L1 underlying's name/symbol/decimals) and verifies the
 * portal is bound to it, then deploys the L2 `SIPABroadcaster` the resolver-service
 * broadcasts funded SIPAs through. Every L2 tx here is paid from the sender's own bridged fee-juice
 * balance. The L1 tuple is deployed in forge by the 01-l1 step.
 *
 * Token and SIPABroadcaster are gated independently (`l2-token` / `l2-sipa-broadcaster` in version SSM), so a
 * re-run only deploys what's missing.
 *
 *   --deployment-env dev --version v4 [--force] [--plan]
 *       portal address comes from /oxide/<deployment-env>/versions/v4/portal via hydrate.
 */
export async function run(opts?: StepOpts): Promise<void> {
  const deploymentEnv = opts?.deploymentEnv ?? parseDeploymentEnvFlag(process.argv);
  const version = opts?.version ?? parseStringFlag(process.argv, 'version');
  const force = opts?.force ?? process.argv.includes('--force');
  const plan = opts?.plan ?? process.argv.includes('--plan');

  if (!version) {
    throw new Error(
      `--deployment-env ${deploymentEnv} requires --version <v> (per-version SSM scope, e.g. --version v4).`,
    );
  }
  const state = VersionState.forDeploymentEnv(deploymentEnv, version);

  // Needs the L1 portal from the 01-l1 step. Skipped under --plan: the 01-l1 plan path only
  // simulates and never writes the portal, so an end-to-end dry run of a never-deployed version
  // has none yet.
  if (!plan && !(await state.hasPortal())) {
    throw new Error(`no portal for '${version}' — run the 01-l1 step first.`);
  }

  if (plan) {
    console.log(
      '--plan: would deploy the L2 OxideToken bound to the step-1 portal, run ' +
        'verify the portal is bound to it, and deploy the L2 SIPABroadcaster, then record the addresses. ' +
        'No L2/L1 txs, no SSM writes. (The L2 deploys have no on-chain dry-run; --plan only reports intent.)',
    );
    return;
  }

  // Token and SIPABroadcaster are independently idempotent.
  const needToken = force || !(await state.hasL2Token());
  const needSipaBroadcaster = force || !(await state.getL2SipaBroadcaster());
  if (!needToken && !needSipaBroadcaster) {
    console.log(`L2 token + SIPABroadcaster for '${version}' already deployed. Re-deploy with --force.`);
    return;
  }

  console.log(`--deployment-env ${deploymentEnv}: hydrating version '${version}' config from SSM + Secrets Manager...`);
  const config = await hydrateProcessEnvFor(deploymentEnv, version);
  // Empty string = no pin (track live). Only a non-empty pin arms the drift guard.
  const expectedRollupVersion = config.l2RollupVersion || undefined;

  // `portal: true` only when deploying the token (the binding check needs the portal handle); the
  // SIPABroadcaster deploy needs neither the portal nor the token.
  const ctx = await setupContext({ l1: true, portal: needToken });
  console.log(`L1 sender: ${ctx.l1Client.account.address}`);

  // Every L2 tx here is sent from the version's `operator-<version>` account, which the 02-l2 step's
  // `ensure_l2_account` run pinned in SSM and bridged fee juice to. Mirror it locally first so this
  // step reuses that funded account instead of generating a second one under the same alias.
  const senderAlias = await mirrorOperatorFromSsm(deploymentEnv, version);
  console.log(`Loading L2 ${senderAlias} alias...`);
  const deployer = await getOrCreateAccount(senderAlias, ctx);

  if (needToken) {
    // The L2 token deploy + the portal both bake `rollupVersion` into their domain separator, so a
    // portal bound to a stale rollup can't talk to its own L2 token. Refuse to
    // proceed when a pinned version has drifted from what the live node reports.
    if (expectedRollupVersion !== undefined && String(ctx.info.rollupVersion) !== expectedRollupVersion) {
      throw new Error(
        `Aztec node rollupVersion=${ctx.info.rollupVersion} ≠ pin ${expectedRollupVersion}. ` +
          'Refusing to deploy an L2 token bound to a stale rollup version. Update the version ' +
          'rollup-version pin (or clear it to track live), then re-run.',
      );
    }

    // The L2 token mirrors the L1 underlying's metadata, read from the chain.
    const underlying = tokenAddress();
    const [name, symbol, decimals] = await Promise.all([
      ctx.l1Client.readContract({ address: underlying, abi: TestERC20Abi, functionName: 'name' }),
      ctx.l1Client.readContract({ address: underlying, abi: TestERC20Abi, functionName: 'symbol' }),
      ctx.l1Client.readContract({ address: underlying, abi: TestERC20Abi, functionName: 'decimals' }),
    ]);
    console.log(
      `Deploying L2 OxideTokenContract bound to the L1 portal ` +
        `(metadata ${name}/${symbol}/${decimals} from ${underlying}; real proof, ~10s)...`,
    );
    const portalEthAddress = EthAddress.fromString(ctx.portal.address.toString());
    const { contract: l2Token, receipt } = await OxideTokenContract.deploy(
      ctx.wallet,
      portalEthAddress,
      name,
      symbol,
      decimals,
    ).send({ from: deployer.address });
    console.log(`  L2 OxideTokenContract: ${l2Token.address.toString()} (tx ${receipt.txHash.toString()})`);

    console.log('Verifying the L1 portal is bound to this L2 token...');
    // The portal has no `initialize` any more — it is born bound to its L2 token, so the token
    // address must be known before the 01-l1 step deploys the portal. Until the pipeline
    // precomputes the token address ahead of the L1 deploy (OX-1561), assert the pair matches so a
    // mismatched deploy fails here instead of silently recording a token the portal ignores.
    const boundL2Token = await ctx.portal.getL2Token();
    if (!boundL2Token.equals(l2Token.address)) {
      throw new Error(
        `portal ${ctx.portal.address} is bound to L2 token ${boundL2Token.toString()} but this step deployed ` +
          `${l2Token.address.toString()} — the portal must be deployed with the precomputed token address (OX-1561).`,
      );
    }

    const l2TokenAddress = l2Token.address.toString();
    await state.setL2Token(l2TokenAddress);
    console.log(`Recorded L2 token: ${state.versionParam('l2-token')} = ${l2TokenAddress}`);
  } else {
    console.log('Reusing existing L2 token.');
  }

  if (needSipaBroadcaster) {
    console.log('Deploying L2 SIPABroadcasterContract (real proof, ~10s)...');
    const { contract: sipaBroadcaster, receipt: pubReceipt } = await SIPABroadcasterContract.deploy(ctx.wallet).send({
      from: deployer.address,
    });
    const sipaBroadcasterAddress = sipaBroadcaster.address.toString();
    console.log(`  L2 SIPABroadcasterContract: ${sipaBroadcasterAddress} (tx ${pubReceipt.txHash.toString()})`);
    await state.setL2SipaBroadcaster(sipaBroadcasterAddress);
    console.log(
      `Recorded L2 SIPABroadcaster: ${state.versionParam('l2-sipa-broadcaster')} = ${sipaBroadcasterAddress}`,
    );
  } else {
    console.log('Reusing existing L2 SIPABroadcaster.');
  }
}

runAsScript(import.meta.url, run);
