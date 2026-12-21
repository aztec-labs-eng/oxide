import { Fr } from '@aztec-labs/aztec.js/fields';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { BlockHeader } from '@aztec-labs/stdlib/tx';

import { describe, expect, it } from '@jest/globals';

import {
  decodeRequest,
  encodeEncryptedRequest,
  encodeErrorResponse,
  parseParams,
  sealEncryptedRequest,
} from './codec.js';
import { generateEncryptionKeypair } from './encryption.js';
import type { PortalDomain, TokenOperation } from './types.js';

describe('encrypted request envelope', () => {
  const payload = Buffer.from('sealed bytes');

  it('round-trips a disclosed plaintext domain', async () => {
    const domain: PortalDomain = {
      l1Portal: EthAddress.random(),
      l2Token: await AztecAddress.random(),
      teeRegistry: EthAddress.random(),
      l1ChainId: 31337n,
      rollupVersion: 2n,
    };
    const decoded = await decodeRequest(encodeEncryptedRequest(payload, domain));
    expect(decoded.kind).toBe('encrypted');
    if (decoded.kind !== 'encrypted') {
      return;
    }
    expect(decoded.payload).toEqual(payload);
    expect(decoded.domain?.l1Portal.equals(domain.l1Portal)).toBe(true);
    expect(decoded.domain?.l2Token.equals(domain.l2Token)).toBe(true);
    expect(decoded.domain?.l1ChainId).toBe(domain.l1ChainId);
    expect(decoded.domain?.rollupVersion).toBe(domain.rollupVersion);
  });

  it('decodes without a disclosed domain', async () => {
    const decoded = await decodeRequest(encodeEncryptedRequest(payload));
    expect(decoded.kind).toBe('encrypted');
    if (decoded.kind !== 'encrypted') {
      return;
    }
    expect(decoded.domain).toBeUndefined();
  });

  it('drops unknown outer fields instead of rejecting them', async () => {
    const env = { ...JSON.parse(encodeEncryptedRequest(payload)), apiKey: 'proxy-only-secret' };
    const decoded = await decodeRequest(JSON.stringify(env));
    expect(decoded).toEqual({ kind: 'encrypted', payload, domain: undefined });
  });
});

describe('encodeErrorResponse', () => {
  it('passes a short message through unchanged', () => {
    const env = JSON.parse(encodeErrorResponse(new Error('boom')));
    expect(env).toEqual({ ok: false, error: 'boom' });
  });

  it('truncates an oversized message so the wire reply stays within limits', () => {
    const huge = 'x'.repeat(50_000);
    const env = JSON.parse(encodeErrorResponse(new Error(huge)));
    expect(env.ok).toBe(false);
    expect(env.error.length).toBeLessThan(huge.length);
    expect(env.error.endsWith('… [truncated]')).toBe(true);
  });

  it('falls back when reading the message itself throws', () => {
    const evil = new Error('placeholder');
    Object.defineProperty(evil, 'message', {
      get() {
        throw new RangeError('Cannot create a string longer than ...');
      },
    });
    const env = JSON.parse(encodeErrorResponse(evil));
    expect(env).toEqual({ ok: false, error: 'error message too large' });
  });

  it('stringifies non-Error values', () => {
    const env = JSON.parse(encodeErrorResponse('plain string'));
    expect(env).toEqual({ ok: false, error: 'plain string' });
  });
});

describe('sealEncryptedRequest domain disclosure', () => {
  it('discloses nothing by default, and the domain in plaintext on request', async () => {
    const enclave = await generateEncryptionKeypair();
    const domain = {
      l1Portal: EthAddress.random(),
      l2Token: await AztecAddress.random(),
      teeRegistry: EthAddress.random(),
      l1ChainId: 31337n,
      rollupVersion: 1n,
    };

    const bare = await sealEncryptedRequest(enclave.publicKey, 'getAttestation', undefined, domain);
    const bareDecoded = await decodeRequest(bare.body);
    expect(bareDecoded.kind).toBe('encrypted');
    if (bareDecoded.kind === 'encrypted') {
      expect(bareDecoded.domain).toBeUndefined();
    }

    const disclosed = await sealEncryptedRequest(enclave.publicKey, 'getAttestation', undefined, domain, {
      discloseDomain: true,
    });
    const disclosedDecoded = await decodeRequest(disclosed.body);
    expect(disclosedDecoded.kind).toBe('encrypted');
    if (disclosedDecoded.kind === 'encrypted') {
      expect(disclosedDecoded.domain?.l1Portal.equals(domain.l1Portal)).toBe(true);
      expect(disclosedDecoded.domain?.l1ChainId).toBe(domain.l1ChainId);
    }
  });
});

// The enclave runs the oxide-lib-tee original of this code against the @aztec-labs versions of oxide-lib-tee, and
// oxide-lib runs its copy against its own versions. The fixed values come from the enclave build. A failure means that
// the copy no longer computes what the enclave computes.
describe('wire format fixed vectors', () => {
  const hex = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
  const snapshot = { root: hex(0), nextAvailableLeafIndex: 0 };

  const FIXED_TOKEN_OPERATION = {
    anchorBlockHeader: {
      lastArchive: snapshot,
      state: {
        l1ToL2MessageTree: snapshot,
        partial: { noteHashTree: snapshot, nullifierTree: snapshot, publicDataTree: snapshot },
      },
      spongeBlobHash: hex(0),
      txEffectsTreeRoot: hex(0),
      globalVariables: {
        chainId: hex(0),
        version: hex(0),
        blockNumber: 0,
        slotNumber: hex(0),
        timestamp: '0',
        coinbase: '0x0000000000000000000000000000000000000000',
        feeRecipient: hex(0),
        gasFees: { feePerDaGas: '0', feePerL2Gas: '0' },
      },
      totalFees: hex(0),
      totalManaUsed: hex(0),
    },
    spentNotes: [],
    createdNotes: [
      {
        amount: '1000',
        owner: '0x132b613ca77c394cadf3e3af8913a5c43cf83a2bba2ca3c9aaa484c336b5cba9',
        randomness: hex(5),
      },
    ],
    deposits: [],
    withdrawals: [
      {
        executor: '0x3333333333333333333333333333333333333333',
        userPayloadHash: hex(6),
        amount: '250',
        proverTip: '3',
        randomness: hex(8),
      },
    ],
  };

  it('encodes a fixed token operation to the fixed wire form, and parses it back', async () => {
    const operation: TokenOperation = {
      anchorBlockHeader: BlockHeader.empty(),
      spentNotes: [],
      createdNotes: [
        {
          amount: 1000n,
          owner: AztecAddress.fromStringUnsafe('0x132b613ca77c394cadf3e3af8913a5c43cf83a2bba2ca3c9aaa484c336b5cba9'),
          randomness: new Fr(5),
        },
      ],
      deposits: [],
      withdrawals: [
        {
          executor: EthAddress.fromString('0x3333333333333333333333333333333333333333'),
          userPayloadHash: new Fr(6),
          amount: 250n,
          proverTip: 3n,
          randomness: new Fr(8),
        },
      ],
    };
    expect(JSON.parse(jsonStringify(operation))).toEqual(FIXED_TOKEN_OPERATION);
    const parsed = await parseParams('signTokenOperation', FIXED_TOKEN_OPERATION);
    expect(JSON.parse(jsonStringify(parsed))).toEqual(FIXED_TOKEN_OPERATION);
  });
});
