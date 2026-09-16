import type { AztecAddress } from '@aztec/aztec.js/addresses';

import type { OxidePortalContract } from '@oxide/l1-contracts';
import type { PortalContext } from '@oxide/oxide-lib/types.js';

import { PermanentError } from '../errors.js';

/** Fetch the portal context and fail fast when the configured token is not the one the portal serves. */
export async function getPortalContextForToken(
  portal: OxidePortalContract,
  l2Token: AztecAddress,
): Promise<PortalContext> {
  const portalContext = await portal.getContext();
  if (!l2Token.equals(portalContext.l2Portal)) {
    throw new PermanentError(
      `Configured l2Token ${l2Token} does not match the portal's l2Portal ${portalContext.l2Portal}: the portal pins the token from its own storage, so the proof could never verify on L1`,
    );
  }
  return portalContext;
}
