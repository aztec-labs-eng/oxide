"""z3 proves each model that solift extracts equal to its formula in formulas/subsidies.py: the same value, the same
revert condition and the same outside (a mulDiv operand at or above 2**128), for every input in the model's domain.

The formula of the priced gas is the harness's composition, which `_sweepForSubsidy` follows: the ceiling first, for
every input, then the priced gas only for a relayer transaction with a ceiling above 0. So it is compared with the
models of `_sweepGasCeilingFor` and `_pricedGas` composed in that order.

Run: python3 -I subsidy_specs/equivalence.py <workspace> (from l1-contracts/proofs/subsidies), with SOLIFT_FORGE set.
"""

import pathlib
import sys

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
sys.path.insert(0, str(HERE.parent / "formulas"))

import z3  # noqa: E402
from solift.run import load  # noqa: E402
from solift.workspace import Workspace  # noqa: E402
from subsidies import deposit_priced_gas, deposit_quote, withdrawal_quote  # noqa: E402

from subsidy_specs.deposit_subsidy import PRICED_GAS, QUOTE, SWEEP_GAS_CEILING  # noqa: E402
from subsidy_specs.model import constant  # noqa: E402
from subsidy_specs.withdrawal_subsidy import WITHDRAWAL_QUOTE  # noqa: E402

TIMEOUT_MS = 300_000


def _same(q, names):
    return {name: q[name] for name in names}


def quote_obligations(q):
    inputs = {"fee": q._fee, "reimbursableGas": q._reimbursableGas, "tokenPerEth": q._tokenPerEth}
    inputs |= _same(q, ("targetRelayerProfit", "maxSubsidyPerOperation", "pot", "txGasPrice", "baseFee"))
    value, reverts, outside, _ = deposit_quote().model(inputs)
    return q.domain, (q.result, q.reverts, q.outside), (value, reverts, outside)


def withdrawal_obligations(q):
    inputs = {"flow": q._flow} | _same(
        q, ("startPriceWei", "maxSubsidy", "tokenPerEth", "pot", "txGasPrice", "baseFee")
    )
    value, reverts, outside, _ = withdrawal_quote().model(inputs)
    return q.domain, (q.result, q.reverts, q.outside), (value, reverts, outside)


def priced_gas_obligations(ceiling, priced):
    """The ceiling C for every input, then G = relayerTransaction and C > 0 gates the priced gas at C."""
    relayer_transaction = z3.Bool("relayerTransaction")
    gate = z3.And(relayer_transaction, ceiling.result != 0)
    at = priced.at(_ceiling=ceiling.result)
    composed = (
        z3.If(gate, at.value, 0),
        z3.Or(ceiling.reverts, z3.And(gate, at.reverts)),
        z3.Or(ceiling.outside, z3.And(gate, at.outside)),
    )
    token, swept = ceiling.token, ceiling._token
    usdc, usdt = constant(ceiling, "USDC"), constant(ceiling, "USDT")
    inputs = {
        "baseCeiling": ceiling.baseCeiling,
        "tokenKind": z3.If(swept == token, 0, z3.If(swept == usdc, 1, z3.If(swept == usdt, 2, 3))),
        "deployed": ceiling._deployed,
        "relayerTransaction": relayer_transaction,
        "relayerHoldsNoToken": priced.relayerBalance == 0,
        **_same(priced, ("executorStartedEmpty", "frameGas", "calldataGas", "executorHeadGas")),
    }
    value, reverts, outside, _ = deposit_priced_gas().model(inputs)
    return z3.And(ceiling.domain, priced.domain), composed, (value, reverts, outside)


def prove(name, domain, model, formula) -> bool:
    ok = True
    for what, a, b in zip(("value", "reverts", "outside"), model, formula, strict=True):
        s = z3.Solver()
        s.set("timeout", TIMEOUT_MS)
        s.add(domain, a != b)
        answer = s.check()
        verdict = "PROVED" if answer == z3.unsat else "COUNTEREXAMPLE" if answer == z3.sat else "UNKNOWN"
        print(f"{verdict:14s} [{name}] the {what} of the model equals the formula's")
        if answer == z3.sat:
            print(f"               {s.model()}")
        ok = ok and answer == z3.unsat
    return ok


def main() -> int:
    if len(sys.argv) != 2:
        print("usage: equivalence.py <workspace>", file=sys.stderr)
        return 2
    terms = load([QUOTE, PRICED_GAS, SWEEP_GAS_CEILING, WITHDRAWAL_QUOTE], Workspace(pathlib.Path(sys.argv[1])))
    checks = {
        "deposit-quote = depositQuote": quote_obligations(terms[QUOTE.name]),
        "deposit-sweep-gas-ceiling, then deposit-priced-gas = depositPricedGas": priced_gas_obligations(
            terms[SWEEP_GAS_CEILING.name], terms[PRICED_GAS.name]
        ),
        "withdrawal-quote = withdrawalQuote": withdrawal_obligations(terms[WITHDRAWAL_QUOTE.name]),
    }
    results = [prove(name, *obligations) for name, obligations in checks.items()]
    return 0 if all(results) else 1


if __name__ == "__main__":
    sys.exit(main())
