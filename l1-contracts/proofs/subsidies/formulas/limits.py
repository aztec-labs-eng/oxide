"""Each mainnet flow's liveness limit, and the smallest config that meets its target. A tool for config decisions:
prove.py checks the targets in CI, and this script searches for the numbers to put in the seeds.

For each flow it prints:

- the highest gas price, to 0.001 gwei, at which the flow is live at its gas bounds, for every ETH price up to $5,000
  and at ETH = $2,324.26;
- the smallest maxSubsidyPerOperation, to 0.01 token, that makes the flow live at its target with its seed
  targetRelayerProfit, and the smallest targetRelayerProfit that does so with its seed maxSubsidyPerOperation (none
  when the fee caps the profit below it).

Run: python3 -I formulas/limits.py (from l1-contracts/proofs/subsidies).
"""

import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).parent))

import flows  # noqa: E402
from flows import GWEI  # noqa: E402
from subsidies import WAD  # noqa: E402

ETH_USD_REFERENCE = 232_426_160_316
STEP = WAD // 100


def gas_limit(flow: flows.Flow, usd_per_eth_8: int) -> int:
    lo, hi = 0, 1000 * GWEI
    while hi - lo > 10**6:
        mid = (lo + hi) // 2
        lo, hi = (mid, hi) if flows.live_at_corner(flow, mid, usd_per_eth_8) else (lo, mid)
    return lo


def smallest(flow: flows.Flow, field: str, ceiling: int) -> int | None:
    """The smallest value of `field`, in steps of 0.01 token up to `ceiling`, at which the flow is live at its target."""

    def ok(value: int) -> bool:
        return flows.live_at_corner(flow, flow.target, **{field: value})

    if not ok(ceiling):
        return None
    lo, hi = 0, ceiling // STEP
    while lo < hi:
        mid = (lo + hi) // 2
        lo, hi = (lo, mid) if ok(mid * STEP) else (mid + 1, hi)
    return lo * STEP


def main() -> None:
    found, problems, notes = flows.flows()
    for line in notes + problems:
        print(line)
    print(f"{'flow':58s} {'target':>7s} {'<= $5,000':>10s} {'$2,324':>8s} {'min cap':>8s} {'min profit':>10s}")
    for f in found:
        cap = smallest(f, "cap", 1000 * WAD)
        profit = smallest(f, "profit", f.fee)
        print(
            f"{f.id:58s} {f.target / GWEI:7.1f} {gas_limit(f, flows.ETH_USD_MAX) / GWEI:10.3f} "
            f"{gas_limit(f, ETH_USD_REFERENCE) / GWEI:8.3f} "
            f"{'-' if cap is None else f'{cap / WAD:.2f}':>8s} {'-' if profit is None else f'{profit / WAD:.2f}':>10s}"
        )


if __name__ == "__main__":
    main()
