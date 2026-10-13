import { type Abi, type Address, getAddress } from 'viem';

/** An ABI and the address it describes. The ABI is untrusted: a verified source proves the code, not the intent. */
export interface AbiSource {
  address: Address;
  abi: Abi;
  /** Where the ABI came from, for the review. */
  origin: string;
}

/**
 * Fetches the ABI of a contract with verified source from Sourcify. Throws when Sourcify has no verified match.
 * The result goes to the model as data and to the verifier as the only ABI that it encodes against.
 */
export async function fetchSourcifyAbi(
  chainId: number,
  address: Address,
  fetchFn: typeof fetch = fetch,
  baseUrl = 'https://sourcify.dev/server',
): Promise<AbiSource> {
  const checksummed = getAddress(address);
  const response = await fetchFn(`${baseUrl}/v2/contract/${chainId}/${checksummed}?fields=abi`);
  if (!response.ok) {
    throw new Error(`Sourcify has no verified source for ${checksummed} on chain ${chainId} (${response.status}).`);
  }
  const body: any = await response.json();
  if (!Array.isArray(body?.abi) || !body?.match) {
    throw new Error(`Sourcify returned no ABI for ${checksummed}.`);
  }
  return { address: checksummed, abi: body.abi as Abi, origin: `sourcify (${body.match})` };
}
