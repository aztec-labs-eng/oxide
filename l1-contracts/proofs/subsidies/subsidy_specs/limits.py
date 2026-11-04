"""Each mainnet flow's liveness limit, and the smallest config that meets its target. A tool for config decisions:
the flow theorems check the targets in CI, and this script searches for the numbers to put in the seeds. It evaluates
the model of `_quoteSubsidy` that solift extracts, with the same liveness predicate as the flow theorems.

For each flow it prints:

- the highest gas price, to 0.001 gwei, at which the flow is live at its gas bounds, for every ETH price up to $5,000
  and at ETH = $2,324.26;
- the smallest maxSubsidyPerOperation, to 0.01 token, that makes the flow live at its target with its seed
  targetRelayerProfit, and the smallest targetRelayerProfit that does so with its seed maxSubsidyPerOperation (none
  when the fee caps the profit below it).

Run: SOLIFT_FORGE=aztec-forge python3 -I subsidy_specs/limits.py <workspace> (from l1-contracts/proofs/subsidies).
"""

import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

import z3  # noqa: E402
from solift.run import load  # noqa: E402
from solift.workspace import Workspace  # noqa: E402

from subsidy_specs import flows  # noqa: E402
from subsidy_specs.deposit_subsidy import QUOTE, WAD, live  # noqa: E402
from subsidy_specs.flows import GWEI  # noqa: E402

ETH_USD_REFERENCE = 232_426_160_316
STEP = WAD // 100


def holds(expr) -> bool:
    s = z3.Solver()
    s.add(z3.Not(expr))
    result = s.check()
    if result == z3.unknown:
        raise RuntimeError(f"the solver returned unknown: {s.reason_unknown()}")
    return result == z3.unsat


def live_at_corner(q, flow: flows.Flow, gas_price: int, usd_per_eth_8: int = flows.ETH_USD_MAX, cap=None, profit=None):
    """Live, with a 1 token-wei margin, at the flow's gas bounds."""
    profit = flow.profit if profit is None else profit
    cap = flow.cap if cap is None else cap
    token_per_eth = flows.token_per_eth(usd_per_eth_8)
    return holds(live(q, flow.fee, profit, cap, flow.priced, flow.cover, gas_price, token_per_eth, margin=1))


def gas_limit(q, flow: flows.Flow, usd_per_eth_8: int) -> int:
    lo, hi = 0, 1000 * GWEI
    while hi - lo > 10**6:
        mid = (lo + hi) // 2
        lo, hi = (mid, hi) if live_at_corner(q, flow, mid, usd_per_eth_8) else (lo, mid)
    return lo


def smallest(q, flow: flows.Flow, field: str, ceiling: int) -> int | None:
    """The smallest value of `field`, in steps of 0.01 token up to `ceiling`, at which the flow is live at target."""

    def ok(value: int) -> bool:
        return live_at_corner(q, flow, flow.target, **{field: value})

    if not ok(ceiling):
        return None
    lo, hi = 0, ceiling // STEP
    while lo < hi:
        mid = (lo + hi) // 2
        lo, hi = (lo, mid) if ok(mid * STEP) else (mid + 1, hi)
    return lo * STEP


def main() -> None:
    if len(sys.argv) != 2:
        sys.exit("usage: limits.py <workspace>")
    q = load([QUOTE], Workspace(pathlib.Path(sys.argv[1])))[QUOTE.name]
    found, problems, notes = flows.flows()
    for line in notes + problems:
        print(line)
    print(f"{'flow':66s} {'target':>7s} {'<= $5,000':>10s} {'$2,324':>8s} {'min cap':>8s} {'min profit':>10s}")
    for f in found:
        cap = smallest(q, f, "cap", 1000 * WAD)
        profit = smallest(q, f, "profit", f.fee)
        print(
            f"{f.id:66s} {f.target / GWEI:7.1f} {gas_limit(q, f, flows.ETH_USD_MAX) / GWEI:10.3f} "
            f"{gas_limit(q, f, ETH_USD_REFERENCE) / GWEI:8.3f} "
            f"{'-' if cap is None else f'{cap / WAD:.2f}':>8s} {'-' if profit is None else f'{profit / WAD:.2f}':>10s}"
        )


if __name__ == "__main__":
    main()
