import type { Address, LocalAccount } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { optionalEnv, requireAddress, requireHex32, requireNumber } from '../../env.js';

export type DomainConfig = {
  chainId: number;
  /** AccountRegistry whose domain owner is the `domainOwner` key. */
  accountRegistry: Address;
  /** Signs AccountRegistry NameClaim authorizations. */
  domainOwner: LocalAccount;
  /** Seconds a signed NameClaim stays valid; its `deadline` is now + this. */
  validityWindowSeconds: number;
};

export function loadDomainConfig(): DomainConfig {
  return {
    chainId: requireNumber('OXIDE_ACCOUNT_CHAIN_ID'),
    accountRegistry: requireAddress('OXIDE_ACCOUNT_REGISTRY'),
    domainOwner: privateKeyToAccount(requireHex32('OXIDE_ACCOUNT_DOMAIN_OWNER_PRIVATE_KEY')),
    validityWindowSeconds: parseInt(optionalEnv('OXIDE_ACCOUNT_DOMAIN_VALIDITY_WINDOW_SECONDS') ?? '3600', 10),
  };
}
