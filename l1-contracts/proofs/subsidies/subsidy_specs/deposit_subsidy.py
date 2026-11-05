"""The specs of DepositSubsidy: `_quoteSubsidy`, `_pricedGas` and `_sweepGasCeilingFor`, each with its read map and its
link to the harness, and their theorems: no farming, liveness inside an envelope, liveness at a lower gas price and a
lower ETH price, the priced gas against the gas that the transaction uses, and what a ceiling of 0 prices."""

import z3
from solift import Link, Spec

from subsidy_specs.model import constant, oxide_constant
from subsidy_specs.project import PROJECT

WAD = 10**18
# The priority fee that the subsidies price on top of the base fee, as the contracts compile it.
MAX_PRIORITY_FEE_WEI = oxide_constant("MAX_PRIORITY_FEE_WEI")

DEPOSIT_SUBSIDY = "src/periphery/DepositSubsidy.sol"
SETUP = "proofs/subsidies/test/SubsidySetup.sol:DepositSubsidySetup"

QUOTE = Spec(
    name="deposit-quote",
    target=f"{DEPOSIT_SUBSIDY}:DepositSubsidy._quoteSubsidy",
    reads={
        "$depositConfig.targetRelayerProfit": "targetRelayerProfit",
        "$depositConfig.maxSubsidyPerOperation": "maxSubsidyPerOperation",
        "TOKEN.balanceOf(address(this))": "pot",
        "tx.gasprice": "txGasPrice",
        "block.basefee": "baseFee",
    },
    link=Link(
        setup=SETUP,
        call="subsidy.exposedQuote(_fee, _reimbursableGas, _tokenPerEth)",
        adapters={
            ("targetRelayerProfit", "maxSubsidyPerOperation"): (
                "_configure(targetRelayerProfit, maxSubsidyPerOperation);"
            ),
            "pot": "token.set(address(subsidy), pot, 1);",
            "baseFee": "vm.fee(baseFee);",
        },
        observed={"txGasPrice": "tx.gasprice"},
    ),
    project=PROJECT,
)

# _pricedGas reads the meter, a struct parameter, field by field. TOKEN is the token's address, which the link reads
# from the deployed contract. The relayer is tx.origin, which must not be the subsidy, whose balance is the pot.
METER = ("frameGas", "calldataGas", "executorHeadGas", "executorStartedEmpty")
PRICED_GAS = Spec(
    name="deposit-priced-gas",
    target=f"{DEPOSIT_SUBSIDY}:DepositSubsidy._pricedGas",
    reads={
        **{f"_meter.{name}": name for name in METER},
        "TOKEN": "token",
        "TOKEN.balanceOf(tx.origin)": "relayerBalance",
    },
    link=Link(
        setup=SETUP,
        call="subsidy.exposedPricedGas(_ceiling, _token, meter)",
        adapters={
            METER: "DepositSubsidy.Meter memory meter;\n" + "\n".join(f"    meter.{name} = {name};" for name in METER),
            "relayerBalance": (
                "vm.assume(tx.origin != address(subsidy));\n"
                "    token.set(address(subsidy), type(uint128).max, relayerBalance);"
            ),
        },
        observed={"token": "address(subsidy.TOKEN())"},
        imports=('import {DepositSubsidy} from "@periphery/DepositSubsidy.sol";',),
    ),
    project=PROJECT,
)

# The ceiling of an intent is a mapping entry that the owner sets. Intent is a user-defined value type, so the link
# sets it from a symbolic uint8.
SWEEP_GAS_CEILING = Spec(
    name="deposit-sweep-gas-ceiling",
    target=f"{DEPOSIT_SUBSIDY}:DepositSubsidy._sweepGasCeilingFor",
    reads={"$sweepGasCeilings[_intent]": "baseCeiling", "TOKEN": "token"},
    link=Link(
        setup=SETUP,
        call="subsidy.exposedSweepGasCeilingFor(Intent.wrap(intentValue), _token, _deployed)",
        adapters={
            "baseCeiling": "vm.prank(OWNER);\n    subsidy.setSweepGasCeiling(Intent.wrap(intentValue), baseCeiling);"
        },
        observed={"token": "address(subsidy.TOKEN())"},
        parameters={"intentValue": "uint8"},
        imports=('import {Intent} from "@periphery/Intent.sol";',),
    ),
    project=PROJECT,
)


