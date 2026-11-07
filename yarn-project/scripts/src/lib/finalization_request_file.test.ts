import { Fr } from '@aztec-labs/aztec.js/fields';
import { PRIVATE_LOG_SIZE_IN_FIELDS } from '@aztec-labs/constants';
import { BlockNumber, SlotNumber } from '@aztec-labs/foundation/branded-types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { BlockHash } from '@aztec-labs/stdlib/block';
import { PrivateLog, SiloedTag, Tag } from '@aztec-labs/stdlib/logs';
import { TxEffect, TxHash } from '@aztec-labs/stdlib/tx';

import type { ChainDataSource } from '@oxide/oxide-client/chain_data_source.js';
import type { WithdrawalInTx } from '@oxide/oxide-client/withdrawal_in_tx.js';
import { computeWithdrawMessageHash } from '@oxide/oxide-lib/hash.js';
import { TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG } from '@oxide/oxide-lib/oxide_constants.gen.js';
import {
  StablecoinWithdrawalRoute,
  encodeStablecoinWithdrawalPayload,
} from '@oxide/oxide-lib/stablecoin_withdrawal_executor.js';
import type { PortalDomain } from '@oxide/oxide-lib/types.js';
import { toOutboxWithdrawal } from '@oxide/oxide-lib/withdrawal_finalization_data.js';

import { beforeAll, describe, expect, it } from '@jest/globals';

import { exportFinalizationRequest, importFinalizationRequest } from './finalization_request_file.js';

let portal: PortalDomain;

beforeAll(async () => {
  portal = {
    l1Portal: EthAddress.random(),
    l1ChainId: 31337n,
    l2Token: await AztecAddress.random(),
    teeRegistry: EthAddress.random(),
    rollupVersion: 7n,
  };
});

function withdrawal(): WithdrawalInTx {
  return {
    txHash: TxHash.random(),
    finalizationData: {
      executor: EthAddress.fromNumber(1),
      amount: 1000n,
      proverTip: 10n,
      randomness: Fr.random(),
      withdrawalSignature: { rHi: new Fr(1n), rLo: new Fr(2n), sHi: new Fr(3n), sLo: new Fr(4n) },
      userPayload: encodeStablecoinWithdrawalPayload({
        route: StablecoinWithdrawalRoute.DAI,
        recipient: EthAddress.fromNumber(5),
        daiForGas: 0n,
        minOut: 0n,
        recoveryCommitment: `0x00${'ab'.repeat(31)}`,
        relayerTip: 3n,
      }),
    },
  };
}

/** A chain with one tx: the initiation tx of `w`, which attests and sends its withdrawal message. */
async function chainWith(w: WithdrawalInTx): Promise<Pick<ChainDataSource, 'getTxEffect'>> {
  const messageHash = computeWithdrawMessageHash(portal, toOutboxWithdrawal(w.finalizationData));
  const fields = Array.from({ length: PRIVATE_LOG_SIZE_IN_FIELDS }, () => Fr.ZERO);
  fields[0] = (
    await SiloedTag.computeFromTagAndApp(new Tag(new Fr(TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG)), portal.l2Token)
  ).value;
  fields[1] = messageHash;
  const effect = TxEffect.empty();
  effect.privateLogs = [new PrivateLog(fields as PrivateLog['fields'], 2)];
  effect.l2ToL1Msgs = [messageHash];
  const indexed = {
    data: effect,
    l2BlockNumber: BlockNumber(1),
    l2BlockHash: BlockHash.ZERO,
    txIndexInBlock: 0,
    slotNumber: SlotNumber(1),
  };
  return { getTxEffect: (txHash: TxHash) => Promise.resolve(txHash.equals(w.txHash) ? indexed : undefined) };
}

describe('finalization request file', () => {
  it('exports and imports a withdrawal', async () => {
    const exportedWithdrawal = withdrawal();
    const exported = exportFinalizationRequest(exportedWithdrawal, portal.l2Token);
    const imported = await importFinalizationRequest({ chain: await chainWith(exportedWithdrawal), portal, exported });
    expect(imported.txHash.equals(exportedWithdrawal.txHash)).toBe(true);
    expect(imported.finalizationData).toEqual(exportedWithdrawal.finalizationData);
  });

  it('rejects a request that is not a hex byte string', async () => {
    const exportedWithdrawal = withdrawal();
    const exported = exportFinalizationRequest(exportedWithdrawal, portal.l2Token);
    await expect(
      importFinalizationRequest({
        chain: await chainWith(exportedWithdrawal),
        portal,
        exported: { ...exported, request: `${exported.request}z` },
      }),
    ).rejects.toThrow(/hex/);
  });
});
