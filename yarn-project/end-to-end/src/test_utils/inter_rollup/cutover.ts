// The cutover of an inter-rollup migration, as the test sees it on L1: the shared Aztec Registry switches its
// canonical rollup to the destination rollup, and then anyone can freeze a source portal.
//
// The test reads source portals only through the getters below. They are the L1 interface that operators and observers
// read on every Oxide portal version, so a source whose portal drops one fails here by name.
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { OxidePortalAbi, TestERC20Abi } from '@oxide/l1-contracts';
import type { RequiredScenario } from '@oxide/migration-lib/scenarios.js';

import {
  type Address,
  BaseError,
  type ContractErrorName,
  ContractFunctionRevertedError,
  type Hex,
  type PublicClient,
  createWalletClient,
  decodeErrorResult,
  getAddress,
  getContract,
  http,
  parseAbi,
} from 'viem';

import { getL1RpcUrl } from '../l1/l1.js';
import type { RollupSetup } from '../rollup/rollup_setup.js';

/** The Aztec Registry functions that the cutover uses. `getCanonicalRollup` is the same on Aztec v5 and v6. */
export const REGISTRY_ABI = parseAbi([
  'function owner() view returns (address)',
  'function getCanonicalRollup() view returns (address)',
  'function addRollup(address rollup)',
]);

/** The portal getters that the test reads on a source portal of any version. */
export const PORTAL_STATE_ABI = parseAbi([
  'function REGISTRY() view returns (address)',
  'function ROLLUP() view returns (address)',
  'function UNDERLYING() view returns (address)',
  'function $frozen() view returns (bool)',
  'function $freezeArchive() view returns (bytes32)',
  'function $freezeCheckpointNumber() view returns (uint256)',
]);

export interface PortalState {
  registry: Address;
  rollup: Address;
  underlying: Address;
  frozen: boolean;
  freezeArchive: Hex;
  freezeCheckpointNumber: bigint;
}

export async function readPortalState(client: PublicClient, portal: Address): Promise<PortalState> {
  const read = <F extends (typeof PORTAL_STATE_ABI)[number]['name']>(functionName: F) =>
    client.readContract({ address: portal, abi: PORTAL_STATE_ABI, functionName });
  const [registry, rollup, underlying, frozen, freezeArchive, freezeCheckpointNumber] = await Promise.all([
    read('REGISTRY'),
    read('ROLLUP'),
    read('UNDERLYING'),
    read('$frozen'),
    read('$freezeArchive'),
    read('$freezeCheckpointNumber'),
  ]);
  return { registry, rollup, underlying, frozen, freezeArchive, freezeCheckpointNumber };
}

const OWNABLE_ABI = parseAbi(['function owner() view returns (address)']);

/**
 * The owner of a portal, or undefined for a portal with no owner. Only a portal with an owner has a second freeze path:
 * its owner can freeze it while its rollup is still canonical.
 */
export async function readPortalOwner(client: PublicClient, portal: Address): Promise<Address | undefined> {
  try {
    return await client.readContract({ address: portal, abi: OWNABLE_ABI, functionName: 'owner' });
  } catch (err) {
    if (err instanceof BaseError && err.walk(e => e instanceof ContractFunctionRevertedError)) {
      return undefined;
    }
    throw err;
  }
}

export function readCanonicalRollup(client: PublicClient, registry: Address): Promise<Address> {
  return client.readContract({ address: registry, abi: REGISTRY_ABI, functionName: 'getCanonicalRollup' });
}

/**
 * Makes the destination rollup canonical in the shared Registry. Production gets here by a governance vote. The
 * migration tests of each pull request take a shortcut: they impersonate the Registry owner on anvil and add the
 * rollup.
 */
