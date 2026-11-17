# Quotes

Quotes for the steps of a multi-step withdrawal route. A quote prices a step now, and the step it builds runs later, when a relayer finalizes the withdrawal.

## Model

A **provider** wraps one venue. It has two calls.

- `quote(request)` asks the venue now and returns `expectedOut`. It returns `undefined` when the provider does not serve the pair. It throws when it cannot quote.
- `step(quote, options)` builds the step for that quote. Where the output can vary, the caller sets the bound with `minOut` or `maxSlippageBps`. Some providers need extra data to build the step.

A bridge destination has a `kind`: `evm` or `solana`. The destination sets the address format of its token and of the recipient: hex on an EVM chain, base58 on Solana.

## Use

Bind the providers of a deployment once. Each provider takes the step builders of its adapter.

```ts
const steps = adapters({ chainId: 1n, configs: deployment.adapters });
const psmProvider = makerPsm({ psms: [LITE_PSM, USDS_PSM], client, steps: steps.makerPsm });
const uniswapV3Provider = uniswapV3({ api: { apiKey }, steps: steps.uniswapV3 });
const erc4626Provider = erc4626({ client, steps: steps.erc4626 });
const acrossProvider = across({ steps: steps.across });
const cctpProvider = cctp({ destinations: MAINNET_CCTP_DESTINATIONS, steps: steps.cctp });
const lifiProvider = lifi({ inputSettler, inputOracles: { sameChain, crossChain }, steps: steps.lifi });
```

Quote each lane at the amount it will hold. A fixed lane holds its own amount. The remainder lane holds what `calculateMultiStepRemainder` returns: the withdrawn amount less the tips, the fee pool cut and the fixed lanes. A quote at a larger amount gives a bound that the lane cannot clear.

```ts
// The same value funds the fixed lane and comes out of the remainder.
const GAS_DAI = 20_000000000000000000n;
const remainder = calculateMultiStepRemainder({
  amount,
  proverTip,
  relayerTip,
  feePoolCut: feePoolCut.amount,
  fixed: [GAS_DAI],
});

const gas = await uniswapV3Provider.quote({ from: DAI, to: WETH, amount: GAS_DAI });
const usdc = await psmProvider.quote({ from: DAI, to: USDC, amount: remainder });
if (!gas || !usdc) {
  throw new Error('No quote for this route');
}
const bridge = await acrossProvider.quote({
  token: USDC,
  destination: { kind: 'evm', chainId: 8453, token: BASE_USDC },
  amount: usdc.expectedOut,
});
if (!bridge) {
  throw new Error('No quote for this route');
}

const compiledRoute = withdrawalRoute({ token: DAI })
  // GAS_DAI → WETH → ETH on L1, for gas.
  .fixed(GAS_DAI, lane =>
    lane
      .step(uniswapV3Provider.step(gas, { maxSlippageBps: 50 }))
      .step(steps.weth.unwrap())
      .to(recipient),
  )
  // The rest: DAI → USDC on L1, then USDC to Base.
  .remainder(lane =>
    lane
      .step(psmProvider.step(usdc, { minOut: usdc.expectedOut }))
      .end(acrossProvider.step(bridge, { recipient, refundTo })),
  );
```

`buildMultiStepWithdrawal` turns the compiled route into the withdrawal operation.

## Add a provider

1. Add `providers/<name>.ts` with a `<name>(config)` that returns `quote` and `step`. Take the step builders of the adapter in the config.
2. Test it with recorded responses, like `providers/across.test.ts`, or a fake client, like `providers/curve.test.ts`.
3. Export the module from `oxide-client/src/index.ts`.

Quotes import no Noir bindings, so zk.money can import them.