def paying(q):
    return q.result > 0


def anything(q):
    return z3.BoolVal(True)


def required(cover, gas_price, token_per_eth):
    """The payout that OperationExecutor requires: the gas to cover at tx.gasprice, rounded up to a token-wei."""
    return (cover * gas_price * token_per_eth + WAD - 1) / WAD


def live(q, fee, profit, cap, priced, cover, gas_price, token_per_eth, pot=None, margin=0):
    """The quote at the given values does not revert, keeps every mulDiv operand below 2**128, and fee + subsidy
    reaches the payout that the executor requires plus `margin`. The transaction gas price is `gas_price` and so is the
    base fee, so the subsidy prices the whole gas price."""
    terms = {
        name: value if z3.is_expr(value) else z3.IntVal(value)
        for name, value in (
            ("_fee", fee),
            ("_reimbursableGas", priced),
            ("_tokenPerEth", token_per_eth),
            ("targetRelayerProfit", profit),
            ("maxSubsidyPerOperation", cap),
            ("pot", cap if pot is None else pot),
            ("txGasPrice", gas_price),
            ("baseFee", gas_price),
        )
    }
    at = q.at(**terms)
    need = required(z3.IntVal(cover) if not z3.is_expr(cover) else cover, terms["txGasPrice"], terms["_tokenPerEth"])
    return z3.And(z3.Not(at.reverts), z3.Not(at.outside), terms["_fee"] + at.value >= need + margin)


@QUOTE.theorem(assume=("no-revert", "inside"), witness=paying)
def deposit_no_farming(q):
    """no farming: subsidy <= reimbursable gas x tx.gasprice, every config and every input that does not revert"""
    return q.result * WAD <= q._reimbursableGas * q.txGasPrice * q._tokenPerEth


def envelope(q):
    """the gas to cover is at least the reimbursable gas and at most 2**24, the gas price at most the base fee plus
    MAX_PRIORITY_FEE_WEI with a base fee below 2**64, a token price and a fee below 2**128, a pot that holds the cap,
    and a fee plus cap that pays the gas to cover"""
    to_cover = q.free("gasToCover")
    return z3.And(
        q._reimbursableGas > 0,
        q._reimbursableGas <= to_cover,
        to_cover <= 2**24,
        q.txGasPrice >= 1,
        q.txGasPrice <= q.baseFee + MAX_PRIORITY_FEE_WEI,
        q.baseFee < 2**64,
        q._tokenPerEth > 0,
        q._tokenPerEth < 2**128,
        q._fee < 2**128,
        q.pot >= q.maxSubsidyPerOperation,
        (q._fee + q.maxSubsidyPerOperation) * WAD >= to_cover * q.txGasPrice * q._tokenPerEth,
    )


def _profit_covers(q, margin: int):
    capped_profit = z3.If(q.targetRelayerProfit < q._fee, q.targetRelayerProfit, q._fee)
    unreimbursed = (q.free("gasToCover") - q._reimbursableGas) * q.txGasPrice * q._tokenPerEth
    return capped_profit * WAD >= unreimbursed + margin


def envelope_with_margin(q):
    """inside the envelope, and the capped profit pays the gas that the subsidy does not reimburse, with a 1 token-wei
    margin"""
    return z3.And(envelope(q), _profit_covers(q, WAD))


def envelope_without_margin(q):
    """inside the envelope, and the capped profit pays the gas that the subsidy does not reimburse"""
    return z3.And(envelope(q), _profit_covers(q, 0))


def _required(q):
    return required(q.free("gasToCover"), q.txGasPrice, q._tokenPerEth)


