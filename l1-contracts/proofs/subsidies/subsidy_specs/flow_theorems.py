"""One theorem for each mainnet deposit flow, on the model of `_quoteSubsidy`: the flow is live at its target gas price
and ETH at $5,000, at the gas bounds of its gas row. With the liveness-dominates-lower-prices theorem, it is then live
at every lower gas price and ETH price. A known gap of `flows.GAP_FLOWS` is an expected counterexample with its issue,
so its fix fails the check until its entry goes. The known sUSDS gap is a theorem on the same model.

The flows come from `formulas/flows.py`, which reads the seeds and gas.json. Run as a script with `--problems`, this
module prints what leaves a routed flow without a check, and exits 1 if anything does. `specs.py` imports it to add
the theorems to the spec.
"""

import pathlib
import sys

if __name__ == "__main__":
    sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

import z3  # noqa: E402
from solift.theorem import Theorem  # noqa: E402

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "formulas"))
import flows  # noqa: E402

from subsidy_specs.deposit_subsidy import QUOTE, WAD, live  # noqa: E402

GWEI = 10**9
# The ETH/USD feed answer (8 decimals) on 26 October 2026.
ETH_USD_REFERENCE = 232_426_160_316
# A share of sUSDS was worth $1.11421 on 26 October 2026. The deposit subsidy values a share at $1 (OX-2234).
SHARE_USD = 1_114_212_657_365_763_455

FLOWS, PROBLEMS, NOTES = flows.flows()


def _anything(q):
    return z3.BoolVal(True)


def _flow_theorem(f: "flows.Flow") -> Theorem:
    gap = flows.GAP_FLOWS.get(f.id)

    def goal(q):
        return live(q, f.fee, f.profit, f.cap, f.priced, f.cover, f.target, flows.token_per_eth(flows.ETH_USD_MAX),
                    margin=1)  # fmt: skip

    statement = (
        f"{f.tier}: fee {f.fee / WAD:g}, targetRelayerProfit {f.profit / WAD:g}, maxSubsidyPerOperation "
        f"{f.cap / WAD:g}, coverGas {f.cover:,}, unpricedGas {f.unpriced:,}: live at {f.target / GWEI:g} gwei and ETH "
        f"${flows.ETH_USD_MAX // 10**8:,}"
    )
    if gap is None:
        return Theorem(f"flow {f.id}", statement, goal, witness=_anything)
    return Theorem(f"flow {f.id}", statement, goal, expect="counterexample", issue=gap)


for _flow in FLOWS:
    QUOTE.theorems.append(_flow_theorem(_flow))
for _stale in sorted(flows.GAP_FLOWS.keys() - {f.id for f in FLOWS}):
    PROBLEMS.append(f"flows.GAP_FLOWS names {_stale}, which is not a mainnet flow")

SUSDS = next((f for f in FLOWS if f.row == "susds" and f.variant == "susdsDepositResweep"), None)
if SUSDS is None:
    PROBLEMS.append("no mainnet sUSDS resweep flow to check the known sUSDS gap on")
else:

    def gas_price_range(q):
        """a gas price from 1 wei to 1,000 gwei"""
        gas_price = q.free("gasPriceWei")
        return z3.And(gas_price >= 1, gas_price <= 1000 * GWEI)

    @QUOTE.theorem(given=gas_price_range, expect="counterexample", issue="OX-2234", show=("gasPriceWei",))
    def susds_resweep_no_farming(q):
        """sUSDS resweep at ETH = $2,324.26: the subsidy is worth at most the gas the resweep uses"""
        gas_price, token_per_eth = q.free("gasPriceWei"), z3.IntVal(flows.token_per_eth(ETH_USD_REFERENCE))
        at = q.at(_fee=SUSDS.fee, _reimbursableGas=SUSDS.priced, _tokenPerEth=token_per_eth,
                  targetRelayerProfit=SUSDS.profit, maxSubsidyPerOperation=SUSDS.cap, pot=SUSDS.cap,
                  txGasPrice=gas_price, baseFee=gas_price)  # fmt: skip
        gain = at.value * SHARE_USD / WAD - SUSDS.cover * gas_price * token_per_eth / WAD
        return z3.Implies(z3.And(z3.Not(at.reverts), z3.Not(at.outside)), gain <= 0)


def main() -> int:
    for note in NOTES:
        print(f"          {note}")
    for problem in PROBLEMS:
        print(f"PROBLEM   {problem}")
    print(f"{len(FLOWS)} mainnet flows, {len(flows.GAP_FLOWS)} known gaps, {len(PROBLEMS)} problems")
    return 1 if PROBLEMS else 0


if __name__ == "__main__" and "--problems" in sys.argv[1:]:
    sys.exit(main())
