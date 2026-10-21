import { EthAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import type { TxHash } from '@aztec-labs/stdlib/tx';

import {
  SipaIntent,
  buildSipaDeployAndSweepOperation,
  depositPayoutTokenFor,
  encodeDepositIntentData,
  getSipaSweeps,
  predictSIPA,
  readForwardingTableRow,
  readSIPAImplementation,
} from '@oxide/l1-contracts';
import { broadcastL1Operation } from '@oxide/oxide-client/broadcaster_calls.js';
import { notifySipaRecipient } from '@oxide/oxide-client/sipa_event_calls.js';
import { L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';
import { computeRecipientCommitment } from '@oxide/oxide-lib/recipient_commitment.js';
import { deriveRecoveryCommitment } from '@oxide/oxide-lib/sipa_recovery.js';

import { type Address, type Hex, createWalletClient, erc20Abi, http, keccak256 } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { type AppConfig, readAppConfig, required } from '../app_config.js';
import { connectApp } from '../app_live.js';
import { type SelfSipa, pollUntil, sipaFundingAmount } from './probe.js';

export interface SelfSipaConfig extends AppConfig {
  funderKey: Hex;
  bridgedAmount: bigint;
  sweepTimeoutMs: number;
}

export function readSelfSipaConfig(env: NodeJS.ProcessEnv): SelfSipaConfig {
  return {
    ...readAppConfig(env),
    funderKey: required(env, 'OXIDE_PROBE_L1_FUNDER_KEY') as Hex,
    bridgedAmount: BigInt(env.OXIDE_PROBE_SIPA_BRIDGED_AMOUNT || 1),
    sweepTimeoutMs: Number(env.OXIDE_PROBE_SWEEP_TIMEOUT_SECONDS || 1200) * 1000,
  };
}

/**
 * A fresh deposit SIPA of the probe account, as the wallet derives a self-SIPA: a new shared secret salt, the deposit
 * intent to the probe account, and the funder as the recovery account. The salt is random, not ECDH-derived.
 */
export async function loadSelfSipa(config: SelfSipaConfig): Promise<SelfSipa<TxHash>> {
  const app = await connectApp(config);
  const { deployment: d, l1 } = app;
  const funder = privateKeyToAccount(config.funderKey);
  const sharedSecretSalt = Fr.random();
  const intentData = encodeDepositIntentData(
    (await computeRecipientCommitment(sharedSecretSalt, app.address)).toString() as Hex,
  );
  const intentHash = keccak256(intentData);
  const deployArgs = {
    implementation: await readSIPAImplementation(l1, d.sipaFactory as Address, SipaIntent.Deposit),
    intentHash,
    recoveryCommitment: deriveRecoveryCommitment(
      sharedSecretSalt,
      EthAddress.fromString(funder.address),
    ).toString() as Hex,
    rollupVersion: BigInt(d.rollupVersion),
    resweepable: true,
    forwardingTable: d.forwardingTable as Address,
  };
  const sipa = await predictSIPA(
    l1,
    d.sipaFactory as Address,
    deployArgs.implementation,
    intentHash,
    deployArgs.recoveryCommitment,
    deployArgs.rollupVersion,
    deployArgs.resweepable,
    deployArgs.forwardingTable,
  );
  const token = EthAddress.fromString(d.feeToken);
  const row = await readForwardingTableRow(l1, d.forwardingTable as Address, d.feeToken as Address, SipaIntent.Deposit);
  if (!row) {
    throw new Error(`Forwarding table ${d.forwardingTable} has no deposit row for ${d.feeToken}`);
  }
  const amount = sipaFundingAmount(row, config.bridgedAmount);
  const operation = buildSipaDeployAndSweepOperation({
    sipa,
    sweepArgs: { token: d.feeToken as Address, relayer: d.operationExecutor as Address, intentData, proofs: '0x' },
    depositSubsidy: d.depositSubsidy as Address | undefined,
    payoutToken: depositPayoutTokenFor(BigInt(d.chainId), token).toString() as Address,
    condition: L1OperationCondition.balance(token, EthAddress.fromString(sipa)),
    sipaFactory: d.sipaFactory as Address,
    intent: SipaIntent.Deposit,
    deployArgs,
  });

  return {
    async fund() {
      const wallet = createWalletClient({ account: funder, transport: http(config.l1RpcUrl) });
      const hash = await wallet.writeContract({
        address: d.feeToken as Address,
        abi: erc20Abi,
        functionName: 'transfer',
        args: [sipa, amount],
        chain: null,
      });
      const receipt = await l1.waitForTransactionReceipt({ hash });
      if (receipt.status !== 'success') {
        throw new Error(`Funding transfer ${hash} reverted`);
      }
      return receipt.blockNumber;
    },
    broadcast: () =>
      app.sender.send([
        notifySipaRecipient(app.token, app.address, { sharedSecretSalt, resweepable: true, intentHash }),
        broadcastL1Operation(app.broadcaster, operation),
      ]),
    mined: app.mined,
    swept: fromBlock =>
      pollUntil(async () => (await getSipaSweeps(l1, sipa, fromBlock)).length > 0, {
        timeoutMs: config.sweepTimeoutMs,
        intervalMs: 15_000,
        message: `No relayer swept SIPA ${sipa} in ${config.sweepTimeoutMs / 1000}s`,
      }),
  };
}
