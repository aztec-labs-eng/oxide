import { AztecAddress } from '@aztec/aztec.js/addresses';
import { createAztecNodeClient } from '@aztec/aztec.js/node';
import { getFeeJuiceBalance } from '@aztec/aztec.js/utils';
import { createEthereumChain } from '@aztec/ethereum/chain';

import { confirmPhrase } from '@oxide/deploy-lib/approval.js';
import { cliCredentialProvider } from '@oxide/deploy-lib/credentials.js';
import { deployerAddress, signingAddress } from '@oxide/deploy-lib/deployer_account.js';
import { profileFor } from '@oxide/deploy-lib/env_profile.js';
import { environmentFor } from '@oxide/deploy-lib/environment_config.js';
import { type ClaimStore, DEFAULT_FEE_JUICE_MIN_BALANCE, feeJuiceBridgeAmount } from '@oxide/deploy-lib/fee_juice.js';
import { ResolverState } from '@oxide/deploy-lib/resolver_state.js';
import { type Env, type L2AccountRole, type L2AccountStore, ProtocolVersionState } from '@oxide/deploy-lib/state.js';

import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import {
  type Address,
  type Hex,
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  formatEther,
  formatUnits,
  getAddress,
  http,
  parseAbi,
  parseEther,
  parseUnits,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  type FundingPlan,
  type FundingPlanLine,
  type FundingRequirement,
  feeAssetInventory,
  planFunding,
} from './funding_plan.js';
import { type EthFundingRole, fundingPolicyFor } from './funding_policy.js';
import { SEPOLIA_STATE_VIEW, STATE_VIEW_ABI } from './steps/uniswap_pool.js';
import { parseLiquidityTokens, uniswapPoolId, uniswapPoolKey } from './uniswap_pool_config.js';

const ERC20_ABI = parseAbi([
  'function balanceOf(address account) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
  'function transfer(address to, uint256 amount) returns (bool)',
]);
const GAS_BUFFER_NUMERATOR = 120n;
const GAS_BUFFER_DENOMINATOR = 100n;

export interface FundEnvironmentOpts {
  env: Env;
  version: string;
  plan: boolean;
  fundToTarget?: boolean;
  yes?: boolean;
  tokens?: string;
}

interface ResolvedFunding {
  chainId: string;
  rpcUrl: string;
  feeAsset: Address;
  plan: FundingPlan;
  mode: 'pimlico' | 'self-hosted';
}

export async function fundEnvironment(opts: FundEnvironmentOpts): Promise<void> {
  const policy = fundingPolicyFor(opts.env);
  if (!policy.automated && !opts.plan) {
    throw new Error(`oxide env fund refuses '${opts.env}': production funding remains external.`);
  }

  const resolved = await discoverFunding(opts);
  printPlan(opts, resolved);

  if (opts.plan || resolved.plan.transfers.length === 0) {
    console.log(opts.plan ? '\n--plan: no broadcasts.' : '\nAll funding requirements are already satisfied.');
    return;
  }

  // Read the key only once there is something to send, so a converged re-run stays key-free.
  const account = privateKeyToAccount(takeFunderKey());
  const expectedFunder = process.env.FUNDER_ADDRESS;
  if (expectedFunder && getAddress(expectedFunder) !== account.address) {
    throw new Error(
      `FUNDER_KEY derives ${account.address}, not configured FUNDER_ADDRESS ${getAddress(expectedFunder)}.`,
    );
  }
  if (resolved.plan.lines.some(line => line.address.toLowerCase() === account.address.toLowerCase())) {
    throw new Error(`funder ${account.address} is also a recipient; remove the self-funding policy error.`);
  }

  const chain = createEthereumChain([resolved.rpcUrl], Number(resolved.chainId)).chainInfo;
  const publicClient = createPublicClient({ chain, transport: http(resolved.rpcUrl), ccipRead: false });
  const wallet = createWalletClient({ account, chain, transport: http(resolved.rpcUrl) });

  await assertFunderCapacity(resolved.plan, account.address, publicClient);
  if (!opts.yes) {
    await confirmPhrase(
      `Fund ${resolved.plan.transfers.length} account/asset shortfall(s) on '${opts.env}' from ${account.address}?`,
      opts.env,
    );
  }

  const transactions: Array<{ role: string; asset: string; recipient: Address; amount: string; hash: Hex }> = [];
  for (const line of resolved.plan.transfers) {
    let hash: Hex;
    if (line.asset.kind === 'native') {
      hash = await wallet.sendTransaction({ to: line.address, value: line.shortfall });
    } else {
      hash = await wallet.writeContract({
        address: line.asset.address,
        abi: ERC20_ABI,
        functionName: 'transfer',
        args: [line.address, line.shortfall],
      });
    }
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') {
      throw new Error(`${line.role} funding transaction ${hash} reverted; rerun to converge the remaining shortfalls.`);
    }
    const asset = line.asset.kind === 'native' ? 'ETH' : line.asset.address;
    transactions.push({ role: line.role, asset, recipient: line.address, amount: line.shortfall.toString(), hash });
    console.log(`funded ${line.role} (${asset}) tx=${hash}`);
  }

  await verifyTargets(resolved.plan.transfers, publicClient);
  console.log(`\nfunding-transactions=${JSON.stringify(transactions)}`);
}

