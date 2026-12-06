# Supported assets

Each Oxide portal escrows exactly one ERC-20, fixed at deployment as the portal's immutable `UNDERLYING`. The matching `OxideToken` on Aztec copies the underlying's name, symbol and decimals. Bridging another token means deploying another portal, L2 token and enclave image, so launch is four deployments, one per asset. See [Deploy a portal](/portal/).

## Live assets

| Network | Asset | L1 token (underlying) | Decimals |
| --- | --- | --- | --- |
| Ethereum mainnet | ETH, bridged as WETH | [`0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2`](https://etherscan.io/token/0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2) | 18 |
| Ethereum mainnet | DAI | [`0x6B175474E89094C44Da98b954EedeAC495271d0F`](https://etherscan.io/token/0x6B175474E89094C44Da98b954EedeAC495271d0F) | 18 |
| Ethereum mainnet | wBTC | [`0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599`](https://etherscan.io/token/0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599) | 8 |
| Ethereum mainnet | AZTEC | [`0xA27EC0006e59f245217Ff08CD52A7E8b169E62D2`](https://etherscan.io/token/0xA27EC0006e59f245217Ff08CD52A7E8b169E62D2) | 18 |
| Sepolia (dev, staging) | TST (`TestERC20`) | Deployed per environment | 18 |

The portal only escrows ERC-20s, so ETH is bridged as WETH. Depositors wrap ETH before depositing, and withdrawals pay out WETH. TST is a mintable test token for test networks only.

The portal, L2 token and enclave addresses for each asset and version are published in the environment's env registry document, which is also what the [relayer](/relayer/run#deployment-config-the-env-registry) reads.

## Limits

| Limit | Value | Applies to |
| --- | --- | --- |
| Per-transaction cap | `TX_AMOUNT_CAP` = 2,500 × 10¹⁸ base units, for every asset | Every deposit, every created note, every withdrawal and every refund. Enforced by the portal, the L2 token and the enclave. |
| Maximum amount | `2¹²⁸ - 1` base units | L2 amounts are `u128`. Larger deposits revert. |
| Global rate limit | `GLOBAL_LIMIT` bucket refilled at `RATE` per second | Deposits. Set per portal at deployment. |

The cap is a protocol constant in base units, so what it means in whole tokens depends on decimals:

| Asset | Decimals | Cap in whole tokens |
| --- | --- | --- |
| WETH, DAI, AZTEC | 18 | 2,500 |
| wBTC | 8 | 2.5 × 10¹³ WBTC |

For wBTC the cap is far above the token's total supply, so wBTC has no effective per-transaction cap. Only the global rate limit bounds it.

## What a token needs

Oxide escrows exactly the amount it is told about and pays out exactly the amount the L2 burned. To be bridged safely a token must:

- **Be a standard ERC-20.** The portal uses `SafeERC20`, so tokens that return no boolean work. Native ETH is not supported: wrap it first.
- **Not charge transfer fees.** The portal credits the requested amount, not the balance change. A fee-on-transfer token would leave the escrow short.
- **Not rebase or change balances on its own.** Positive rebases would be stranded in escrow, negative ones would leave it short.
- **Not be able to block the portal.** A token whose issuer can freeze or blacklist the portal address could strand everything it holds. Weigh this for any token with admin controls.
- **Fit the relayer economics.** The [subsidy managers](/relayer/#profitability) price gas through a Chainlink ETH/USD feed and treat the token as USD-pegged. That only prices correctly for DAI. For WETH, wBTC and AZTEC the subsidy managers mis-price gas unless they are configured or replaced for that asset.

The portal never calls hooks on the token beyond `transferFrom` and `transfer`.
