"""The subsidy formulas, written once. Each step mirrors one line of the contract, in the contract's order."""

from dsl import Formula, Var, ite, lnot, lor, muldiv, omin

MAX_PRIORITY_FEE_WEI = 100_000_000
WAD = 10**18


def deposit_quote() -> Formula:
    """DepositSubsidy._quoteSubsidy, with the config, the pot, tx.gasprice and block.basefee as inputs."""
    fee, gas, token_per_eth = Var("fee"), Var("reimbursableGas"), Var("tokenPerEth")
    profit, cap, pot = Var("targetRelayerProfit"), Var("maxSubsidyPerOperation"), Var("pot")
    tx_gas_price, base_fee = Var("txGasPrice"), Var("baseFee")
    f = Formula("depositQuote", [fee, gas, token_per_eth, profit, cap, pot, tx_gas_price, base_fee])
    f.return_if(gas.eq(0), 0)
    gas_price = f.let("gasPrice", omin(tx_gas_price, base_fee + MAX_PRIORITY_FEE_WEI))
    gas_cost = f.let("gasCost", muldiv(gas * gas_price, token_per_eth, WAD))
    target = f.let("targetPayout", gas_cost + omin(profit, fee))
    f.return_if(target <= fee, 0)
    subsidy = f.let("subsidy", omin(target - fee, cap))
    f.ret(omin(subsidy, pot))
    return f


def deposit_priced_gas() -> Formula:
    """DepositSubsidy._pricedGas with _sweepGasCeilingFor and _sweepRefund inlined. tokenKind: 0 TOKEN, 1 USDC,
    2 USDT, 3 any other token. intent: the SIPABase.Intent value."""
    intent, token_kind = Var("intent"), Var("tokenKind")
    deployed, relayer_tx = Var("deployed", "bool"), Var("relayerTransaction", "bool")
    started_empty, fresh = Var("executorStartedEmpty", "bool"), Var("relayerHoldsNoToken", "bool")
    frame, calldata, head = Var("frameGas"), Var("calldataGas"), Var("executorHeadGas")
    f = Formula(
        "depositPricedGas",
        [intent, token_kind, deployed, relayer_tx, started_empty, fresh, frame, calldata, head],
    )
    base = f.let("baseCeiling", ite(intent.eq(1), 290_000, ite(intent.eq(2), 810_000, ite(intent.eq(3), 740_000, 0))))
    deploy = f.let("deployCeiling", ite(deployed, base + 82_000, base))
    ceiling = f.let(
        "ceiling",
        ite(
            base.eq(0),
            0,
            ite(
                token_kind.eq(0),
                deploy,
                ite(token_kind.eq(1), deploy + 132_000, ite(token_kind.eq(2), deploy + 136_000, 0)),
            ),
        ),
    )
    f.return_if(lor(lnot(relayer_tx), ceiling.eq(0)), 0)
    metered = f.let("meteredGross", frame + 21_000 + calldata + head + 32_500)
    gross = f.let("gross", ite(fresh, metered + 17_100, metered))
    fresh_ceiling = f.let("freshCeiling", ite(fresh, ceiling + 17_100, ceiling))
    sweep_refund = f.let("sweepRefund", ite(token_kind.eq(0), 4_800 + 19_900, 19_900 + 19_900 + 44_600))
    estimate = f.let("refundEstimate", sweep_refund + ite(started_empty, 19_900, 2_800))
    refund = f.let("refund", omin(estimate, gross // 5))
    f.ret(omin(gross - refund, fresh_ceiling))
    return f


def withdrawal_quote() -> Formula:
    """PlainWithdrawalSubsidy.quoteSubsidy on main (modeled gas). flow: the IExecutor.Flow value."""
    flow, start, cap = Var("flow"), Var("startPriceWei"), Var("maxSubsidy")
    token_per_eth, pot = Var("tokenPerEth"), Var("pot")
    tx_gas_price, base_fee = Var("txGasPrice"), Var("baseFee")
    f = Formula("withdrawalQuote", [flow, start, cap, token_per_eth, pot, tx_gas_price, base_fee])
    gas_price = f.let("gasPrice", omin(tx_gas_price, base_fee + MAX_PRIORITY_FEE_WEI))
    f.return_if(gas_price <= start, 0)
    modeled = f.let(
        "modeledTxGas", ite(flow.eq(0), 125_000, ite(flow.eq(1), 1_015_000, ite(flow.eq(2), 1_005_000, 980_000)))
    )
    quoted = f.let("quoted", muldiv(modeled * (gas_price - start), token_per_eth, WAD))
    capped = f.let("capped", omin(quoted, cap))
    f.ret(omin(pot, capped))
    return f


FORMULAS = [deposit_quote, deposit_priced_gas, withdrawal_quote]