function takeFunderKey(): Hex {
  const value = process.env.FUNDER_KEY?.trim();
  delete process.env.FUNDER_KEY;
  if (!value || !/^0x[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error('FUNDER_KEY must be a 32-byte 0x-prefixed private key (read it silently; never put it on argv).');
  }
  return value as Hex;
}

async function discoverFunding(opts: FundEnvironmentOpts): Promise<ResolvedFunding> {
  const state = ProtocolVersionState.forEnv(opts.env, opts.version);
  const resolver = ResolverState.forEnv(opts.env);
  const profile = profileFor(opts.env);
  await assertAwsAccount(opts.env);
  const [chainId, rpcUrl, nodeUrl] = await Promise.all([state.chainId(), state.l1RpcUrl(), state.aztecNodeUrl()]);

  const chain = createEthereumChain([rpcUrl], Number(chainId)).chainInfo;
  const publicClient = createPublicClient({ chain, transport: http(rpcUrl), ccipRead: false });
  const actualChainId = await publicClient.getChainId();
  if (actualChainId !== Number(chainId)) {
    throw new Error(`L1 RPC chain ${actualChainId} does not match '${opts.env}' configured chain ${chainId}.`);
  }
  const node = createAztecNodeClient(nodeUrl);
  const info = await node.getNodeInfo();
  const feeAsset = getAddress(info.l1ContractAddresses.feeJuiceAddress.toString());
  const [feeDecimals, feeSymbol] = await Promise.all([
    publicClient.readContract({ address: feeAsset, abi: ERC20_ABI, functionName: 'decimals' }),
    publicClient.readContract({ address: feeAsset, abi: ERC20_ABI, functionName: 'symbol' }).catch(() => 'FEE'),
  ]);
  const tokenAsset = { kind: 'erc20' as const, address: feeAsset, symbol: feeSymbol, decimals: feeDecimals };

  const [protocolDeployer, resolverDeployer, registrar, recordOwner, relayerAddress, pimlicoApiKey] = await Promise.all(
    [
      deployerAddress(state),
      deployerAddress(resolver),
      signingAddress(state, 'tee-registrar', () => state.registrarKey()),
      signingAddress(resolver, 'resolver-record-owner', () => resolver.resolverRecordOwnerKey()),
      profile.requiresRelayer ? state.getRelayerAddress() : Promise.resolve(undefined),
      profile.deploysAccountAbstraction ? resolver.pimlicoApiKey() : Promise.resolve(undefined),
    ],
  );
  if (profile.requiresRelayer && !relayerAddress) {
    throw new Error(`no relayer address for '${opts.version}' — run oxide relayer seed first.`);
  }
  const mode = pimlicoApiKey ? 'pimlico' : 'self-hosted';
  const roleAddresses: Array<[EthFundingRole, Address, string]> = [
    ['protocol-deployer', getAddress(protocolDeployer), 'shared/version contracts, bridges, and pool gas'],
    ['resolver-deployer', getAddress(resolverDeployer), 'resolver contracts, ENS, and resolver deployment gas'],
    ['tee-registrar', getAddress(registrar), 'per-instance registration gas'],
    ['resolver-record-owner', getAddress(recordOwner), 'resolver signup, cutover, and rollback gas'],
  ];
  if (relayerAddress) {
    roleAddresses.push(['relayer', getAddress(relayerAddress), 'per-version relayer submissions']);
  }
  if (profile.deploysAccountAbstraction && mode === 'self-hosted') {
    const bundler = privateKeyToAccount((await resolver.bundlerKey()) as Hex).address;
    roleAddresses.push(['bundler', bundler, 'self-hosted ERC-4337 handleOps gas']);
  }

  const ethBalances = await Promise.all(roleAddresses.map(([, address]) => publicClient.getBalance({ address })));
  const requirements: FundingRequirement[] = roleAddresses.map(([role, address, reason], index) => ({
    role,
    address,
    asset: { kind: 'native', symbol: 'ETH', decimals: 18 },
    minimum: parseEther(fundingPolicyFor(opts.env).eth[role].minimumEth),
    target: parseEther(fundingPolicyFor(opts.env).eth[role].targetEth),
    current: ethBalances[index],
    reason,
  }));

  const bridgeAmount = await feeJuiceBridgeAmount(state);
  const [operatorNeed, resolverNeed, broadcasterNeed, poolNeed] = await Promise.all([
    l2BridgeRequirement(state, 'operator', node, bridgeAmount),
    l2BridgeRequirement(state, 'resolver', node, bridgeAmount),
    l2BridgeRequirement(resolver, 'broadcaster', node, await feeJuiceBridgeAmount(resolver)),
    poolFeeAssetRequirement(opts, state, publicClient, feeAsset, feeDecimals, chainId),
  ]);
  const inventory = feeAssetInventory({
    operatorBridge: operatorNeed,
    resolverBridge: resolverNeed,
    broadcasterBridge: broadcasterNeed,
    pool: poolNeed,
  });
  const protocolFeeTarget = inventory.protocolDeployer;
  const resolverFeeTarget = inventory.resolverDeployer;
  const [protocolFeeBalance, resolverFeeBalance] = await Promise.all([
    erc20Balance(publicClient, feeAsset, getAddress(protocolDeployer)),
    erc20Balance(publicClient, feeAsset, getAddress(resolverDeployer)),
  ]);
  requirements.push(
    {
      role: 'protocol-deployer-fee-asset',
      address: getAddress(protocolDeployer),
      asset: tokenAsset,
      minimum: protocolFeeTarget,
      target: protocolFeeTarget,
      current: protocolFeeBalance,
      reason: `operator bridge ${operatorNeed} + resolver bridge ${resolverNeed} + pool ${poolNeed}`,
    },
    {
      role: 'resolver-deployer-fee-asset',
      address: getAddress(resolverDeployer),
      asset: tokenAsset,
      minimum: resolverFeeTarget,
      target: resolverFeeTarget,
      current: resolverFeeBalance,
      reason: `environment broadcaster bridge ${broadcasterNeed}`,
    },
  );

  return {
    chainId,
    rpcUrl,
    feeAsset,
    plan: planFunding(requirements, { fundToTarget: opts.fundToTarget }),
    mode,
  };
}

async function l2BridgeRequirement<R extends L2AccountRole>(
  store: L2AccountStore<R>,
  role: R,
  node: ReturnType<typeof createAztecNodeClient>,
  amount: bigint,
): Promise<bigint> {
  const [address, secret, pending] = await Promise.all([
    store.getL2AccountAddress(role),
    store.getL2AccountSecret(role),
    claim(store.claimStore(role)),
  ]);
  if (Boolean(address) !== Boolean(secret)) {
    throw new Error(`${store.l2AccountParam(role)} has partial address/secret state; repair it before funding.`);
  }
  if (pending) {
    return 0n; // The fee asset left L1 already; the persisted claim is the resumable spend path.
  }
  if (!address) {
    return amount;
  }
  const balance = await getFeeJuiceBalance(AztecAddress.fromStringUnsafe(address), node);
  return balance >= DEFAULT_FEE_JUICE_MIN_BALANCE ? 0n : amount;
}

async function claim(store: ClaimStore): Promise<boolean> {
  return Boolean(await store.get());
}

async function poolFeeAssetRequirement(
  opts: FundEnvironmentOpts,
  state: ProtocolVersionState,
  publicClient: ReturnType<typeof createPublicClient>,
  feeAsset: Address,
  feeDecimals: number,
  chainId: string,
): Promise<bigint> {
  if (profileFor(opts.env).l1Token !== 'deploy-test') {
    return 0n;
  }
  const amount = parseUnits(parseLiquidityTokens(opts.tokens).toString(), feeDecimals);
  let token: string;
  try {
    token = await state.token();
  } catch (err) {
    if (err instanceof Error && err.message.includes('missing shared handle')) {
      return amount; // Fresh account: no token means no pool, so the configured initial inventory is exact.
    }
    throw err;
  }
  if (Number(chainId) !== 11155111) {
    throw new Error(`funding planner has no Uniswap StateView for chain ${chainId}.`);
  }
  const liquidity = await publicClient.readContract({
    address: SEPOLIA_STATE_VIEW,
    abi: STATE_VIEW_ABI,
    functionName: 'getLiquidity',
    args: [uniswapPoolId(uniswapPoolKey(token, feeAsset))],
  });
  return liquidity > 0n ? 0n : amount;
}

async function erc20Balance(
  publicClient: ReturnType<typeof createPublicClient>,
  token: Address,
  holder: Address,
): Promise<bigint> {
  return await publicClient.readContract({ address: token, abi: ERC20_ABI, functionName: 'balanceOf', args: [holder] });
}

function printPlan(opts: FundEnvironmentOpts, resolved: ResolvedFunding): void {
  console.log(`\noxide env fund: env=${opts.env} version=${opts.version} chain=${resolved.chainId}`);
  console.log(`account-abstraction=${resolved.mode} fee-asset=${resolved.feeAsset}`);
  console.log(`funding-mode=${opts.fundToTarget ? 'to-target' : 'threshold-triggered'}`);
  console.log('');
  for (const line of resolved.plan.lines) {
    const unit = line.asset.symbol;
    const format = (value: bigint) => formatUnits(value, line.asset.decimals);
    console.log(
      `${line.shortfall > 0n ? 'FUND' : 'ok  '} ${line.role.padEnd(29)} ${line.address} ` +
        `${unit} current=${format(line.current)} minimum=${format(line.minimum)} target=${format(line.target)} ` +
        `send=${format(line.shortfall)}\n      ${line.reason}`,
    );
  }
}

async function assertFunderCapacity(
  plan: FundingPlan,
  funder: Address,
  publicClient: ReturnType<typeof createPublicClient>,
): Promise<void> {
  for (const [token, amount] of plan.erc20TransferTotals) {
    const held = await erc20Balance(publicClient, token, funder);
    if (held < amount) {
      throw new Error(`funder ${funder} holds ${held} of ${token}, but aggregate transfers need ${amount}.`);
    }
  }
  // Balance first: estimateGas on a transfer the funder cannot cover surfaces as a raw RPC revert,
  // not a shortfall message.
  const held = await publicClient.getBalance({ address: funder });
  if (held < plan.nativeTransferTotal) {
    throw new Error(
      `funder ${funder} holds ${held} wei, but the ETH transfers alone need ${plan.nativeTransferTotal} wei.`,
    );
  }
  const gasPrice = await publicClient.getGasPrice();
  let gas = 0n;
  for (const line of plan.transfers) {
    try {
      gas +=
        line.asset.kind === 'native'
          ? await publicClient.estimateGas({ account: funder, to: line.address, value: line.shortfall })
          : await publicClient.estimateGas({
              account: funder,
              to: line.asset.address,
              data: encodeFunctionData({
                abi: ERC20_ABI,
                functionName: 'transfer',
                args: [line.address, line.shortfall],
              }),
            });
    } catch (err) {
      throw new Error(
        `gas estimate for the ${line.role} transfer failed — the funder likely cannot cover the full plan: ` +
          `${(err as Error).message.split('\n')[0]}`,
      );
    }
  }
  const gasReserve = (gas * gasPrice * GAS_BUFFER_NUMERATOR) / GAS_BUFFER_DENOMINATOR;
  const needed = plan.nativeTransferTotal + gasReserve;
  console.log(
    `\nfunder ${funder}: ${formatEther(held)} ETH; transfers=${formatEther(plan.nativeTransferTotal)} ` +
      `gas-reserve=${formatEther(gasReserve)} ETH`,
  );
  if (held < needed) {
    throw new Error(`funder ${funder} holds ${held} wei, but transfers plus buffered gas need ${needed} wei.`);
  }
}

async function verifyTargets(
  transfers: readonly FundingPlanLine[],
  publicClient: ReturnType<typeof createPublicClient>,
): Promise<void> {
  for (const line of transfers) {
    const balance =
      line.asset.kind === 'native'
        ? await publicClient.getBalance({ address: line.address })
        : await erc20Balance(publicClient, line.asset.address, line.address);
    if (balance < line.target) {
      throw new Error(`${line.role} holds ${balance} after funding, below target ${line.target}.`);
    }
  }
}

async function assertAwsAccount(env: Env): Promise<void> {
  const expected = environmentFor(env).aws;
  const sts = new STSClient({ region: expected.region, credentials: cliCredentialProvider() });
  const actual = (await sts.send(new GetCallerIdentityCommand({}))).Account;
  if (actual !== expected.account_id) {
    throw new Error(
      `AWS account guard: '${env}' is ${expected.account_id}, current credentials are ${actual ?? 'unknown'}.`,
    );
  }
}
