import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { BatchCall } from '@aztec-labs/aztec.js/contracts';
import { Fr } from '@aztec-labs/aztec.js/fields';
import type { AztecNode } from '@aztec-labs/aztec.js/node';
import { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { retryUntil } from '@aztec-labs/foundation/retry';
import { TxHash } from '@aztec-labs/stdlib/tx';

import {
  OxidePortalContract,
  TestERC20Abi,
  getSipaSweeps,
  readRegistrationController,
  readRegistrationFee,
  readRegistrationMin,
  resolveName,
} from '@oxide/l1-contracts';
import { MAINNET_USDC } from '@oxide/l1-contracts/deposit_tokens.js';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';
import { broadcastL1Operation } from '@oxide/oxide-client/broadcaster.js';
import {
  buildPlainWithdrawal,
  readPlainWithdrawalFee,
} from '@oxide/oxide-client/executors/plain_withdrawal_executor.js';
import { FleetSigner } from '@oxide/oxide-client/fleet_signer.js';
import { submit } from '@oxide/oxide-client/l2_operations.js';
import { fetchSipaEvents, notifySipaRecipient } from '@oxide/oxide-client/sipa_events.js';
import { buildSpendMetadata } from '@oxide/oxide-client/spend_metadata.js';
import { deriveRecoveryCommitment } from '@oxide/oxide-lib/sipa_recovery.js';

import { createPublicClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { mainnet } from 'viem/chains';
import { namehash } from 'viem/ens';

import { prepareRegistrationSipa } from '../test_utils/deposit/identity_sweeps.js';
import { L1_RPC, TEE_RPC, devKey } from './config.js';
import { type LocalDeployment, fundToken } from './deploy.js';
import type { LocalNetwork } from './network.js';

export interface SmokeNetwork extends Pick<LocalNetwork, 'wallet' | 'accounts' | 'accountData'> {
  node: AztecNode;
}

export type SmokeDeployment = Pick<
  LocalDeployment,
  | 'bridges'
  | 'names'
  | 'accountFactory'
  | 'implementations'
  | 'table'
  | 'client'
  | 'operationExecutor'
  | 'broadcaster'
  | 'rollupVersion'
>;

/** Exercise registration, real gateway proof, mainnet token routing, TEE signing, and relayed withdrawal. */
export async function smokeDeployment(network: SmokeNetwork, deployment: SmokeDeployment) {
  const client = createPublicClient({ chain: mainnet, transport: http(L1_RPC), pollingInterval: 250 });
  const bridge = deployment.bridges.find(
    bridge => bridge.token.toLowerCase() === '0x6b175474e89094c44da98b954eedeac495271d0f',
  );
  if (!bridge) {
    throw new Error('The standard smoke test requires the DAI bridge');
  }
  const controller = await readRegistrationController(client, deployment.names.nameRegistry);
  const [registrationFee, registrationMin] = await Promise.all([
    readRegistrationFee(client, controller),
    readRegistrationMin(client, controller),
  ]);
  const token = OxideTokenContract.at(AztecAddress.fromStringUnsafe(bridge.l2Token), network.wallet);
  const broadcaster = BroadcasterContract.at(AztecAddress.fromStringUnsafe(deployment.broadcaster), network.wallet);
  const recipient = network.accounts[0].address;
  const fromBlock = await client.getBlockNumber();
  const fromL2Block = BlockNumber((await network.node.getBlockNumber()) + 1);
  const name = `local-${Date.now()}.oxide.eth`;
  console.log(`Registering ${name} through the relayer`);
  const fixture = await prepareRegistrationSipa(client, {
    chainId: 1,
    contracts: { ...deployment.names, accountFactory: deployment.accountFactory },
    domainOwner: privateKeyToAccount(devKey(3)),
    nonce: BigInt(Date.now()),
    implementation: deployment.implementations.registrationSIPAImplementation,
    forwardingTable: deployment.table,
    resolverOperator: deployment.client.account.address,
    depositSubsidy: bridge.depositSubsidy,
    operationExecutor: deployment.operationExecutor,
    token: bridge.token,
    recoveryCommitment: deriveRecoveryCommitment(Fr.random(), EthAddress.fromString(deployment.client.account.address)),
    rollupVersion: BigInt(deployment.rollupVersion),
    recipient,
    name,
    nameHash: namehash(name),
    fee: registrationFee,
    beneficiary: bridge.fpcFunder,
  });
  const registrationAmount = registrationMin + registrationFee;
  await fundToken(
    bridge.token,
    fixture.sipa,
    registrationAmount > 100n * 10n ** 18n ? registrationAmount : 100n * 10n ** 18n,
  );
  await new BatchCall(network.wallet, [
    notifySipaRecipient(token, recipient, {
      sharedSecretSalt: fixture.sharedSecretSalt,
      resweepable: false,
      intentHash: fixture.intentHash,
    }),
    broadcastL1Operation(broadcaster, fixture.operation),
  ]).send({ from: recipient });
  await retryUntil(
    async () => (await getSipaSweeps(client, fixture.sipa, fromBlock))[0],
    'registration relayed',
    300,
    1,
  );
  const sipa = await resolveName(client, deployment.names.sipaResolver, name);
  console.log(`Resolver proof verified; depositing 100 USDC to ${sipa}`);
  await fundToken(MAINNET_USDC.toString(), sipa, 100n * 10n ** 6n);
  const sweep = await retryUntil(
    async () => (await getSipaSweeps(client, sipa, fromBlock))[0],
    'USDC swapped and deposited',
    300,
    1,
  );
  const event = await retryUntil(
    async () =>
      (await fetchSipaEvents(network.wallet, token.address, recipient, { fromBlock: fromL2Block })).find(
        item => !item.sharedSecretSalt.equals(fixture.sharedSecretSalt),
      ),
    'resolver L2 notification',
    180,
    1,
  );
  await retryUntil(
    async () => {
      try {
        await token.methods
          .store_deposit(new Fr(sweep.index), sweep.amount, recipient, event.sharedSecretSalt)
          .simulate({ from: recipient });
        return true;
      } catch {
        return false;
      }
    },
    'deposit message on L2',
    180,
    1,
  );
  const signer = await FleetSigner.connect(TEE_RPC, new OxidePortalContract(deployment.client, bridge.portal));
  console.log('USDC settled into DAI; transferring 10 DAI on L2 through the TEE');
  const context = { wallet: network.wallet, chain: network.node };
  const metadataFor = (owner: AztecAddress, creationTxHash: TxHash) => {
    const account = network.accountData.find(data => data.address.equals(owner));
    if (!account) {
      throw new Error('Smoke test does not own the spent note');
    }
    return buildSpendMetadata({ ...account, creationTxHash });
  };
  const resolveSpendMetadata = (note: { owner: AztecAddress; creationTxHash: TxHash }) =>
    metadataFor(note.owner, note.creationTxHash);
  await submit(context, recipient, {
    contract: token,
    signer,
    operations: [{ kind: 'transfer', from: recipient, to: network.accounts[1].address, amount: 10n * 10n ** 18n }],
    resolveSpendMetadata,
    resolveDepositSpendMetadata: owner => metadataFor(owner, TxHash.zero()),
  });
  const destination = privateKeyToAccount(devKey(7)).address;
  const before = await client.readContract({
    address: bridge.token,
    abi: TestERC20Abi,
    functionName: 'balanceOf',
    args: [destination],
  });
  const executorAddress = EthAddress.fromString(bridge.plainWithdrawalExecutor);
  const executor = { address: executorAddress, fee: await readPlainWithdrawalFee(client, executorAddress) };
  const withdrawal = buildPlainWithdrawal({
    from: network.accounts[1].address,
    executor,
    recipient: EthAddress.fromString(destination),
    amount: 5n * 10n ** 18n,
    proverTip: 0n,
    relayerTip: 10n ** 18n,
    finalizationRequestBroadcastParams: {
      broadcaster,
      portal: EthAddress.fromString(bridge.portal),
      payoutToken: EthAddress.fromString(bridge.token),
    },
  });
  console.log('Transferring 5 DAI from L2 to L1 through the relayer');
  const initiation = await submit(context, network.accounts[1].address, {
    contract: token,
    signer,
    operations: [withdrawal],
    resolveSpendMetadata,
  });
  const expected = 5n * 10n ** 18n - executor.fee - 10n ** 18n;
  await retryUntil(
    async () =>
      (await client.readContract({
        address: bridge.token,
        abi: TestERC20Abi,
        functionName: 'balanceOf',
        args: [destination],
      })) -
        before ===
      expected,
    'withdrawal paid on L1',
    600,
    1,
  );
  return {
    name,
    sipa,
    usdcDeposited: '100',
    daiCredited: sweep.amount.toString(),
    transferred: '10 DAI',
    withdrawalTx: initiation.receipt.txHash.toString(),
    daiReceived: expected.toString(),
  };
}
