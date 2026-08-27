# SIPA deposit swap helper

## Goal

Keep `DepositRouter` independent of swap venues, routes, and input tokens.
Every router should use the same bytecode and vary only by Rollup, AccountRegistry, Portal, and deposit fee.

## Boundary

`DepositRouter` accepts only its pinned Portal token.
It authenticates the SIPA, pulls the token, pays the relayer fee, and deposits the remainder into the Portal.
It has no swap helper address, route configuration, venue approval, or generic execution hook.

SIPA owns the optional step before the router call:

1. `sweep(token, relayer)` deposits a Portal-token balance directly.
2. `sweepWithHelper(token, relayer, helper)` swaps the input in the SIPA and deposits the returned output.
3. The relayer selects the helper path only when the observed token differs from the Portal token.

For a DAI Portal, DAI can only use the direct path and USDC or USDT can only use the helper path.
Unsupported tokens fail through both paths, so the funded token determines the behavior rather than the relayer.

The helper address is deployment metadata, not a SIPA immutable arg.
Changing its deployment address therefore does not change predicted SIPA addresses.

## Helper interface

```solidity
interface IDepositSwapHelper {
  function outputToken() external view returns (IERC20);
  function swap(IERC20 inputToken, uint256 amountIn, address recipient) external;
}
```

SIPA approves the helper for its exact input balance and calls it normally.
The helper pulls that input, swaps from its own balance, and sends the newly received output back to SIPA.
The first implementation supports mainnet USDC or USDT into DAI through Curve 3pool.
Both contracts measure DAI as a balance delta, so donations to either contract do not join the deposit.

## Security boundary

A caller must not be able to select arbitrary code that can pull a counterfactual address's approved input.
The SIPA implementation therefore embeds the expected helper runtime-code hash.
`sweepWithHelper` rejects any address whose deployed runtime code does not match it.

This permits multiple deployments of the audited helper bytecode without trusting a mutable registry.
A helper code change requires a new SIPA implementation, making the new authority explicit.
The router independently rejects any helper output other than its Portal token.

The helper cannot write SIPA storage or access unapproved SIPA tokens.
Its venue allowances are installed at deployment, and swap balances are held only during one atomic call.

## Fees, subsidies, and deployment

The deposit fee remains a public router immutable, with `FeeLib.DEPOSIT_FEE` as the deployment default.
The relayer reads the router fee for profitability calculations.

SIPA claims an optional deposit subsidy after the router accepts either a direct or helper-backed deposit.
The helper path identifies its original input token so the manager can select the conservative route gas model.
The manager authenticates the canonical SIPA and its pinned router before paying the relayer directly.

`DeployOxide` deploys the Curve helper only for a mainnet DAI Portal and records it in the manifest.
A zero helper means the relayer supports direct deposits only.

## Gas

Direct deposits do not enter the helper path and retain the existing gas bound.
A first USDC helper sweep uses about 484,975 gas on the pinned mainnet fork.
That is about 62,000 gas above delegatecall and 81,000 gas above the prior router-called module.

The increase comes from transferring input into the helper and output back to SIPA.
It is isolated to swapped deposits and buys a conventional call boundary with no authority over SIPA storage.

## Review constraints carried forward

The earlier Fable 5 review highlighted delegatecall authority, storage safety, donation accounting, and gas baselines.
The revised boundary eliminates delegatecall and covers code pinning, output deltas, allowances, donations, and gas.

No factory is required in this change.
The router's four-argument constructor and route-free bytecode make a later permissionless factory straightforward.
