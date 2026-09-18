import { type NoirCompiledContract, loadContractArtifact } from '@aztec/aztec.js/abi';
import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { getPublicClient } from '@aztec/ethereum/client';

import { parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { setupContext } from '@oxide/deploy-lib/setup.js';
import { VersionState } from '@oxide/deploy-lib/state.js';
import { TestERC20Abi } from '@oxide/l1-contracts';
import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import { deriveSchnorrSigningKey } from '@oxide/oxide-client/account_keys.js';
import { createNodeClient } from '@oxide/oxide-lib/aztec_node_client.js';

import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import type { Address, Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { runAsScript } from '../lib/entrypoint.js';
import type { StepOpts } from './cli_args.js';
import { run as ensureL2Account } from './ensure_l2_account.js';
import { validateAztecDeployment } from './resolve_aztec_deployment.js';
import { type L2Tuple, applyL2Tuple, predictL2Tuple, readL2Tuple } from './steps/l2_tuple.js';

export async function pinL2Tuple(
  state: Pick<VersionState, 'getVersionParam' | 'putVersionParam'>,
  tuple: L2Tuple,
): Promise<void> {
  const value = JSON.stringify(tuple);
  const key = 'l2-instantiation';
  const existing = await state.getVersionParam(key);
  if (existing !== undefined) {
    if (!isDeepStrictEqual(JSON.parse(existing), tuple)) {
      throw new Error('The L2 instantiation inputs changed under an existing version. Use a new version.');
    }
    return;
  }
  try {
    await state.putVersionParam(key, value, false);
  } catch (err) {
    if (!isDeepStrictEqual(JSON.parse((await state.getVersionParam(key)) ?? 'null'), tuple)) {
      throw err;
    }
  }
}

export async function run(opts?: StepOpts): Promise<void> {
  const deploymentEnv = opts?.deploymentEnv ?? parseDeploymentEnvFlag(process.argv);
  const version = opts?.version ?? parseStringFlag(process.argv, 'version');
  const plan = opts?.plan ?? process.argv.includes('--plan');
  if (!version) {
    throw new Error('An L2 deployment requires --version.');
  }
  const state = opts?.deps?.versionState ?? VersionState.forDeploymentEnv(deploymentEnv, version);
  const [
    portalAddress,
    rpc,
    chainId,
    nodeUrl,
    apiKey,
    recordedNetwork,
    pin,
    underlying,
    saved,
    savedToken,
    savedBroadcaster,
  ] = await Promise.all([
    state.getPortal(),
    state.l1RpcUrl(),
    state.chainId(),
    state.aztecNodeUrl(),
    state.aztecNodeApiKey(),
    state.getAztecDeployment(),
    state.rollupVersionPin(),
    state.token(),
    state.getVersionParam('l2-instantiation'),
    state.getL2Token(),
    state.getL2SipaBroadcaster(),
  ]);
  if (!portalAddress) {
    throw new Error(`No L1 portal for '${version}'. Deploy the L1 tuple before planning this L2 step.`);
  }
  const client = getPublicClient({ l1RpcUrls: [rpc], l1ChainId: Number(chainId) });
  const portal = new OxidePortalContract(client, portalAddress as Address);
  const node = createNodeClient({ url: nodeUrl, apiKey });
  const info = await node.getNodeInfo();
  const network = validateAztecDeployment(
    {
      l1ChainId: String(info.l1ChainId),
      registry: info.l1ContractAddresses.registryAddress.toString(),
      rollupVersion: String(info.rollupVersion),
    },
    { deploymentEnv, chainId, rollupVersionPin: pin || recordedNetwork?.rollupVersion },
  );
  const [
    actualChain,
    registry,
    rollupVersion,
    rollup,
    portalUnderlying,
    initialized,
    l2Portal,
    name,
    symbol,
    decimals,
  ] = await Promise.all([
    client.getChainId(),
    portal.getRegistry(),
    portal.getRollupVersion(),
    portal.getRollup(),
    portal.getUnderlying(),
    portal.isInitialized(),
    portal.getL2Portal(),
    client.readContract({ address: underlying as Address, abi: TestERC20Abi, functionName: 'name' }),
    client.readContract({ address: underlying as Address, abi: TestERC20Abi, functionName: 'symbol' }),
    client.readContract({ address: underlying as Address, abi: TestERC20Abi, functionName: 'decimals' }),
  ]);
  if (
    String(actualChain) !== chainId ||
    registry.toString().toLowerCase() !== network.registry.toLowerCase() ||
    String(rollupVersion) !== network.rollupVersion ||
    !rollup.equals(info.l1ContractAddresses.rollupAddress) ||
    portalUnderlying.toString().toLowerCase() !== underlying.toLowerCase()
  ) {
    throw new Error(
      'The L1 RPC, Aztec node, underlying token and recorded portal do not describe the same deployment.',
    );
  }
  const inputs = {
    deploymentEnv,
    version,
    chainId,
    ...network,
    portal: portalAddress.toLowerCase(),
    name,
    symbol,
    decimals,
  };
  let tuple: L2Tuple;
  if (saved) {
    tuple = JSON.parse(saved) as L2Tuple;
    if (tuple.schema !== 1 || !isDeepStrictEqual(tuple.inputs, inputs)) {
      throw new Error('The network or token constructor inputs changed under an existing version. Use a new version.');
    }
    const predicted = await predictL2Tuple(inputs);
    for (const kind of ['token', 'broadcaster'] as const) {
      if (!tuple[kind].external && !isDeepStrictEqual(tuple[kind], predicted[kind])) {
        throw new Error(`The ${kind} artifact changed under an existing version. Use a new version.`);
      }
    }
  } else {
    const externalToken = savedToken ?? (initialized ? l2Portal.toString() : undefined);
    const load = async (address: string | undefined) => {
      if (!address) {
        return undefined;
      }
      const instance = await node.getContract(AztecAddress.fromStringUnsafe(address));
      if (!instance) {
        throw new Error(`Recorded L2 instance ${address} is absent on this rollup.`);
      }
      return instance;
    };
    const [token, broadcaster] = await Promise.all([load(externalToken), load(savedBroadcaster)]);
    const artifact = (kind: 'token' | 'broadcaster') => {
      const file = parseStringFlag(opts?.argv ?? process.argv, `import-l2-${kind}-artifact`);
      return file ? loadContractArtifact(JSON.parse(readFileSync(file, 'utf8')) as NoirCompiledContract) : undefined;
    };
    tuple = await predictL2Tuple(
      inputs,
      { token, broadcaster },
      { token: artifact('token'), broadcaster: artifact('broadcaster') },
    );
  }
  for (const [label, recorded, expected] of [
    ['token', savedToken, tuple.token.instance.address],
    ['broadcaster', savedBroadcaster, tuple.broadcaster.instance.address],
  ] as const) {
    if (recorded && recorded.toLowerCase() !== expected.toLowerCase()) {
      throw new Error(`The recorded L2 ${label} differs from the saved instantiation inputs.`);
    }
  }
  const status = await readL2Tuple(node, portal, tuple);
  console.log(JSON.stringify({ tuple, status }, null, 2));
  if (plan) {
    return;
  }
  if (!status.portalInitialized) {
    const key = (process.env.L1_PRIVATE_KEY ?? (await state.deployerKey())) as Hex;
    const owner = await portal.getOwner();
    if (owner.toString().toLowerCase() !== privateKeyToAccount(key).address.toLowerCase()) {
      throw new Error('The L1 deployer does not own the uninitialized portal.');
    }
    process.env.L1_PRIVATE_KEY = key;
  }
  await pinL2Tuple(state, tuple);
  if (!status.tokenInitialized || !status.portalInitialized || !status.broadcasterPublished) {
    process.env.ETHEREUM_HOST = rpc;
    process.env.AZTEC_NODE_URL = nodeUrl;
    process.env.AZTEC_NODE_API_KEY = apiKey ?? '';
    const account = await ensureL2Account({ ...opts, deploymentEnv, version, force: false, plan: false });
    const ctx = await setupContext({ l1: true });
    const secret = Fr.fromHexString(account.secret);
    const sender = await ctx.wallet.createSchnorrAccount(
      secret,
      Fr.fromHexString(account.salt),
      deriveSchnorrSigningKey(secret),
    );
    if (sender.address.toString() !== account.address) {
      throw new Error('The L2 sender differs from the funded operator account.');
    }
    await applyL2Tuple(node, new OxidePortalContract(ctx.l1Client, portalAddress as Address), tuple, {
      wallet: ctx.wallet,
      address: sender.address,
    });
  }
  await state.setL2Token(tuple.token.instance.address);
  await state.setL2SipaBroadcaster(tuple.broadcaster.instance.address);
}

runAsScript(import.meta.url, run);
