import { createEthereumChain } from '@aztec/ethereum/chain';

import { type DeploymentEnv, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { DeploymentEnvState } from '@oxide/deploy-lib/deployment_env_state.js';
import * as env from '@oxide/deploy-lib/env.js';
import {
  EntryPointAbi,
  buildUserOp,
  depositToEntryPoint,
  getAccountNonce,
  getEntryPointDeposit,
  getUserOpHash,
  handleOps,
  requiredPrefund,
} from '@oxide/l1-contracts';

import {
  type Account,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type Transport,
  type WalletClient,
  createPublicClient,
  createWalletClient,
  http,
  parseEventLogs,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import type { Deployment } from './deployment_env_manifest.js';
import { liveDeployment } from './live_deployment.js';

/**
 * The L1 clients a UserOp ops script needs, and the manifest entry it acts on. `bundler` signs with `L1_PRIVATE_KEY`;
 * `--label` in argv picks the entry instead of the ENS record.
 */
export async function connectForUserOps(deploymentEnv: DeploymentEnv): Promise<{
  publicClient: PublicClient;
  bundler: WalletClient<Transport, Chain, Account>;
  live: Deployment;
}> {
  const state = DeploymentEnvState.forDeploymentEnv(deploymentEnv);
  const [chainId, l1RpcUrl] = await Promise.all([state.chainId(), state.l1RpcUrl()]);
  const chain = createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo;
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl), ccipRead: false });
  const bundler = createWalletClient({
    account: privateKeyToAccount(env.l1PrivateKey()),
    chain,
    transport: http(l1RpcUrl),
  });
  const live = await liveDeployment(deploymentEnv, publicClient, parseStringFlag(process.argv, 'label'));
  return { publicClient, bundler, live };
}

/**
 * Runs `callData` as a UserOp from `account`, deploying it first when `initCode` is given. The op pays its own gas
 * from the account's EntryPoint deposit: `bundler` tops that deposit up to the op's required prefund, submits the op
 * through `handleOps`, and takes the gas refund. Returns the L1 tx hash the op landed in.
 */
export async function fundSignAndBundle(
  bundler: WalletClient<Transport, Chain, Account>,
  publicClient: PublicClient,
  entryPoint: Address,
  account: Address,
  callData: Hex,
  signUserOp: (userOpHash: Hex) => Hex | Promise<Hex>,
  initCode?: Hex,
): Promise<Hex> {
  const nonce = await getAccountNonce(publicClient, entryPoint, account);
  const fees = await publicClient.estimateFeesPerGas();
  // Twice the estimated fee cap keeps the op valid while the base fee moves; the EntryPoint refunds the unused prefund
  // to the account's deposit.
  const userOp = buildUserOp({
    sender: account,
    nonce,
    callData,
    initCode,
    gas: { maxFeePerGas: fees.maxFeePerGas * 2n, maxPriorityFeePerGas: fees.maxPriorityFeePerGas },
  });

  const shortfall = requiredPrefund(userOp) - (await getEntryPointDeposit(publicClient, entryPoint, account));
  if (shortfall > 0n) {
    await depositToEntryPoint(bundler, publicClient, entryPoint, account, shortfall, { waitForReceipt: true });
  }

  const userOpHash = await getUserOpHash(publicClient, entryPoint, userOp);
  userOp.signature = await signUserOp(userOpHash);
  const { txHash, receipt } = await handleOps(bundler, publicClient, entryPoint, [userOp], bundler.account.address, {
    waitForReceipt: true,
  });
  // The EntryPoint swallows execution reverts, so the tx status alone cannot tell; the op's outcome is in its event.
  const events = parseEventLogs({ abi: EntryPointAbi, eventName: 'UserOperationEvent', logs: receipt!.logs });
  const event = events.find(e => e.args.userOpHash.toLowerCase() === userOpHash.toLowerCase());
  if (!event?.args.success) {
    throw new Error(`userOp ${userOpHash} reverted (tx ${txHash}).`);
  }
  return txHash;
}

export function requireRollupVersion(): bigint {
  const v = process.env.ROLLUP_VERSION;
  if (!v) {
    throw new Error('ROLLUP_VERSION is not set (add it to scripts/.env) — it binds the record to the rollup.');
  }
  return BigInt(v);
}
