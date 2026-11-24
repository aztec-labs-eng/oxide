import type { Address, PublicClient, WalletClient } from 'viem';

import { ForwardingTableAbi, ForwardingTableBytecode } from '../artifacts.js';
import { deployContract } from './deploy_contract.js';
import type { SIPAFactories } from './deploy_sipa_factory.js';

/**
 * The sweep tip of each SIPA type in a forwarding table row, in the units of the row's token. The relayer gets the tip
 * from each sweep.
 *
 * The tips are different because the sweeps are different: a registration writes two registries, deploys the owner's
 * 4337 account and notifies the name portal, but a plain deposit does none of these. The registration tip is the
 * relayer's part of the registration fee; the FPC funder gets the remainder.
 */
export const DEPOSIT_SWEEP_FEE = 250_000_000_000_000_000n;
export const REGISTRATION_SWEEP_FEE = 500_000_000_000_000_000n;
export const ADD_PASSKEY_SWEEP_FEE = 350_000_000_000_000_000n;

/** The fees of the SIPAs of one factory in a forwarding table row. `IForwardingTable.FactoryFees`. */
export interface ForwardingTableFactoryFees {
  sipaFactory: Address;
  beneficiaryFee: bigint;
  sweepTip: bigint;
}

/** One row that the forwarding table constructor lists. `IForwardingTable.InitialRow`. */
export interface ForwardingTableInitialRow {
  token: Address;
  portal: Address;
  factories: ForwardingTableFactoryFees[];
}

/** Each factory of `sipaFactories` with its default sweep tip and no beneficiary fee. */
export function defaultForwardingTableFees(sipaFactories: Partial<SIPAFactories>): ForwardingTableFactoryFees[] {
  const tips: [Address | undefined, bigint][] = [
    [sipaFactories.depositSIPAFactory, DEPOSIT_SWEEP_FEE],
    [sipaFactories.registrationSIPAFactory, REGISTRATION_SWEEP_FEE],
    [sipaFactories.addPasskeySIPAFactory, ADD_PASSKEY_SWEEP_FEE],
  ];
  return tips.flatMap(([sipaFactory, sweepTip]) =>
    sipaFactory ? [{ sipaFactory, beneficiaryFee: 0n, sweepTip }] : [],
  );
}

/**
 * Deploy a forwarding table for one rollup version. Each SIPA factory pins its table, so deploy the table before the
 * factories with no `rows`, then list each token with `addForwardingTableRow`. Each row's portal must hold the row's
 * token and have the table's rollup version.
 */
export function deployForwardingTable(
  walletClient: WalletClient,
  publicClient: PublicClient,
  args: { owner: Address; rollupVersion: bigint; beneficiary: Address; rows: ForwardingTableInitialRow[] },
): Promise<Address> {
  return deployContract(walletClient, publicClient, ForwardingTableAbi, ForwardingTableBytecode, [args]);
}

/**
 * List `token` in `forwardingTable` with `portal` and the `fees` of each factory. The table is append-only, so a token
 * that the table lists already reverts. `walletClient` must sign as the table's owner.
 */
export async function addForwardingTableRow(
  walletClient: WalletClient,
  publicClient: PublicClient,
  forwardingTable: Address,
  row: ForwardingTableInitialRow,
): Promise<void> {
  const hash = await walletClient.writeContract({
    address: forwardingTable,
    abi: ForwardingTableAbi,
    functionName: 'addRow',
    args: [row.token, row.portal, row.factories],
  } as never);
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') {
    throw new Error(`ForwardingTable.addRow(${row.token}) reverted in tx ${hash}`);
  }
}

/**
 * List `fees` for `token` in `forwardingTable`, which already lists the token. The table is append-only, so a factory
 * that the row lists already reverts. `walletClient` must sign as the table's owner.
 */
export async function addForwardingTableFactories(
  walletClient: WalletClient,
  publicClient: PublicClient,
  forwardingTable: Address,
  token: Address,
  fees: ForwardingTableFactoryFees[],
): Promise<void> {
  const hash = await walletClient.writeContract({
    address: forwardingTable,
    abi: ForwardingTableAbi,
    functionName: 'addFactories',
    args: [token, fees],
  } as never);
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') {
    throw new Error(`ForwardingTable.addFactories(${token}) reverted in tx ${hash}`);
  }
}
