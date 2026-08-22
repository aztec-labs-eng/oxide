import { EthAddress } from '@aztec/aztec.js/addresses';
import { createAztecNodeClient } from '@aztec/aztec.js/node';

import { tokenAddress } from '@oxide/deploy-lib/config.js';
import { deployerAddress } from '@oxide/deploy-lib/deployer_account.js';
import { hydrateProcessEnvFor, parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import { feeJuiceBridgeAmount } from '@oxide/deploy-lib/fee_juice.js';
import { erc20Balance } from '@oxide/deploy-lib/funding.js';
import { expectL1Success } from '@oxide/deploy-lib/l1_tx.js';
import { Ledger } from '@oxide/deploy-lib/ledger.js';
import type { Precondition } from '@oxide/deploy-lib/preconditions.js';
import { getOrCreateAccount, setupContext } from '@oxide/deploy-lib/setup.js';
import { VersionState } from '@oxide/deploy-lib/state.js';
import { TestERC20Abi } from '@oxide/l1-contracts';
import { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';
import { SIPABroadcasterContract } from '@oxide/noir-contracts.js/SIPABroadcaster';

import { runAsScript } from '../../lib/entrypoint.js';
import { mirrorOperatorFromSsm } from '../../lib/operator_alias.js';
import type { StepOpts } from '../cli_args.js';
import { resolveAztecDeployment } from '../resolve_aztec_deployment.js';

/**
 * The L2 half of the per-version deploy. Deploys this version's L2 `OxideToken` (bound to the
 * already-deployed L1 portal, mirroring the L1 underlying's name/symbol/decimals) and runs
 * `portal.initialize(l2Token)`, then deploys the L2 `SIPABroadcaster` the resolver-service
 * broadcasts funded SIPAs through. Every L2 tx here is paid from the sender's own bridged fee-juice
 * balance. The L1 tuple is deployed in forge by the portal-contracts step.
 *
 * Token and SIPABroadcaster are gated independently, so a re-run only deploys what's missing. The token is
 * ledgered on the portal it binds and the rollup version it bakes into its domain separator: `initialize` is
 * one-shot per portal, so the task must not re-run for the same binding, and must re-run for a new one. The
 * SIPABroadcaster binds neither, so it keeps its plain `l2-sipa-broadcaster` gate.
 *
 *   --env dev --version v4 [--force] [--plan]
 *       portal address comes from /oxide/<env>/versions/v4/portal via hydrate.
 */
export async function run(opts?: StepOpts): Promise<void> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  const version = opts?.version ?? parseStringFlag(process.argv, 'version');
  const force = opts?.force ?? process.argv.includes('--force');
  const plan = opts?.plan ?? process.argv.includes('--plan');

  if (!version) {
    throw new Error(`--env ${env} requires --version <v> (per-version SSM scope, e.g. --version v4).`);
  }
  const state = VersionState.forEnv(env, version);

  // Needs the L1 portal from the portal-contracts step. Skipped under --plan: the portal-contracts plan path only
  // simulates and never writes the portal, so an end-to-end dry run of a never-deployed version
  // has none yet.
  if (!plan && !(await state.hasPortal())) {
    throw new Error(`no portal for '${version}' — run the portal-contracts step first.`);
  }

  if (plan) {
    console.log(
      '--plan: would deploy the L2 OxideToken bound to the step-1 portal, run ' +
        'portal.initialize(l2Token), and deploy the L2 SIPABroadcaster, then record the addresses. ' +
        'No L2/L1 txs, no SSM writes. (The L2 deploys have no on-chain dry-run; --plan only reports intent.)',
    );
    return;
  }

  // Token and SIPABroadcaster are independently idempotent. Both inputs come from SSM rather than the live
  // node: the ledger re-runs a task whenever its inputs move, so a live-discovered value here would re-deploy
  // the token on every rollup-version wobble. `aztec-deployment` is what portal-contracts recorded the portal as bound to.
  const ledger = new Ledger(state);
  const tokenInputs = {
    portal: (await state.getPortal()) ?? '',
    rollupVersion: (await state.getAztecDeployment())?.rollupVersion ?? '',
  };
  const needToken = await ledger.pending('deploy-l2-token', tokenInputs, { force });
  const needSipaBroadcaster = force || !(await state.getL2SipaBroadcaster());
  if (!needToken && !needSipaBroadcaster) {
    console.log(`L2 token + SIPABroadcaster for '${version}' already deployed. Re-deploy with --force.`);
    return;
  }

  console.log(`--env ${env}: hydrating version '${version}' config from SSM + Secrets Manager...`);
  const config = await hydrateProcessEnvFor(env, version);
  // Empty string = no pin (track live). Only a non-empty pin arms the drift guard.
  const expectedRollupVersion = config.l2RollupVersion || undefined;

  // `portal: true` only when deploying the token (initialize needs the portal handle); the SIPABroadcaster
  // deploy needs neither the portal nor the token.
  const ctx = await setupContext({ l1: true, portal: needToken });
  console.log(`L1 sender: ${ctx.l1Client.account.address}`);

  // Every L2 tx here is sent from the version's `operator-<version>` account, which the l2-contracts step's
  // `ensure_l2_account` run pinned in SSM and bridged fee juice to. Mirror it locally first so this
  // step reuses that funded account instead of generating a second one under the same alias.
  const senderAlias = await mirrorOperatorFromSsm(env, version);
  console.log(`Loading L2 ${senderAlias} alias...`);
  const deployer = await getOrCreateAccount(senderAlias, ctx);

  const tokenClaim = needToken ? await ledger.claim('deploy-l2-token', tokenInputs, { force }) : undefined;
  if (tokenClaim) {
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
    await state.setL2Token(l2TokenAddress);
    // The portal goes in the outputs too, so a later step can check the recorded token belongs to the
    // portal it is about to wire something to, rather than only that a token exists.
    await tokenClaim.complete({ l2Token: l2TokenAddress, portal: tokenInputs.portal });
    console.log(`Recorded L2 token: ${state.versionParam('l2-token')} = ${l2TokenAddress}`);
  } else {
    console.log(`Reusing the L2 token already bound to portal ${tokenInputs.portal}.`);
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

/** The portal comes from portal-contracts; the pin is external and is the one that has silently produced a dead token. */
export function preconditions(opts: StepOpts): Precondition[] {
  const state = VersionState.forEnv(opts.env, opts.version!);
  return [
    {
      name: 'portal-deployed',
      producedBy: 'portal-contracts',
      check: async () => ((await state.hasPortal()) ? undefined : `no portal for '${opts.version}'.`),
    },
    {
      // Advisory: the bridge only runs when the version's L2 operator account is not yet live on the
      // rollup, and `ensureFeeJuice` blocks on the same shortfall before it broadcasts anything.
      name: 'deployer-holds-fee-asset',
      severity: 'advisory',
      check: async () => {
        const [nodeUrl, rpcUrl, deployer, bridgeAmount] = await Promise.all([
          state.aztecNodeUrl(),
          state.l1RpcUrl(),
          deployerAddress(state),
          feeJuiceBridgeAmount(state),
        ]);
        const info = await createAztecNodeClient(nodeUrl).getNodeInfo();
        const feeAsset = info.l1ContractAddresses.feeJuiceAddress.toString();
        const held = await erc20Balance(rpcUrl, feeAsset, deployer);
        return held >= bridgeAmount
          ? undefined
          : `deployer ${deployer} holds ${held} of the L1 fee asset (${feeAsset}); a bridge needs ` +
              `${bridgeAmount}. Acquire it out of band, or lower the version's fee-juice-bridge-amount.`;
      },
    },
    {
      name: 'rollup-version-pin',
      check: async () => {
        const [nodeUrl, pin] = await Promise.all([state.aztecNodeUrl(), state.rollupVersionPin()]);
        await resolveAztecDeployment(nodeUrl, pin || undefined);
        return undefined;
      },
    },
  ];
}

runAsScript(import.meta.url, run);
