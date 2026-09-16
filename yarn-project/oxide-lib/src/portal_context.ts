import { toBufferBE } from '@aztec/foundation/bigint-buffer';

import type { PortalContext } from './types.js';

/**
 * Canonical byte encoding of a portal context: l1Portal (20 bytes) ‖ l1ChainId (32) ‖ l2Portal (32) ‖
 * rollupVersion (32), all big-endian.
 */
export function serializePortalContext(context: PortalContext): Buffer {
  return Buffer.concat([
    context.l1Portal.toBuffer(),
    toUint256BE('l1ChainId', context.l1ChainId),
    context.l2Portal.toBuffer(),
    toUint256BE('rollupVersion', context.rollupVersion),
  ]);
}

/** Whether two contexts name the same portal. */
export function portalContextEquals(a: PortalContext, b: PortalContext): boolean {
  return serializePortalContext(a).equals(serializePortalContext(b));
}

function toUint256BE(name: string, value: bigint): Buffer {
  if (value < 0n || value >= 2n ** 256n) {
    throw new Error(`portal context ${name} out of range for 32-byte encoding: ${value}`);
  }
  return toBufferBE(value, 32);
}
