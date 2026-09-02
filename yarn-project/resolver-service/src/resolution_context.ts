import { type Hex, encodeAbiParameters, keccak256, parseAbiParameters } from 'viem';

import type { NameRegistration } from './registry_reads.js';

/**
 * Hash of every registry value a resolution proof and its SIPA depend on: the user public key, the user L2 address
 * and rollup version, the operator public key, the Oxide portal, and the deposit fee store.
 *
 * A cache row carries the hash of the context it was proved under. A resolve pops only rows whose hash matches what
 * the registry says now, so a registry change makes the pre-issued rows unservable instead of wrong: the resolve
 * falls back to proving inline and the stale rows expire.
 */
export function contextHash(registration: NameRegistration): Hex {
  const { user, resolverOperator } = registration;
  return keccak256(
    encodeAbiParameters(parseAbiParameters('uint256,uint256,bytes32,uint256,uint256,uint256,address,address'), [
      user.publicKey.x,
      user.publicKey.y,
      user.l2Address,
      user.rollupVersion,
      resolverOperator.publicKey.x,
      resolverOperator.publicKey.y,
      resolverOperator.oxidePortal,
      resolverOperator.depositFeeStore,
    ]),
  );
}