@QUOTE.theorem(given=envelope_with_margin, witness=paying)
def deposit_liveness(q):
    """liveness: inside the envelope, with a 1 token-wei margin on the profit, the quote does not revert and
    fee + subsidy >= the executor's required payout"""
    return z3.And(z3.Not(q.reverts), z3.Not(q.outside), q._fee + q.result >= _required(q))


@QUOTE.theorem(
    given=envelope_without_margin,
    expect="counterexample",
    reason="rounding: without the 1 token-wei margin the payout can fall short",
    show=("_fee", "_reimbursableGas", "gasToCover", "txGasPrice", "_tokenPerEth"),
)
def deposit_liveness_without_margin(q):
    """liveness without the 1 token-wei margin"""
    return q._fee + q.result >= _required(q)


@QUOTE.theorem(given=envelope_without_margin, witness=paying)
def deposit_liveness_without_margin_short_by_one(q):
    """without the margin, fee + subsidy is at most 1 token-wei below the executor's required payout"""
    return q._fee + q.result + 1 >= _required(q)


# The corner of a flow and a lower point. The names differ from the model's inputs and locals, which the theorem
# replaces with them through q.at.
def _corner_names(q):
    names = ("flowFee", "flowProfit", "flowCap", "flowPot", "coverGasBound", "unpricedGasBound", "coverGas")
    names += ("pricedGas", "cornerGasPrice", "cornerTokenPerEth", "lowerGasPrice", "lowerTokenPerEth")
    return {name: q.free(name) for name in names}


def corner_domain(q):
    """configs below 2**128 with a pot that holds the cap, gas bounds with the unpriced gas at most the cover gas and
    the cover gas at most 2**24, a corner gas price below 2**40 and token price below 2**80, a transaction within the
    bounds, and a lower point at or below the corner"""
    v = _corner_names(q)
    return z3.And(
        v["flowFee"] >= 0, v["flowFee"] < 2**128, v["flowProfit"] >= 0, v["flowProfit"] < 2**128,
        v["flowCap"] >= 0, v["flowCap"] < 2**128, v["flowPot"] >= v["flowCap"], v["flowPot"] < 2**256,
        v["unpricedGasBound"] >= 0, v["unpricedGasBound"] <= v["coverGasBound"], v["coverGasBound"] <= 2**24,
        v["cornerGasPrice"] >= 1, v["cornerGasPrice"] < 2**40, v["cornerTokenPerEth"] >= 1,
        v["cornerTokenPerEth"] < 2**80, v["coverGas"] >= 0, v["coverGas"] <= v["coverGasBound"], v["pricedGas"] >= 0,
        v["pricedGas"] <= v["coverGas"], v["coverGas"] - v["pricedGas"] <= v["unpricedGasBound"],
        v["lowerGasPrice"] >= 1, v["lowerGasPrice"] <= v["cornerGasPrice"], v["lowerTokenPerEth"] >= 1,
        v["lowerTokenPerEth"] <= v["cornerTokenPerEth"],
    )  # fmt: skip


def _corner_live(q, margin):
    v = _corner_names(q)
    priced = v["coverGasBound"] - v["unpricedGasBound"]
    return live(q, v["flowFee"], v["flowProfit"], v["flowCap"], priced, v["coverGasBound"], v["cornerGasPrice"],
                v["cornerTokenPerEth"], margin=margin)  # fmt: skip


def _lower_live(q):
    v = _corner_names(q)
    return live(q, v["flowFee"], v["flowProfit"], v["flowCap"], v["pricedGas"], v["coverGas"], v["lowerGasPrice"],
                v["lowerTokenPerEth"], pot=v["flowPot"])  # fmt: skip


def corner_pays(q):
    v = _corner_names(q)
    paid = (v["coverGasBound"] - v["unpricedGasBound"]) * v["cornerGasPrice"] * v["cornerTokenPerEth"]
    return z3.And(_corner_live(q, 1), v["pricedGas"] > 0, paid > v["flowFee"] * WAD)


