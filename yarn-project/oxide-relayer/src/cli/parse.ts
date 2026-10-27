import { EthAddress } from '@aztec-labs/foundation/eth-address';

/** Parse a comma-separated list of L1 addresses from CLI/env input. `label` names the option in errors. */
export function parseEthAddresses(value: string, label: string): EthAddress[] {
  const addresses = parseCsv(value).map(address => {
    if (!EthAddress.isAddress(address)) {
      throw new Error(`${label} has an invalid address: ${address}.`);
    }
    return EthAddress.fromString(address);
  });
  if (addresses.length === 0) {
    throw new Error(`${label} must include at least one address.`);
  }
  return addresses;
}

/** Parse a comma-separated list of `token=price` L1 address pairs. `label` names the option in errors. */
export function parseTokenUsdPrices(value: string, label: string): { token: EthAddress; price: EthAddress }[] {
  const pairs = parseCsv(value).map(pair => {
    const [token, price, ...extra] = pair.split('=').map(v => v.trim());
    if (!token || !price || extra.length > 0 || !EthAddress.isAddress(token) || !EthAddress.isAddress(price)) {
      throw new Error(`${label} has an invalid token=price pair: ${pair}.`);
    }
    return { token: EthAddress.fromString(token), price: EthAddress.fromString(price) };
  });
  if (pairs.length === 0) {
    throw new Error(`${label} must include at least one token=price pair.`);
  }
  return pairs;
}

/** Parse comma-separated CLI/env list values. Empty segments are ignored so trailing commas are harmless. */
export function parseCsv(value: string | undefined): string[] {
  if (!value) {
    return [];
  }
  return value
    .split(',')
    .map(v => v.trim())
    .filter(Boolean);
}
