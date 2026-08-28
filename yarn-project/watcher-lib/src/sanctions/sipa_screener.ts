import type { EthAddress } from '@aztec/foundation/eth-address';

export type SipaAddresses = { sipa: EthAddress; recoveryAddress: EthAddress };

export type FindFunders = (sipa: EthAddress) => Promise<EthAddress[]>;

export interface SipaScreener {
  isSanctioned(addresses: SipaAddresses): Promise<boolean>;
}
