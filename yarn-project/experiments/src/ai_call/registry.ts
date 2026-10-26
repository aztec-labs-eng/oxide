import { type Abi, type AbiParameter, type Address, erc4626Abi, getAddress, isAddress } from 'viem';

/** A token on the curated list. Output checks may name only these tokens. */
export interface CuratedToken {
  symbol: string;
  address: Address;
  decimals: number;
}

/** A Tier A protocol. The registry, not the model and not the contract, supplies its address and its ABI. */
export interface RegistryProtocol {
  /** The id the model uses to pick the protocol. */
  id: string;
  name: string;
  address: Address;
  abi: Abi;
  /** The function signatures the model may call, for example `deposit(uint256,address)`. */
  actions: string[];
  /** Curated values, such as a pool id. The model writes `$DATA:<name>` and sees only the names. */
  data?: Record<string, unknown>;
  /** Curated encodings of `bytes` arguments. The model writes `{"$encode": "<name>", "args": [...]}`. */
  encodings?: Record<string, readonly AbiParameter[]>;
  /** One-byte command codes for a command list. The model writes `$COMMANDS:<name>,<name>`. */
  commands?: Record<string, number>;
}

/** The curated data the wallet ships. It is a trust root: an error in it is an error in every check. */
export interface Registry {
  tokens: CuratedToken[];
  protocols: RegistryProtocol[];
}

/** Mainnet entries for the demo. A real wallet pins and reviews this list. */
export const MAINNET_REGISTRY: Registry = {
  tokens: [
    { symbol: 'DAI', address: '0x6B175474E89094C44Da98b954EedeAC495271d0F', decimals: 18 },
    { symbol: 'USDC', address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', decimals: 6 },
    { symbol: 'USDT', address: '0xdAC17F958D2ee523a2206206994597C13D831ec7', decimals: 6 },
    { symbol: 'WETH', address: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', decimals: 18 },
    { symbol: 'sDAI', address: '0x83F20F44975D03b1b09e64809B757c47f942BEeA', decimals: 18 },
  ],
  protocols: [
    {
      id: 'sdai',
      name: 'Savings DAI (ERC-4626 vault for DAI)',
      address: '0x83F20F44975D03b1b09e64809B757c47f942BEeA',
      abi: erc4626Abi,
      actions: ['deposit(uint256,address)'],
    },
  ],
};

export function findCuratedToken(registry: Registry, address: string): CuratedToken | undefined {
  if (!isAddress(address, { strict: false })) {
    return undefined;
  }
  return registry.tokens.find(token => getAddress(token.address) === getAddress(address));
}

/** The wallet resolves the output token the user picked by symbol. The model never names it. */
export function curatedTokenBySymbol(registry: Registry, symbol: string): CuratedToken {
  const token = registry.tokens.find(t => t.symbol === symbol);
  if (!token) {
    throw new Error(`${symbol} is not on the curated token list.`);
  }
  return token;
}
