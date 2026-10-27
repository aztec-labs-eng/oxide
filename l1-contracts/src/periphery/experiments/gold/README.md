# Gold

The gold experiment lets a deployment carry a tokenized gold token, such as Tether Gold (XAUt), as a bridge of its own. Users deposit and withdraw the token through the ordinary bridge. The experiment adds only a USD price.

`GoldUsdPrice` binds one Portal and the Chainlink feed of USD per whole token of that Portal's underlying. For XAUt, one token is one troy ounce, so the feed is XAU/USD.

- `usdPerToken()` returns USD per whole token with 18 decimals, and the feed's `updatedAt`.
- `usdValue(amount)` returns the USD value of `amount` base units with 18 decimals.
- Both revert when the answer is not positive, is in the future, or is older than `MAX_PRICE_AGE`.

The XAU/USD feed updates at least once a day on trading days, and it does not update at weekends. Thus the maximum age is days, not the hour that the ETH/USD readers use.

## Token checks

On Ethereum mainnet on 2026-10-27, XAUt (`0x68749665FF8D2d112Fa859AA293F07A622782F38`) had 6 decimals and charged no transfer fee: a transfer of 1,000 base units on a mainnet fork credited 1,000. The token is an upgradeable proxy, so its owner can add a fee or block an address. A fee breaks exact-amount bridge accounting. Read the token again before each new bridge revision.

## Subsidies

`DepositSubsidy` and `PlainWithdrawalSubsidy` price their token at one USD per whole token. A gold token is worth thousands of USD, so a funded subsidy overpays by that factor. A gold bridge seed sets `withdrawalSubsidyEnabled` to false and every subsidy limit to 0, and nobody funds its subsidies.

## Relayer

The relayer prices a payout token at one USD per whole token, unless its configuration names a `GoldUsdPrice` for the token. Name the price with the relayer option `--l1-operations-token-usd-prices <xaut>=<goldUsdPrice>` (`OXIDE_RELAYER_L1_OPERATIONS_TOKEN_USD_PRICES`).
