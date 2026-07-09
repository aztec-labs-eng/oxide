import { EthAddress } from '@aztec/aztec.js/addresses';

import { TestERC20Abi } from '@oxide/l1-contracts';
import { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';
import { SIPABroadcasterContract } from '@oxide/noir-contracts.js/SIPABroadcaster';

import { hydrateProcessEnvFor, isAwsEnv, parseEnvFlag, parseStringFlag } from '../lib/aws_env.js';
import { runAsScript } from '../lib/entrypoint.js';
import { tokenAddress } from '../lib/env.js';
import { profileFor } from '../lib/env_profile.js';
import { expectL1Success } from '../lib/l1_tx.js';
import { getOrCreateAccount, setupContext } from '../lib/setup.js';
import { VersionState } from '../lib/state.js';
import type { StepOpts } from './cli_args.js';

/**
 * The L2 half of the per-version deploy. Deploys this version's L2 `OxideToken` (bound to the
 * already-deployed L1 portal, mirroring the L1 underlying's name/symbol/decimals) and runs
 * `portal.initialize(l2Token)`, then deploys the L2 `SIPABroadcaster` the resolver-service
 * broadcasts funded SIPAs through. Fees follow the env profile (sponsored FPC, or the sender's
 * bridged fee-juice balance). The L1 tuple is deployed in forge by the 01-l1 step.
 *
 * Token and SIPABroadcaster are gated independently (`l2-token` / `l2-sipa-broadcaster` in version SSM), so a
 * re-run only deploys what's missing — `portal.initialize` is one-shot, so the token half must not
 * re-run once done.
 *
 *   --env dev --version v4 [--force] [--plan]
 *       portal address comes from /oxide/<env>/versions/v4/portal via hydrate.
 */
export async function run(opts?: StepOpts): Promise<void> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  const version = opts?.version ?? parseStringFlag(process.argv, 'version');
  const force = opts?.force ?? process.argv.includes('--force');
  const plan = opts?.plan ?? process.argv.includes('--plan');

  let expectedRollupVersion: string | undefined;
  let state: VersionState | undefined;
  if (isAwsEnv(env)) {
    if (!version) {
      throw new Error(`--env ${env} requires --version <v> (per-version SSM scope, e.g. --version v4).`);
    }
    state = VersionState.forEnv(env, version);

    // Needs the L1 portal from the 01-l1 step. Skipped under --plan: the 01-l1 plan path only
    // simulates and never writes the portal, so an end-to-end dry run of a never-deployed version
    // has none yet.
    if (!plan && !(await state.hasPortal())) {
      throw new Error(`no portal for '${version}' — run the 01-l1 step first.`);
    }
  } else if (env !== 'local') {
    throw new Error(`deploy_l2_token: unsupported env ${env}`);
  }

  if (plan) {
    console.log(
      '--plan: would deploy the L2 OxideToken bound to the step-1 portal, run ' +
        'portal.initialize(l2Token), and deploy the L2 SIPABroadcaster, then record the addresses. ' +
        'No L2/L1 txs, no SSM writes. (The L2 deploys have no on-chain dry-run; --plan only reports intent.)',
    );
    return;
  }

  // Token and SIPABroadcaster are independently idempotent. `!state` is the local-dev path (always deploy).
  const needToken = !state || force || !(await state.hasL2Token());
  const needSipaBroadcaster = !state || force || !(await state.getL2SipaBroadcaster());
  if (state && !needToken && !needSipaBroadcaster) {
    console.log(`L2 token + SIPABroadcaster for '${version}' already deployed. Re-deploy with --force.`);
    return;
  }

  if (isAwsEnv(env) && version) {
    console.log(`--env ${env}: hydrating version '${version}' config from SSM + Secrets Manager...`);
    const config = await hydrateProcessEnvFor(env, version);
    // Empty string = no pin (track live). Only a non-empty pin arms the drift guard.
    expectedRollupVersion = config.l2RollupVersion || undefined;
  }

  // `portal: true` only when deploying the token (initialize needs the portal handle); the SIPABroadcaster
  // deploy needs neither the portal nor the token.
  const profile = profileFor(env);
  const ctx = await setupContext({ l1: true, portal: needToken, feePayment: profile.feePayment });
  console.log(`L1 sender: ${ctx.l1Client.account.address}`);

  // Fee-juice envs fund exactly one L2 account per version (`operator-<version>`, provisioned by
  // ensure_l2_account earlier in 02-l2) and send every L2 tx from it; sponsored envs keep the
  // long-lived `deployer` alias.
  const senderAlias = profile.feePayment === 'fee-juice' ? `operator-${version}` : 'deployer';
  console.log(`Loading or deploying L2 ${senderAlias} alias...`);
  const deployer = await getOrCreateAccount(senderAlias, ctx.wallet, ctx.paymentMethod);

  if (needToken) {
    // The L2 token deploy + the portal initialize both bake `rollupVersion` into their domain
    // separator, so a portal bound to a stale rollup can't talk to its own L2 token. Refuse to
    // proceed when a pinned version has drifted from what the live node reports.
    if (expectedRollupVersion !== undefined && String(ctx.info.rollupVersion) !== expectedRollupVersion) {
      throw new Error(
        `Aztec node rollupVersion=${ctx.info.rollupVersion} ≠ pin ${expectedRollupVersion}. ` +
          'Refusing to deploy an L2 token bound to a stale rollup version. Update the version ' +
          'rollup-version pin (or clear it to track live), then re-run.',
      );
    }

    // The L2 token mirrors the L1 underlying's metadata (BOLD on prod, TST on test envs), so read it
    // from the chain rather than hardcoding.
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
    ).send({ from: deployer.address, fee: { paymentMethod: ctx.paymentMethod } });
    console.log(`  L2 OxideTokenContract: ${l2Token.address.toString()} (tx ${receipt.txHash.toString()})`);

    console.log('Initializing L1 portal with the L2 token address...');
    // `initialize` is one-shot (reverts `AlreadyInitialized` on a re-run). Assert the receipt so a
    // revert fails the step here rather than silently recording a fresh L2 token against a portal
    // still bound to an earlier one.
    const { txHash: initTxHash } = await expectL1Success(
      'portal.initialize',
      ctx.portal.initialize(l2Token.address.toField(), { waitForReceipt: true }),
    );
    console.log(`  initialize tx: ${initTxHash}`);

    const l2TokenAddress = l2Token.address.toString();
    if (state) {
      await state.setL2Token(l2TokenAddress);
      console.log(`Recorded L2 token: ${state.versionParam('l2-token')} = ${l2TokenAddress}`);
    } else {
      console.log(`L2 token deployed: ${l2TokenAddress}`);
    }
  } else {
    console.log('Reusing existing L2 token.');
  }

  if (needSipaBroadcaster) {
    console.log('Deploying L2 SIPABroadcasterContract (real proof, ~10s)...');
    const { contract: sipaBroadcaster, receipt: pubReceipt } = await SIPABroadcasterContract.deploy(ctx.wallet).send({
      from: deployer.address,
      fee: { paymentMethod: ctx.paymentMethod },
    });
    const sipaBroadcasterAddress = sipaBroadcaster.address.toString();
    console.log(`  L2 SIPABroadcasterContract: ${sipaBroadcasterAddress} (tx ${pubReceipt.txHash.toString()})`);
    if (state) {
      await state.setL2SipaBroadcaster(sipaBroadcasterAddress);
      console.log(
        `Recorded L2 SIPABroadcaster: ${state.versionParam('l2-sipa-broadcaster')} = ${sipaBroadcasterAddress}`,
      );
    } else {
      console.log(`L2 SIPABroadcaster deployed: ${sipaBroadcasterAddress}`);
    }
  } else {
    console.log('Reusing existing L2 SIPABroadcaster.');
  }
}

runAsScript(import.meta.url, run);
