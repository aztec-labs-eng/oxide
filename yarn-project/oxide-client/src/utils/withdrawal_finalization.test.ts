import { EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { PRIVATE_LOG_SIZE_IN_FIELDS } from '@aztec/constants';
import { Buffer32 } from '@aztec/foundation/buffer';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { BlockHash } from '@aztec/stdlib/block';
import { PrivateLog, SiloedTag, Tag } from '@aztec/stdlib/logs';
import { TxEffect, TxHash } from '@aztec/stdlib/tx';

import { computeSignerApprovalLeafSlot, computeWithdrawMessageHash } from '@oxide/oxide-lib/hash.js';
import { TEE_METADATA_DA_TAG } from '@oxide/oxide-lib/oxide_constants.gen.js';
import { type PortalContext, type SecpPublicKey, TEEMetadata } from '@oxide/oxide-lib/types.js';

import { beforeAll, describe, expect, it, jest } from '@jest/globals';

// Mock only the heavy ancestry-hints producer; the SUT's key-selection, extractMetadata and the real
// fetchSignerApprovalWitness (which calls node.getPublicDataWitness) stay live so we can observe the slot.
const produceArchivedTxEffectsHints = jest.fn();
jest.unstable_mockModule('../produce_tx_effects_hints.js', () => ({ produceArchivedTxEffectsHints }));

let signWithdrawFinalization: typeof import('./withdrawal.js').signWithdrawFinalization;
beforeAll(async () => {
  ({ signWithdrawFinalization } = await import('./withdrawal.js'));
});

const randomPublicKey = (): SecpPublicKey => ({ x: Buffer32.random(), y: Buffer32.random() });

async function burnEffectForSigner(signer: SecpPublicKey, l2Token: AztecAddress): Promise<TxEffect> {
  const siloedTag = (await SiloedTag.computeFromTagAndApp(new Tag(new Fr(TEE_METADATA_DA_TAG)), l2Token)).value;
  const payload = TEEMetadata.fromPublicKey(signer, new BlockHash(Fr.random())).toFields();
  const fields = Array.from({ length: PRIVATE_LOG_SIZE_IN_FIELDS }, () => Fr.ZERO);
  fields[0] = siloedTag;
  payload.forEach((f, i) => (fields[i + 1] = f));
  const effect = TxEffect.empty();
  effect.privateLogs = [new PrivateLog(fields as PrivateLog['fields'], 1 + payload.length)];
  return effect;
}

describe('signWithdrawFinalization signer-approval witness', () => {
  it('fetches the witness for the burn-creation signer, not the finalizing signer', async () => {
    const l2Token = await AztecAddress.random();
    const burnSigner = randomPublicKey();
    const finalizingSigner = randomPublicKey();

    produceArchivedTxEffectsHints.mockResolvedValue({
      txEffectsHints: { txBlockHeader: { hash: () => Promise.resolve(BlockHash.random()) } },
    } as never);

    const burnEffect = await burnEffectForSigner(burnSigner, l2Token);
    const getPublicDataWitness = jest.fn(() => Promise.resolve({}) as never);
    const node = {
      getBlockHashMembershipWitness: jest.fn(() => Promise.resolve({}) as never),
      getTxEffect: jest.fn(() => Promise.resolve({ data: burnEffect }) as never),
      getPublicDataWitness,
    };

    const portal = { address: EthAddress.random(), getRollupVersion: () => Promise.resolve(1n), getChainId: () => 1 };
    const portalContext: PortalContext = {
      l2Portal: l2Token,
      l1Portal: portal.address,
      rollupVersion: 1n,
      l1ChainId: 1,
    };

    // Finalizing signer B, distinct from the burn-side signer A named in the effects.
    const signer = {
      publicKey: finalizingSigner,
      signWithdrawalFinalization: jest.fn((input: { withdrawal: Parameters<typeof computeWithdrawMessageHash>[1] }) =>
        Promise.resolve({
          withdrawalId: Buffer32.ZERO,
          messageHash: computeWithdrawMessageHash(portalContext, input.withdrawal),
          finalDigest: Buffer32.ZERO,
          signature: {},
        }),
      ),
    };

    await signWithdrawFinalization({ portal, node, signer, l2Token } as never, {
      txHash: TxHash.random(),
      anchorBlockHash: BlockHash.random(),
      withdrawalSignature: {} as never,
      archive: { root: Fr.random(), witnessReferenceBlockNumber: 1 } as never,
      l1Recipient: EthAddress.random(),
      amount: 100n,
      processorTip: 0n,
      proverTip: 0n,
      randomness: Fr.random(),
    });

    expect(getPublicDataWitness).toHaveBeenCalledTimes(1);
    const fetchedSlot = getPublicDataWitness.mock.calls[0]![1] as Fr;
    expect(fetchedSlot.equals(await computeSignerApprovalLeafSlot(l2Token, burnSigner))).toBe(true);
    expect(fetchedSlot.equals(await computeSignerApprovalLeafSlot(l2Token, finalizingSigner))).toBe(false);
  });
});
