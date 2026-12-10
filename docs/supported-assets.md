# Supported assets

Each portal holds one ERC-20, fixed at deployment as its `UNDERLYING`. Its L2 token has a name, a symbol and decimals, and the token's address commits to them. To bridge another token, the `PortalFactory` owner deploys another portal and L2 token. All portals of one bridge factory share one `TeeRegistry` and one enclave fleet. See [Deploy a portal](/portal/).

## Ethereum mainnet

The `v6-prod` environment configures these bridges on rollup version `2070860440`:

| Asset | L1 token | Per-transaction cap | Deposit bucket |
| --- | --- | --- | --- |
| ETH, as WETH | [`0xC02a…6Cc2`](https://etherscan.io/token/0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2) | 3 WETH | 60 WETH |
| DAI | [`0x6B17…1d0F`](https://etherscan.io/token/0x6B175474E89094C44Da98b954EedeAC495271d0F) | 5,166 DAI | 100,000 DAI |
| WBTC | [`0x2260…C599`](https://etherscan.io/token/0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599) | 0.09 WBTC | 1.6001 WBTC |
| AZTEC | [`0xA27E…62D2`](https://etherscan.io/token/0xA27EC0006e59f245217Ff08CD52A7E8b169E62D2) | 600,000 AZTEC | 12,000,000 AZTEC |
| sUSDS | [`0xa393…7fbD`](https://etherscan.io/token/0xa3931d71877C0E7a3148CB7Eb4463524FEc27fbD) | 5,166 sUSDS | 100,000 sUSDS |
| steakUSDC | [`0xbeef…0f51`](https://etherscan.io/token/0xbeef088055857739C12CD3765F20b7679Def0f51) | 5,166 steakUSDC | 100,000 steakUSDC |

WBTC has 8 decimals. The other tokens have 18. Each L2 token is named after its asset, for example Oxide WETH (`OXWETH`). Each deposit bucket refills from empty in about one day.

The portal holds ERC-20 tokens only, so ETH is bridged as WETH, and a WETH withdrawal pays WETH to its executor.

On mainnet, a zk.money deposit address also accepts USDC and USDT. It swaps them into DAI before it deposits. The DAI cap is above zk.money's dollar deposit limit, so that a swap that gives more DAI than the dollar amount still clears.

The published bridges manifest lists each deployed portal and its L2 token: [`v6-prod.oxide.zk.money/v6/v6-prod/bridges/current.json`](https://v6-prod.oxide.zk.money/v6/v6-prod/bridges/current.json). Use the addresses in this file.

## Ethereum Sepolia (staging)

The `v6-staging` environment configures these bridges on rollup version `679261766`:

| Asset | L1 token | Per-transaction cap | Deposit bucket |
| --- | --- | --- | --- |
| ETH, as WETH | [`0xfFf9…6B14`](https://sepolia.etherscan.io/token/0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14) | 3 WETH | 60 WETH |
| WBTC | [`0x29f2…5d03`](https://sepolia.etherscan.io/token/0x29f2D40B0605204364af54EC677bD022dA425d03) | 0.09 WBTC | 1.6001 WBTC |
| AZTEC, as FEE | [`0x762C…3C18`](https://sepolia.etherscan.io/token/0x762C132040fdA6183066Fa3B14d985ee55aA3C18) | 600,000 FEE | 12,000,000 FEE |
| sUSDS | [`0xA080…E16E`](https://sepolia.etherscan.io/token/0xA080c6E954dC90F64bA6bfEEA9033e8bdf29E16E) | 5,166 sUSDS | 100,000 sUSDS |
| TST | [`0x6B9e…0334`](https://sepolia.etherscan.io/token/0x6B9eF1A089feeFF90695Ac7Cf19be39f4b8a0334) | 5,166 TST | 100,000 TST |

FEE is the fee asset of the Sepolia rollup and takes the place of AZTEC. Its L2 token is Oxide Staging AZTEC (`OXAZTEC`), with 18 decimals. To get test FEE, call `mint(recipient)` on the [`FeeAssetHandler`](https://sepolia.etherscan.io/address/0x5602c39A6E9C5AcE589F64F754927bcDa4f4BFc9). Each call mints the `mintAmount` of the handler, now 1,000 FEE.

The staging bridges manifest lists each deployed portal and its L2 token: [`v6-stg.staging.oxide.zk.money/v6/v6-staging/bridges/current.json`](https://v6-stg.staging.oxide.zk.money/v6/v6-staging/bridges/current.json). A configured bridge is not in this file until a run deploys it.

## Limits

| Limit | Applies to |
| --- | --- |
| Per-transaction cap (`TX_AMOUNT_CAP`) | Each deposit, withdrawal and refund on the portal. The L2 token's `max_note_amount` has the same value and caps each transfer and each note. |
| Deposit bucket (`GLOBAL_LIMIT`, refilled at `RATE` per second) | Deposits only |
| `u128` amounts | L2 amounts are `u128`. Larger deposits revert. |

Each portal fixes its caps at construction. To change a cap, deploy a new portal.

## What a token needs

The portal credits the amount that it asks to pull and pays out the amount that the L2 burned. To bridge a token safely, the token must:

- Be a standard ERC-20. The portal uses `SafeERC20`, so a token that returns no boolean works. Native ETH does not work. Wrap it first.
- Charge no transfer fee. The portal credits the requested amount and does not measure the change in its balance, so a fee-on-transfer token leaves the escrow short.
- Not rebase. After a positive rebase, the extra tokens stay in the portal and nobody can withdraw them. A negative rebase leaves the escrow short.
- Not be able to block the portal. If the issuer can freeze or blacklist the portal address, it can lock all the tokens in the portal. Before you bridge a token that has admin controls, examine these controls.

The portal calls only `transferFrom` and `transfer` on the token.
