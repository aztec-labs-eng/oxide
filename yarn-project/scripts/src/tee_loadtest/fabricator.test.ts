import { Fr } from '@aztec-labs/aztec.js/fields';
import { L1_TO_L2_MSG_TREE_HEIGHT } from '@aztec-labs/constants';
import { MembershipWitness } from '@aztec-labs/foundation/trees';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { EthAddress } from '@aztec-labs/stdlib/block';
import { BlockHeader } from '@aztec-labs/stdlib/tx';

import { type RpcMethod, decodeRequest, encodeRequest, parseParams } from '@oxide/oxide-lib/codec.js';
import { PortalLink, type TokenOperation } from '@oxide/oxide-lib/types.js';
import { LocalTeeSigner } from '@oxide/tee-enclave/signer.js';

import { describe, expect, it } from '@jest/globals';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { type HistoryFile, type Manifest, type OpClass, type Variant, loadCorpus, writeCorpus } from './corpus.js';
import { INPUT_UNIT_AMOUNT, buildDepositHistory, buildSpendHistory, globalsFrom } from './history.js';
import { type FabricatedRequest, assembleRequest } from './operation.js';
import { portalDomainFromEnv } from './portal_domain.js';

const { portalDomain } = portalDomainFromEnv();
const signer = LocalTeeSigner.random(PortalLink.from(portalDomain));

/** Dispatch table mirroring the enclave's, so a request is signed by exactly the RPC it names. */
const SIGN: Record<string, (s: LocalTeeSigner, params: never) => Promise<unknown>> = {
  signTokenOperation: (s, p) => s.signTokenOperation(p),
  signWithdrawalFinalization: (s, p) => s.signWithdrawalFinalization(p),
  signFrozenNotesRefundFinalization: (s, p) => s.signFrozenNotesRefundFinalization(p),
  signFrozenDepositRefundFinalization: (s, p) => s.signFrozenDepositRefundFinalization(p),
  signUnprocessedDepositRefundFinalization: (s, p) => s.signUnprocessedDepositRefundFinalization(p),
};

/** Round-trips a fabricated request through the wire codec (as the enclave sees it), then signs it. */
async function signViaCodec({ method, params }: FabricatedRequest): Promise<unknown> {
  const request = await decodeRequest(encodeRequest(method, params as never));
  if (request.kind !== 'plaintext') {
    throw new Error('expected plaintext request');
  }
  const parsed = await parseParams(method as RpcMethod, request.params);
  return await SIGN[method](signer, parsed as never);
}

async function variantFor(indexes: number[], notes = 0, withdrawals = 0): Promise<Variant> {
  return {
    indexes,
    noteRandomness: Array.from({ length: notes }, () => Fr.random()),
    withdrawalRandomness: Array.from({ length: withdrawals }, () => Fr.random()),
    l2Owner: await AztecAddress.random(),
    l1Recipient: EthAddress.random(),
    refundExecutor: EthAddress.random(),
  };
}

const spendHistory = (
  kind: 'spend' | 'frozen-notes-refund' | 'withdrawal-finalization',
  withdrawals = 0,
  domain = portalDomain,
) =>
  buildSpendHistory({
    portalDomain: domain,
    creationTxs: 2,
    notesPerTx: 3,
    targetBlobFields: 900,
    withdrawalsInCreationTx: withdrawals,
  }).then(h => ({ kind, ...h }) as HistoryFile);

const depositHistory = (kind: 'deposit' | 'frozen-deposit-refund' | 'unprocessed-deposit-refund') =>
  buildDepositHistory({ portalDomain, numDeposits: 4, amount: INPUT_UNIT_AMOUNT }).then(
    h => ({ kind, ...h }) as HistoryFile,
  );

