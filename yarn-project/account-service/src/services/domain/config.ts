import type { Address, LocalAccount } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { optionalEnv, requireAddress, requireHex32, requireNumber } from '../../env.js';

/** The registry's `domainOwner`, and whether this deployment can sign as it. */
export type DomainOwner = {
  address: Address;
  /** Absent where the owner is external — an address we were handed, whose key we do not hold. */
  signer?: LocalAccount;
};

export type DomainConfig = {
  chainId: number;
  /** AccountRegistry whose domain owner is `domainOwner`. */
  accountRegistry: Address;
  /** Signs AccountRegistry NameClaim authorizations, where this deployment holds the key. */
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

/**
 * The key on an env that holds its own domain owner, the address alone where the owner is external. Exactly
 * one, because the two disagreeing is how a service ends up reporting one owner and signing as another.
 */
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
