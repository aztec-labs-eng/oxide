// Mirror of the mainnet tokens in `l1-contracts/defi/mainnet.json`. Keep in lockstep.
import { EthAddress } from '@aztec/foundation/eth-address';

export const MAINNET_CHAIN_ID = 1n;

export const MAINNET_DAI = EthAddress.fromString('0x6B175474E89094C44Da98b954EedeAC495271d0F');
export const MAINNET_USDC = EthAddress.fromString('0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48');
export const MAINNET_USDT = EthAddress.fromString('0xdAC17F958D2ee523a2206206994597C13D831ec7');

export const MAINNET_DEPOSIT_TOKENS = [MAINNET_DAI, MAINNET_USDC, MAINNET_USDT];

/** The largest loss a 3pool swap accepts, in basis points. Mirrors `ThreePoolLib.sol`. */
export const THREE_POOL_SWAP_MAX_SLIPPAGE_BPS = 100n;

/** Tokens a SIPA may be funded with: mainnet accepts the SIPA's swap inputs, other chains only the Portal underlying. */
export function depositTokensFor(chainId: bigint, portalToken: EthAddress): EthAddress[] {
  return chainId === MAINNET_CHAIN_ID ? MAINNET_DEPOSIT_TOKENS : [portalToken];
}