@QUOTE.theorem(given=corner_domain, witness=corner_pays)
def liveness_dominates_lower_prices(q):
    """live with a 1 token-wei margin at the gas bounds, a gas price and an ETH price => live for every transaction
    within the bounds, at every lower gas price and ETH price, with any pot that holds the cap"""
    return z3.Implies(_corner_live(q, 1), _lower_live(q))


@QUOTE.theorem(given=corner_domain, expect="counterexample", reason="rounding: the corner needs the 1 token-wei margin")
def liveness_dominates_lower_prices_without_margin(q):
    """the same without the 1 token-wei margin"""
    return z3.Implies(_corner_live(q, 0), _lower_live(q))


def sound_bounds(q):
    """the transaction's gas before refunds is at least the meter's gross gas, its refund is at most the meter's
    estimate before the EIP-3529 cap, and the EIP-7623 calldata floor is any gas"""
    return z3.And(
        q.free("grossActual") >= q.gross,
        q.free("refundActual") >= 0,
        q.free("refundActual") <= q.declared("refund"),
        q.free("calldataFloor") >= 0,
    )


def unpriced_refund(q):
    """the transaction's gas before refunds is at least the meter's gross gas, and its refund is the meter's estimate
    before the cap plus a refund that the meter does not price"""
    return z3.And(
        q.free("grossActual") >= q.gross,
        q.free("unpricedRefund") >= 0,
        q.free("refundActual") == q.declared("refund") + q.free("unpricedRefund"),
        q.free("calldataFloor") >= 0,
    )


def gas_used(q):
    """The gas that the transaction pays: its gross gas less the refund, which EIP-3529 caps at a fifth of the gross
    gas, and at least the EIP-7623 calldata floor."""
    gross, refund, floor = q.free("grossActual"), q.free("refundActual"), q.free("calldataFloor")
    used = gross - z3.If(refund < gross / 5, refund, gross / 5)
    return z3.If(used > floor, used, floor)


@PRICED_GAS.theorem(assume=("no-revert",), given=sound_bounds, witness=paying)
def priced_gas_at_most_gas_used(q):
    """pricedGas <= gasUsed when the gas constants are sound bounds (EIP-3529 cap, EIP-7623 floor)"""
    return q.result <= gas_used(q)


@PRICED_GAS.theorem(
    assume=("no-revert",),
    given=unpriced_refund,
    expect="counterexample",
    reason="a refund that the meter does not price lowers the gas used below the priced gas",
    show=("unpricedRefund",),
)
def priced_gas_with_unpriced_refund(q):
    """pricedGas <= gasUsed with a refund that the meter does not price"""
    return q.result <= gas_used(q)


@PRICED_GAS.theorem(assume=("no-revert",), given=unpriced_refund, witness=paying)
def priced_gas_overpricing_bound(q):
    """the overpricing is at most the unpriced refund"""
    return q.result <= gas_used(q) + q.free("unpricedRefund")


def no_ceiling(q):
    """the intent's sweep gas ceiling is 0"""
    return q.baseCeiling == 0


@SWEEP_GAS_CEILING.theorem(given=no_ceiling, witness=anything)
def sweep_gas_ceiling_zero_prices_no_gas(q):
    """an intent whose sweep gas ceiling is 0 gets a ceiling of 0, so the subsidy prices no gas for it, for every token
    and whether or not the call deploys the SIPA"""
    return z3.And(z3.Not(q.reverts), q.result == 0)


def unknown_token(q):
    """The swept token is not TOKEN, USDC or USDT, as the model's constants name them."""
    return z3.And(q._token != q.token, q._token != constant(q, "USDC"), q._token != constant(q, "USDT"))


@SWEEP_GAS_CEILING.theorem(assume=("no-revert",), witness=unknown_token)
def sweep_gas_ceiling_of_an_unknown_token_is_zero(q):
    """a token that the subsidy does not route, other than TOKEN, USDC and USDT, gets a ceiling of 0, when the call
    does not revert"""
    return z3.Implies(unknown_token(q), q.result == 0)
