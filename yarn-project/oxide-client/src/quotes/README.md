# Quotes

Quotes for the lanes of a `MultiStepExecutor` withdrawal: swap DAI to ETH, bridge DAI to USDC on Base, save DAI as sUSDS.

## Model

A **provider** wraps one protocol.

- `quote(request)` asks the protocol now. It returns `amount`, `expectedOut`, `minOut` and `quotedAt`. It returns `undefined` when it cannot serve the pair, and throws a `QuoteError` otherwise. Its `reason` says whether to retry (`api`), change the amount (`amount`) or fix the deployment (`config`).
- `step(quote, extra?)` builds the step for that quote, bounded at `quote.minOut`. A swap step takes `{ minOut }` to override the bound. A bridge step takes a `BridgeUser`: `recipient` gets the output, and `refundTo` gets the input back when the bridge cannot deliver.

The wallet composes the lanes with `withdrawalRoute`. The UI shows the quotes, and the user picks one before the wallet builds the steps.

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

Quote each lane at what it will hold. A fixed lane holds its amount. The remainder lane holds `checkedMultiStepRemainder`: the amount less the prover tip, the relayer tip, the fee pool cut and the fixed lanes. A quote at a larger amount sets a bound the lane cannot clear.

```ts
const remainder = checkedMultiStepRemainder({
  amount,
  proverTip,
  relayerTip,
  feePoolCut: feePoolCut.amount,
  fixed: [gasDai],
});
```

Swap DAI to ETH on L1, with a gas top-up as a `fixed` lane before the remainder lane. The fixed amount is the wallet's input, so one variable feeds both `fixed` above and `.fixed` below. If they differ, the remainder quote is wrong and the finalization reverts at the bound.

```ts
const gas = await uniswapV3Provider.quote({ from: DAI, to: WETH, amount: gasDai, maxSlippageBps: 50 });
const usdc = await psmProvider.quote({ from: DAI, to: USDC, amount: remainder });
const eth = await uniswapV3Provider.quote({ from: USDC, to: WETH, amount: usdc.expectedOut, maxSlippageBps: 30 });
const compiledRoute = withdrawalRoute({ token: DAI })
  .fixed(gasDai, lane => lane.step(uniswapV3Provider.step(gas)).step(steps.weth.unwrap()).to(recipient))
  .remainder(lane =>
    lane
      .step(psmProvider.step(usdc, { minOut: UNBOUNDED }))
      .step(uniswapV3Provider.step(eth))
      .step(steps.weth.unwrap())
      .to(recipient),
  );
```

Bridge DAI to USDC on Base, at the best of three bridges.

```ts
const usdc = await psmProvider.quote({ from: DAI, to: USDC, amount: remainder });
const bridge = {
  token: USDC,
  destination: { chainId: 8453, token: BASE_USDC },
  amount: usdc.minOut,
  maxSlippageBps: 30,
};
const [a, c, l] = await Promise.allSettled([
  acrossProvider.quote(bridge),
  cctpProvider.quote(bridge),
  lifiProvider.quote(bridge),
]);
// The UI shows the quotes that settled, and the user picks one. Here, Across.
if (a.status !== 'fulfilled') {
  throw a.reason;
}
const user = { recipient, refundTo };
const compiledRoute = withdrawalRoute({ token: DAI }).remainder(lane =>
  lane.step(psmProvider.step(usdc)).end(acrossProvider.step(a.value, user)),
);
```

Save DAI as sUSDS. The Sky converter is 1:1, so the lane uses its step builder directly. A portal deposit takes the shares back to L2.

```ts
const shares = await erc4626Provider.quote({ vault: SUSDS, amount: remainder, maxSlippageBps: 10 });
const compiledRoute = withdrawalRoute({ token: DAI }).remainder(lane =>
  lane
    .step(steps.skyConverter.daiToUsds())
    .step(erc4626Provider.step(shares))
    .end(steps.portalDeposit.deposit({ portal: SUSDS_PORTAL, recipientCommitment })),
);
```

`buildMultiStepWithdrawal` turns the compiled route into the withdrawal operation.

## Bounds

A middle hop passes `{ minOut: UNBOUNDED }`, and the last swap of the lane carries the bound, so a bad price reverts at the end and not at a hop. `withdrawalRoute` rejects a lane whose last swap is unbounded. Across and CCTP fix their fee, not their output, so their `minOut` is `expectedOut`. Quote them at the `minOut` of the step in front, and keep that step bounded. A LI.FI order bounds its own output at `minOut`. After the quote's `validUntil` the quoting solver is no longer held to its price, but any solver may still fill the order at the bound.

A quote is made when the user initiates, and the steps run when a relayer finalizes, hours later. A bound that no longer clears reverts the finalization, and `recover` returns the funds. A stale quote costs a retry, never funds.

## Add a provider

1. Add `providers/<name>.ts` with a `<name>(config)` that returns `quote` and `step`. Take the step builders of the adapter in the config.
2. Test it with recorded responses, like `providers/across.test.ts`, or a fake client, like `providers/curve.test.ts`.
3. Export the module from `oxide-client/src/index.ts`.

Quotes import no Noir bindings, so zk.money can import them.
