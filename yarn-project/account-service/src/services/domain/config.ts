import type { Address, LocalAccount } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { optionalEnv, requireAddress, requireHex32, requireNumber } from '../../env.js';

export type DomainOwner = {
  address: Address;
  signer?: LocalAccount;
};

export type DomainConfig = {
  chainId: number;
  accountRegistry: Address;
  domainOwner: DomainOwner;
  /** Seconds a signed NameClaim stays valid; its `deadline` is now + this. */
  validityWindowSeconds: number;
};

export function loadDomainConfig(): DomainConfig {
  return {
    chainId: requireNumber('OXIDE_ACCOUNT_CHAIN_ID'),
    accountRegistry: requireAddress('OXIDE_ACCOUNT_REGISTRY'),
    domainOwner: loadDomainOwner(),
    validityWindowSeconds: parseInt(optionalEnv('OXIDE_ACCOUNT_DOMAIN_VALIDITY_WINDOW_SECONDS') ?? '3600', 10),
  };
}

function loadDomainOwner(): DomainOwner {
  const key = optionalEnv('OXIDE_ACCOUNT_DOMAIN_OWNER_PRIVATE_KEY');
  const address = optionalEnv('OXIDE_ACCOUNT_DOMAIN_OWNER');
  if (key && address) {
    throw new Error('set OXIDE_ACCOUNT_DOMAIN_OWNER_PRIVATE_KEY or OXIDE_ACCOUNT_DOMAIN_OWNER, not both');
  }
  if (key) {
    const signer = privateKeyToAccount(requireHex32('OXIDE_ACCOUNT_DOMAIN_OWNER_PRIVATE_KEY'));
    return { address: signer.address, signer };
  }
  if (address) {
    return { address: requireAddress('OXIDE_ACCOUNT_DOMAIN_OWNER') };
  }
  throw new Error('missing OXIDE_ACCOUNT_DOMAIN_OWNER_PRIVATE_KEY or OXIDE_ACCOUNT_DOMAIN_OWNER');
}