describe('signTokenOperation classes', () => {
  it('signs a spend', async () => {
    const history = await spendHistory('spend');
    const output = (await signViaCodec(await assembleRequest(history, await variantFor([0, 4], 1)))) as {
      signatures: unknown[];
      requiredNullifiers: unknown[];
    };
    expect(output.signatures.length).toBe(1);
    expect(output.requiredNullifiers.length).toBe(2);
  }, 120_000);

  it('rejects a spend whose creation attestation names another l1 portal', async () => {
    const foreignDomain = { ...portalDomain, l1Portal: EthAddress.fromField(new Fr(0xf00)) };
    const history = await spendHistory('spend', 0, foreignDomain);
    await expect(signViaCodec(await assembleRequest(history, await variantFor([0, 4], 1)))).rejects.toThrow(
      /Signature verification failed/,
    );
  }, 120_000);

  it('rejects a spend whose creation signer is registered on another TeeRegistry', async () => {
    const foreignDomain = { ...portalDomain, teeRegistry: EthAddress.fromField(new Fr(0xf00)) };
    const history = await spendHistory('spend', 0, foreignDomain);
    const variant = await variantFor([0, 4], 1);
    const request = await assembleRequest(history, variant);
    await expect(signViaCodec(request)).rejects.toThrow(/L1->L2 message/);
  }, 120_000);

  it('rejects a spend whose registration witness names another leaf than the creation metadata', async () => {
    const history = await spendHistory('spend');
    const variant = await variantFor([0, 4], 1);
    const request = await assembleRequest(history, variant);
    const spend = (request.params as TokenOperation).spentNotes[0];
    const { leafIndex, siblingPath } = spend.signerRegistrationWitness;
    spend.signerRegistrationWitness = new MembershipWitness(L1_TO_L2_MSG_TREE_HEIGHT, leafIndex + 1n, siblingPath);
    await expect(signViaCodec(request)).rejects.toThrow(/L1->L2 message/);
  }, 120_000);

  it('signs a spend with many created notes and withdrawals', async () => {
    const history = await spendHistory('spend');
    const output = (await signViaCodec(await assembleRequest(history, await variantFor([0], 16, 8)))) as {
      signatures: unknown[];
      withdrawalSignatures: unknown[];
    };
    expect(output.signatures.length).toBe(16);
    expect(output.withdrawalSignatures.length).toBe(8);
  }, 120_000);

  it('signs a deposit funding notes and withdrawals', async () => {
    const history = await depositHistory('deposit');
    const output = (await signViaCodec(await assembleRequest(history, await variantFor([0, 1], 8, 2)))) as {
      signatures: unknown[];
      withdrawalSignatures: unknown[];
      requiredNullifiers: unknown[];
    };
    expect(output.signatures.length).toBe(8);
    expect(output.withdrawalSignatures.length).toBe(2);
    expect(output.requiredNullifiers.length).toBe(2);
  }, 60_000);

  it('signs a noop', async () => {
    const noop: HistoryFile = {
      kind: 'noop',
      portalDomain,
      anchorBlockHeader: BlockHeader.empty({ globalVariables: globalsFrom(portalDomain, 0) }),
    };
    const output = (await signViaCodec(await assembleRequest(noop, await variantFor([])))) as {
      signatures: unknown[];
    };
    expect(output.signatures.length).toBe(0);
  }, 60_000);
});

describe('refund and finalization classes', () => {
  it('signs a frozen-notes refund', async () => {
    const history = await spendHistory('frozen-notes-refund');
    const output = (await signViaCodec(await assembleRequest(history, await variantFor([0, 3])))) as {
      nullifiers: unknown[];
      signature: unknown;
    };
    expect(output.nullifiers.length).toBe(2);
    expect(output.signature).toBeDefined();
  }, 120_000);

  it('signs a frozen-deposit refund', async () => {
    const history = await depositHistory('frozen-deposit-refund');
    const output = (await signViaCodec(await assembleRequest(history, await variantFor([2])))) as {
      siloedNullifier: unknown;
      signature: unknown;
    };
    expect(output.siloedNullifier).toBeDefined();
    expect(output.signature).toBeDefined();
  }, 60_000);

  it('signs an unprocessed-deposit refund', async () => {
    const history = await depositHistory('unprocessed-deposit-refund');
    const output = (await signViaCodec(await assembleRequest(history, await variantFor([1])))) as {
      messageHash: unknown;
      signature: unknown;
    };
    expect(output.messageHash).toBeDefined();
    expect(output.signature).toBeDefined();
  }, 60_000);

  it('signs a withdrawal finalization', async () => {
    const history = await spendHistory('withdrawal-finalization', 2);
    const output = (await signViaCodec(await assembleRequest(history, await variantFor([0])))) as {
      withdrawalId: unknown;
      signature: unknown;
    };
    expect(output.withdrawalId).toBeDefined();
    expect(output.signature).toBeDefined();
  }, 120_000);

  it('rejects a withdrawal finalization whose creation signer is registered on another TeeRegistry', async () => {
    const foreignDomain = { ...portalDomain, teeRegistry: EthAddress.fromField(new Fr(0xf00)) };
    const history = await spendHistory('withdrawal-finalization', 2, foreignDomain);
    const variant = await variantFor([0]);
    const request = await assembleRequest(history, variant);
    await expect(signViaCodec(request)).rejects.toThrow(/L1->L2 message/);
  }, 120_000);
});

describe('corpus round-trip', () => {
  it.each<OpClass>(['spend', 'frozen-notes-refund', 'frozen-deposit-refund', 'unprocessed-deposit-refund'])(
    'survives write/load for %s',
    async opClass => {
      const history =
        opClass === 'spend' || opClass === 'frozen-notes-refund'
          ? await spendHistory(opClass)
          : await depositHistory(opClass as 'frozen-deposit-refund' | 'unprocessed-deposit-refund');
      const variant = await variantFor([1], opClass === 'spend' ? 1 : 0);
      const manifest: Manifest = {
        opClass,
        histories: 1,
        variantsPerHistory: 1,
        portalDomain: {},
        params: {},
        approxRequestBytes: 0,
      };
      const dir = mkdtempSync(join(tmpdir(), 'oxide-tee-loadtest-'));
      try {
        writeCorpus(dir, manifest, [history], [[variant]]);
        const corpus = await loadCorpus(dir);
        expect(await signViaCodec(await assembleRequest(corpus.histories[0], corpus.variants[0][0]))).toBeDefined();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    180_000,
  );
});
