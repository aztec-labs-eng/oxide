# DeFi contracts per L1 network

This directory has one file for each L1 network. Each file gives the addresses of the DeFi contracts that Oxide uses on that network. Scripts read a file with `DefiNetworkFile.read("<network>")` from `script/DefiNetwork.sol`.

| File | Network |
|---|---|
| `mainnet.json` | Ethereum mainnet: the canonical contracts. |
| `sepolia.json` | Sepolia: copies of the mainnet contracts, a fixed ETH/USD price and existing Sepolia contracts. `script/sepolia_defi/DeploySepoliaDefi.s.sol` writes this file. |

The two files have the same keys:

- `tokens`: DAI, USDC, USDT and WETH.
- `curve`: the Curve 3pool (DAI/USDC/USDT) and its LP token.
- `ethUsdFeed`: the ETH/USD price feed, with the Chainlink `AggregatorV3Interface`. On mainnet, it is the Chainlink feed. On Sepolia, it is a `FixedPriceAggregator` that always gives the same price.
- `uniswap`: the Universal Router, Permit2, the v3 USDC/WETH pool and the v4 pool of ETH and the Aztec fee asset. The v4 pool key is `(ETH, feeAsset, fee, tickSpacing, hooks)`.

`DefiNetworkFile.requireMatchesChain` reverts when the chain state does not agree with a file, for example when the 3pool coins are not the tokens of the file. `test/fork/DefiNetwork.fork.t.sol` does this check on `mainnet.json` against the pinned mainnet state.

## The Sepolia deployment

`DeploySepoliaDefi.s.sol` makes the contracts that Sepolia does not have:

- DAI, USDT, USDC (FiatTokenProxy and FiatTokenV2_2), the Curve 3pool and its LP token (3Crv). The script deploys the mainnet creation code from `mainnet_bytecode/`. It makes sure that the runtime code hash of each copy is the same as on mainnet.
- A 3pool with the mainnet parameters (A 4000, fee 0.015%, admin fee 100%) and 10,000,000 of each coin.
- A `FixedPriceAggregator` ETH/USD feed. By default, its price is the Sepolia Chainlink ETH/USD price at deployment.
- A Uniswap v3 USDC/WETH 0.05% pool at the fixed price. It has a full-range position of 0.02 WETH, and 1 WETH in a range from the fixed price to an ETH price that is 1.5% higher.
- 500,000 of the Aztec testnet fee asset, minted from the testnet `FeeAssetHandler`, in the v4 ETH/fee asset 0.3% pool. The range is below the pool price, because the FPC funding route sells ETH into the pool.
- 1,000,000 DAI, USDC and USDT on the deployer, for test funds.

WETH, Permit2, the Uniswap routers, the position managers and the v4 pool manager are the existing Sepolia contracts.

Only the deployer can mint DAI, USDC and USDT. Do not give mint permission to other accounts, because minted stablecoins can buy the Sepolia ETH in the v3 pool. The admin of the USDC proxy is `0x000000000000000000000000000000000000dEaD`, thus nobody can upgrade the USDC copy.

Oxide only buys ETH from the v3 pool: swap on withdraw to ETH and FPC funding. Each purchase takes WETH from the range and increases the ETH price of the pool. The swaps accept an ETH price that is at most 2% higher than the feed price, and the range stops at 1.5%. Thus the swaps continue to work until they use all the WETH in the range, approximately 1 ETH. Then the swaps to ETH revert on their minimum output. To fill the range again, run the price sync. The sync sells WETH from the deployer to the pool, and this moves the pool price back to the feed price. Keep Sepolia ETH on the deployer.

The `mainnet_bytecode/` files give the mainnet address, the creation transaction, the constructor, the runtime code hash and the creation code without constructor arguments of each copied contract.

## Commands

Run the commands in `l1-contracts/`. Set `L1_RPC_URL` to a Sepolia RPC URL. Give the deployer key with `--keystore` and `--password-file`, and the deployer address with `--sender`.

Deploy all the Sepolia contracts again and write `sepolia.json`. This also resets the DeFi state. After a reset, deploy again the Oxide contracts that use the old addresses. To set the fixed ETH/USD price, set `OXIDE_SEPOLIA_ETH_USD_ANSWER` to the answer with 8 decimals, for example `270000000000` for 2,700 USD.

```sh
OXIDE_REGISTRY=<Aztec registry> OXIDE_ROLLUP_VERSION=<rollup version> OXIDE_FEE_ASSET_HANDLER=<fee asset handler> \
  aztec-forge script script/sepolia_defi/DeploySepoliaDefi.s.sol:DeploySepoliaDefi --rpc-url l1 --broadcast --slow
```

Move the v3 USDC/WETH price back to the feed price, and fill the WETH range again. Run it when swaps to ETH revert on their minimum output. When the feed price changes, the script also moves the WETH range to the new price:

```sh
aztec-forge script script/sepolia_defi/SyncSepoliaDefiPrice.s.sol:SyncSepoliaDefiPrice --rpc-url l1 --broadcast
```

Change the fixed ETH/USD price. Then run the price sync, and deploy again the contracts that read the feed: `SwapEscrowFactory`, `DepositSubsidy`, `WithdrawalSubsidy` and the FPC funder.

```sh
OXIDE_SEPOLIA_ETH_USD_ANSWER=<answer with 8 decimals> \
  aztec-forge script script/sepolia_defi/DeploySepoliaDefi.s.sol:DeploySepoliaDefi --sig 'deployFixedEthUsdFeed()' --rpc-url l1 --broadcast
```

Deploy a `SwapEscrowFactory` for the contracts of a network file:

```sh
OXIDE_DEFI_NETWORK=sepolia aztec-forge script script/DeploySwapOnWithdraw.s.sol:DeploySwapOnWithdraw --rpc-url l1 --broadcast
```

Do each swap that Oxide does on L1: the USDC and USDT deposit sweeps, the three swap on withdraw routes and the FPC funding route. Without `--broadcast`, the script only simulates the swaps:

```sh
OXIDE_SWAP_ESCROW_FACTORY=<factory> aztec-forge script script/sepolia_defi/SmokeSepoliaDefi.s.sol:SmokeSepoliaDefi --rpc-url l1 --broadcast
```

Mint test funds from the deployer. USDT `issue` mints to the deployer, then transfer the USDT:

```sh
cast send <dai> 'mint(address,uint256)' <recipient> <amount> --rpc-url "$L1_RPC_URL" --keystore <keystore>
cast send <usdc> 'mint(address,uint256)' <recipient> <amount> --rpc-url "$L1_RPC_URL" --keystore <keystore>
cast send <usdt> 'issue(uint256)' <amount> --rpc-url "$L1_RPC_URL" --keystore <keystore>
```

## Known limits

- The Sepolia ETH/USD price does not change and is never old. Code that reacts to a changed or old price is not tested on Sepolia.
- The relayer does not read `ethUsdFeed`. It uses the Sepolia Chainlink feed, which it selects by chain ID.
- When the FPC funding route moves the v4 price below the fee asset range, the route gets no more fee asset. Add fee asset liquidity to the pool, or deploy again.
