import { EthAddress } from '@aztec/aztec.js/addresses';
import { createAztecNodeClient } from '@aztec/aztec.js/node';

import { tokenAddress } from '@oxide/deploy-lib/config.js';
import { deployerAddress } from '@oxide/deploy-lib/deployer_account.js';
import { hydrateProcessEnvFor, parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import { feeJuiceBridgeAmount } from '@oxide/deploy-lib/fee_juice.js';
import { erc20Balance } from '@oxide/deploy-lib/funding.js';
import { expectL1Success } from '@oxide/deploy-lib/l1_tx.js';
import { protocolLedger } from '@oxide/deploy-lib/ledger.js';
import type { Precondition } from '@oxide/deploy-lib/preconditions.js';
import { getOrCreateAccount, setupContext } from '@oxide/deploy-lib/setup.js';
import { ProtocolVersionState } from '@oxide/deploy-lib/state.js';
import { TestERC20Abi } from '@oxide/l1-contracts';
import { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';

import { runAsScript } from '../../lib/entrypoint.js';
import { mirrorOperatorFromSsm } from '../../lib/operator_alias.js';
import type { StepOpts } from '../cli_args.js';
import { resolveAztecDeployment } from '../resolve_aztec_deployment.js';

export async function run(opts?: StepOpts): Promise<void> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  const version = opts?.version ?? parseStringFlag(process.argv, 'version');
  const force = opts?.force ?? process.argv.includes('--force');
  const plan = opts?.plan ?? process.argv.includes('--plan');

  if (!version) {
    throw new Error(`--env ${env} requires --version <v> (per-version SSM scope, e.g. --version v4).`);
  }
  const state = ProtocolVersionState.forEnv(env, version);

  if (!plan && !(await state.hasPortal())) {
    throw new Error(`no portal for '${version}' — run the portal-contracts step first.`);
  }

  if (plan) {
    console.log(
      '--plan: would deploy the L2 OxideToken bound to the step-1 portal, run portal.initialize(l2Token), ' +
        'and record the address. No L2/L1 txs, no SSM writes. (The L2 deploy has no on-chain dry-run; ' +
        '--plan only reports intent.)',
    );
    return;
  }

  const ledger = protocolLedger(state);
  const tokenInputs = {
    portal: (await state.getPortal()) ?? '',
    rollupVersion: (await state.getAztecDeployment())?.rollupVersion ?? '',
  };
  const needToken = await ledger.pending('deploy-l2-token', tokenInputs, { force });
  if (!needToken) {
    console.log(`The L2 token for '${version}' already binds portal ${tokenInputs.portal}. Re-deploy with --force.`);
    return;
  }

  console.log(`--env ${env}: hydrating version '${version}' config from SSM + Secrets Manager...`);
  const config = await hydrateProcessEnvFor(env, version);
  const expectedRollupVersion = config.l2RollupVersion || undefined;

  const ctx = await setupContext({ l1: true, portal: true });
  console.log(`L1 sender: ${ctx.l1Client.account.address}`);

  const senderAlias = await mirrorOperatorFromSsm(env, version);
  console.log(`Loading L2 ${senderAlias} alias...`);
  const deployer = await getOrCreateAccount(senderAlias, ctx);

  const tokenClaim = needToken ? await ledger.claim('deploy-l2-token', tokenInputs, { force }) : undefined;
  if (tokenClaim) {
    if (expectedRollupVersion !== undefined && String(ctx.info.rollupVersion) !== expectedRollupVersion) {
      throw new Error(
        `Aztec node rollupVersion=${ctx.info.rollupVersion} ≠ pin ${expectedRollupVersion}. ` +
          'Refusing to deploy an L2 token bound to a stale rollup version. Update the version ' +
          'rollup-version pin (or clear it to track live), then re-run.',
      );
    }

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
    const { txHash: initTxHash } = await expectL1Success(
      'portal.initialize',
      ctx.portal.initialize(l2Token.address.toField(), { waitForReceipt: true }),
    );
    console.log(`  initialize tx: ${initTxHash}`);

    const l2TokenAddress = l2Token.address.toString();
    await state.setL2Token(l2TokenAddress);
    await tokenClaim.complete({ l2Token: l2TokenAddress, portal: tokenInputs.portal });
    console.log(`Recorded L2 token: ${state.versionParam('l2-token')} = ${l2TokenAddress}`);
  } else {
    console.log(`Reusing the L2 token already bound to portal ${tokenInputs.portal}.`);
  }
}

export function preconditions(opts: StepOpts): Precondition[] {
  const state = ProtocolVersionState.forEnv(opts.env, opts.version!);
  return [
    {
      name: 'portal-deployed',
      producedBy: 'protocol:portal-contracts',
      check: async () => ((await state.hasPortal()) ? undefined : `no portal for '${opts.version}'.`),
    },
    {
      name: 'deployer-holds-fee-asset',
      producedBy: 'env:fund',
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
      producedBy: 'resolver:seed',
      check: async () => {
        const [nodeUrl, pin] = await Promise.all([state.aztecNodeUrl(), state.rollupVersionPin()]);
        await resolveAztecDeployment(nodeUrl, pin || undefined);
        return undefined;
      },
    },
  ];
}

runAsScript(import.meta.url, run);