export async function switchCanonicalRollup(dest: RollupSetup, client: PublicClient, registry: Address): Promise<void> {
  const { cheatCodes, deployL1ContractsValues } = dest.context;
  const owner = await client.readContract({ address: registry, abi: REGISTRY_ABI, functionName: 'owner' });
  const ownerAddress = EthAddress.fromString(owner);
  await cheatCodes.eth.startImpersonating(ownerAddress);
  try {
    await cheatCodes.eth.setBalance(ownerAddress, 10n ** 18n);
    const governance = createWalletClient({
      account: owner,
      chain: deployL1ContractsValues.l1Client.chain,
      transport: http(getL1RpcUrl(dest)),
    });
    const hash = await governance.writeContract({
      address: registry,
      abi: REGISTRY_ABI,
      functionName: 'addRollup',
      args: [getAddress(dest.rollup.address)],
    });
    const receipt = await client.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') {
      throw new Error(`addRollup on Registry ${registry} reverted in ${hash}`);
    }
  } finally {
    await cheatCodes.eth.stopImpersonating(ownerAddress);
  }
}

/**
 * The errors with which a source portal of any version refuses a second refund or a second finalization. They are part
 * of the same cross-version L1 interface as the getters above.
 */
export const PORTAL_REPLAY_ERRORS_ABI = parseAbi([
  'error OxidePortal__RefundNullifierAlreadySpent(bytes32 nullifier)',
  'error OxidePortal__WithdrawalAlreadyClaimed()',
]);

/** The error with which a source portal refuses a second run of each recovery kind. */
export const REPLAY_ERROR: Record<RequiredScenario['recovery'], ContractErrorName<typeof PORTAL_REPLAY_ERRORS_ABI>> = {
  'frozen-notes': 'OxidePortal__RefundNullifierAlreadySpent',
  'frozen-deposit': 'OxidePortal__RefundNullifierAlreadySpent',
  'unprocessed-deposit': 'OxidePortal__RefundNullifierAlreadySpent',
  withdrawal: 'OxidePortal__WithdrawalAlreadyClaimed',
};

/** Simulates `data` on `to`, and returns the name of the portal error with which it reverts. */
export async function replayErrorName(client: PublicClient, to: Address, data: Hex): Promise<string> {
  try {
    await client.call({ account: EthAddress.random().toString() as Address, to, data });
  } catch (err) {
    const revert = err instanceof BaseError ? err.walk(e => typeof (e as { data?: unknown }).data === 'string') : null;
    const revertData = (revert as { data?: Hex } | null)?.data;
    if (!revertData) {
      throw new Error(`The replay on ${to} reverted with no revert data: ${(err as Error).message}`);
    }
    try {
      return decodeErrorResult({ abi: [...PORTAL_REPLAY_ERRORS_ABI, ...OxidePortalAbi], data: revertData }).errorName;
    } catch {
      throw new Error(`The replay on ${to} reverted with an unknown error: ${revertData}`);
    }
  }
  throw new Error(`The replay on ${to} succeeded`);
}

/**
 * Adds the L1 account of `rollup` as a minter of `token`, a test token that another account owns. It impersonates the
 * token's owner on anvil, and gives the owner ETH for the transaction only when the owner holds less than 0.1 ETH. The
 * source runner and the destination both use it, on the same L1.
 */
export async function becomeMinterOf(rollup: RollupSetup, token: Address): Promise<void> {
  const { cheatCodes, deployL1ContractsValues } = rollup.context;
  const { l1Client } = deployL1ContractsValues;
  const owner = await getContract({ address: token, abi: TestERC20Abi, client: l1Client }).read.owner();
  const ownerAddress = EthAddress.fromString(owner);
  if ((await l1Client.getBalance({ address: owner })) < 10n ** 17n) {
    await cheatCodes.eth.setBalance(ownerAddress, 10n ** 18n);
  }
  await cheatCodes.eth.startImpersonating(ownerAddress);
  try {
    const asOwner = createWalletClient({ account: owner, chain: l1Client.chain, transport: http(getL1RpcUrl(rollup)) });
    const hash = await asOwner.writeContract({
      address: token,
      abi: TestERC20Abi,
      functionName: 'addMinter',
      args: [l1Client.account.address],
    });
    if ((await l1Client.waitForTransactionReceipt({ hash })).status !== 'success') {
      throw new Error(`addMinter on token ${token} reverted in ${hash}`);
    }
  } finally {
    await cheatCodes.eth.stopImpersonating(ownerAddress);
  }
}
