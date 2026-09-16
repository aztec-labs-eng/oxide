import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';

import { describe, expect, it } from '@jest/globals';

import { decodeRequest, encodeEncryptedRequest, encodeErrorResponse } from './codec.js';

describe('encrypted request envelope', () => {
  const payload = Buffer.from('sealed bytes');

  it('round-trips a context label', async () => {
    const context = {
      l1Portal: EthAddress.random(),
      l1ChainId: 11155111n,
      l2Portal: await AztecAddress.random(),
      rollupVersion: 2n,
    };
    const decoded = await decodeRequest(encodeEncryptedRequest(payload, context));
    expect(decoded.kind).toBe('encrypted');
    if (decoded.kind !== 'encrypted') {
      return;
    }
    expect(decoded.payload).toEqual(payload);
    expect(decoded.context?.l1Portal.equals(context.l1Portal)).toBe(true);
    expect(decoded.context?.l1ChainId).toBe(context.l1ChainId);
    expect(decoded.context?.l2Portal.equals(context.l2Portal)).toBe(true);
    expect(decoded.context?.rollupVersion).toBe(context.rollupVersion);
  });

  it('decodes without a context label', async () => {
    const decoded = await decodeRequest(encodeEncryptedRequest(payload));
    expect(decoded.kind).toBe('encrypted');
    if (decoded.kind !== 'encrypted') {
      return;
    }
    expect(decoded.context).toBeUndefined();
  });

  it('drops unknown outer fields instead of rejecting them', async () => {
    const env = { ...JSON.parse(encodeEncryptedRequest(payload)), apiKey: 'proxy-only-secret' };
    const decoded = await decodeRequest(JSON.stringify(env));
    expect(decoded).toEqual({ kind: 'encrypted', payload, context: undefined });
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
