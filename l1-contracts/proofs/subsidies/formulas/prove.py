"""Theorems over the z3 models that subsidies.py generates, and each mainnet flow checked with the same models.

Halmos proves that each contract function equals the Solidity that gen.py emits from the same formula
(test/Link.halmos.t.sol). Each result has an id. It exits 1 on any result other than the one expected. With
--results PATH, it also writes each result as JSON, which formulas/registry.py reads.
Run: python3 -I formulas/prove.py [--results PATH] (from l1-contracts/proofs/subsidies).
"""

import json
import pathlib
import sys
import time

sys.path.insert(0, str(pathlib.Path(__file__).parent))

import z3  # noqa: E402

import flows  # noqa: E402
from dsl import U256  # noqa: E402
from flows import GWEI  # noqa: E402
from subsidies import MAX_PRIORITY_FEE_WEI, WAD, deposit_priced_gas, deposit_quote, withdrawal_quote  # noqa: E402

z3.set_param("timeout", 300_000)

# The ETH/USD feed answer (8 decimals) on 26 October 2026.
ETH_USD_REFERENCE = 232_426_160_316

FAILURES = []
RESULTS = {}


def inputs_of(formula):
    return {p.name: (z3.Bool(p.name) if p.kind == "bool" else z3.Int(p.name)) for p in formula.params}


def uint_domain(inputs, narrow=()):
    terms = []
    for name, v in inputs.items():
        if v.sort() == z3.IntSort():
            terms += [v >= 0, v < (2**128 if name in narrow else U256)]
    return z3.And(*terms)


def ceil_div(a, b):
    return (a + b - 1) / b


def report(tid, verdict, name, expected, took=None):
    RESULTS[tid] = {"verdict": verdict.split()[0], "expected": expected}
    if not expected:
        FAILURES.append(tid)
    timing = "" if took is None else f" [{took:.2f}s]"
    print(f"{verdict:9s} [{tid}] {name}{timing}" + ("" if expected else "   <-- unexpected"))


def nonvacuous(tid, name, hyp, paying):
    """A proof over hypotheses that never hold proves nothing: show one input where they hold and the subsidy pays."""
    s = z3.Solver()
    s.add(hyp, paying)
    r = s.check()
    report(tid, "WITNESS " if r == z3.sat else "VACUOUS?", name, r == z3.sat)


def check(tid, name, hyp, goal, expect_proved=True, show=()):
    s = z3.Solver()
    s.add(hyp, z3.Not(goal))
    start = time.time()
    r = s.check()
    took = time.time() - start
    if r == z3.unsat:
        verdict = "PROVED  "
    elif r == z3.sat:
        m = s.model()
        verdict = "COUNTER " + " ".join(f"{k}={m.eval(k, model_completion=True)}" for k in show)
    else:
        verdict = f"UNKNOWN ({s.reason_unknown()})"
    report(tid, verdict, name, r == (z3.unsat if expect_proved else z3.sat), took)


print("== depositQuote")
dq = deposit_quote()
x = inputs_of(dq)
value, reverts, outside, lets = dq.model(x)
dom = uint_domain(x, narrow=("targetRelayerProfit", "maxSubsidyPerOperation"))
fee, gas, p = x["fee"], x["reimbursableGas"], x["tokenPerEth"]
profit, cap, pot = x["targetRelayerProfit"], x["maxSubsidyPerOperation"], x["pot"]
txgp, basefee = x["txGasPrice"], x["baseFee"]

check(
    "deposit-no-farming",
    "no farming: subsidy <= reimbursable gas x tx.gasprice, every config and every input that does not revert",
    z3.And(dom, z3.Not(reverts), z3.Not(outside)),
    value * WAD <= gas * txgp * p,
)
nonvacuous(
    "deposit-no-farming-witness",
    "the no-farming hypothesis holds for a quote that pays",
    z3.And(dom, z3.Not(reverts), z3.Not(outside)),
    value > 0,
)

to_cover = z3.Int("gasToCover")
envelope = z3.And(
    dom,
    gas > 0, gas <= to_cover, to_cover <= 2**24,
    txgp >= 1, txgp <= basefee + MAX_PRIORITY_FEE_WEI, basefee < 2**64,
    p > 0, p < 2**128, fee < 2**128,
    pot >= cap,
    (fee + cap) * WAD >= to_cover * txgp * p,
)
profit_covers = z3.If(profit < fee, profit, fee) * WAD >= (to_cover - gas) * txgp * p
profit_covers_with_margin = z3.If(profit < fee, profit, fee) * WAD >= (to_cover - gas) * txgp * p + WAD
required = ceil_div(to_cover * txgp * p, WAD)
check(
    "deposit-liveness",
    "liveness: inside the envelope, with a 1 token-wei margin on the profit, the quote does not revert and "
    "fee + subsidy >= the executor's required payout",
    z3.And(envelope, profit_covers_with_margin),
    z3.And(z3.Not(reverts), z3.Not(outside), fee + value >= required),
)
nonvacuous(
    "deposit-liveness-witness",
    "the liveness envelope holds for a quote that pays",
    z3.And(envelope, profit_covers_with_margin),
    value > 0,
)
check(
    "deposit-liveness-without-margin",
    "liveness without the 1 token-wei margin",
    z3.And(envelope, profit_covers),
    fee + value >= required,
    expect_proved=False,
    show=(fee, gas, to_cover, txgp, p),
)
check(
    "deposit-liveness-without-margin-short-by-one",
    "without the margin, fee + subsidy is at most 1 token-wei below the executor's required payout",
    z3.And(envelope, profit_covers),
    fee + value + 1 >= required,
)

print("\n== depositPricedGas")
pg = deposit_priced_gas()
y = inputs_of(pg)
priced, preverts, _, plets = pg.model(y)
pdom = uint_domain(y)
gross_actual, refund_actual, floor7623 = z3.Int("grossActual"), z3.Int("refundActual"), z3.Int("calldataFloor")
used = gross_actual - z3.If(refund_actual < gross_actual / 5, refund_actual, gross_actual / 5)
gas_used = z3.If(used > floor7623, used, floor7623)
premises = z3.And(
    pdom, z3.Not(preverts), gross_actual >= plets["gross"], refund_actual >= 0,
    refund_actual <= plets["refundEstimate"], floor7623 >= 0,
)
check(
    "priced-gas-at-most-gas-used",
    "pricedGas <= gasUsed when the gas constants are sound bounds (EIP-3529 cap, EIP-7623 floor)",
    premises,
    priced <= gas_used,
)
nonvacuous(
    "priced-gas-witness",
    "the sound-bounds hypothesis holds for a priced relayer transaction",
    premises,
    priced > 0,
)
extra = z3.Int("unpricedRefund")
leaky = z3.And(
    pdom, z3.Not(preverts), gross_actual >= plets["gross"], extra >= 0,
    refund_actual == plets["refundEstimate"] + extra, floor7623 >= 0,
)
check(
    "priced-gas-with-unpriced-refund",
    "pricedGas <= gasUsed with a refund that the meter does not price",
    leaky,
    priced <= gas_used,
    expect_proved=False,
    show=(extra,),
)
check(
    "priced-gas-overpricing-bound",
    "the overpricing is at most the unpriced refund",
    leaky,
    priced <= gas_used + extra,
)

print("\n== withdrawalQuote (modeled gas)")
wq = withdrawal_quote()
w = inputs_of(wq)
wvalue, wreverts, woutside, wlets = wq.model(w)
wdom = uint_domain(w)
check(
    "withdrawal-no-farming-against-the-model",
    "no farming against the model: subsidy <= modeledTxGas x tx.gasprice, every input that does not revert",
    z3.And(wdom, z3.Not(wreverts), z3.Not(woutside)),
    wvalue * WAD <= wlets["modeledTxGas"] * w["txGasPrice"] * w["tokenPerEth"],
)
nonvacuous(
    "withdrawal-no-farming-witness",
    "the withdrawal hypothesis holds for a quote that pays",
    z3.And(wdom, z3.Not(wreverts), z3.Not(woutside)),
    wvalue > 0,
)


print("\n== Liveness at a lower gas price and a lower ETH price")
fee_, profit_, cap_, pot_ = (z3.Int(n) for n in ("fee", "targetRelayerProfit", "maxSubsidyPerOperation", "pot"))
cover_max, unpriced_max = z3.Int("coverGasBound"), z3.Int("unpricedGasBound")
cover_, priced_ = z3.Int("coverGas"), z3.Int("pricedGas")
g0, p0, g, p = (z3.Int(n) for n in ("cornerGasPrice", "cornerTokenPerEth", "gasPrice", "tokenPerEth"))
corner_domain = z3.And(
    fee_ >= 0, fee_ < 2**128, profit_ >= 0, profit_ < 2**128, cap_ >= 0, cap_ < 2**128, pot_ >= cap_, pot_ < U256,
    unpriced_max >= 0, unpriced_max <= cover_max, cover_max <= 2**24, g0 >= 1, g0 < 2**40, p0 >= 1, p0 < 2**80,
    cover_ >= 0, cover_ <= cover_max, priced_ >= 0, priced_ <= cover_, cover_ - priced_ <= unpriced_max,
    g >= 1, g <= g0, p >= 1, p <= p0,
)
below = flows.live(fee_, profit_, cap_, priced_, cover_, g, p, pot=pot_)
check(
    "liveness-dominates-lower-prices",
    "live with a 1 token-wei margin at the gas bounds, a gas price and an ETH price => live for every transaction "
    "within the bounds, at every lower gas price and ETH price, with any pot that holds the cap",
    z3.And(corner_domain, flows.live(fee_, profit_, cap_, cover_max - unpriced_max, cover_max, g0, p0, margin=1)),
    below,
)
nonvacuous(
    "liveness-dominates-lower-prices-witness",
    "the hypothesis holds for a corner that the subsidy pays",
    z3.And(corner_domain, flows.live(fee_, profit_, cap_, cover_max - unpriced_max, cover_max, g0, p0, margin=1)),
    z3.And(priced_ > 0, (cover_max - unpriced_max) * g0 * p0 > fee_ * WAD),
)
check(
    "liveness-dominates-lower-prices-without-margin",
    "the same without the 1 token-wei margin",
    z3.And(corner_domain, flows.live(fee_, profit_, cap_, cover_max - unpriced_max, cover_max, g0, p0)),
    below,
    expect_proved=False,
)

print(f"\n== Each mainnet flow at its target gas price and ETH ${flows.ETH_USD_MAX // 10**8:,}, at its gas bounds")
# sUSDS: the subsidy values a share at $1 (the known gap below), and the relayer values it at the share price, which
# is at least $1. A higher share price needs fewer shares, so a flow live at $1 a share is live at any share price.
FLOWS, FLOW_PROBLEMS, FLOW_NOTES = flows.flows()
for note in FLOW_NOTES:
    print(f"          {note}")
for problem in FLOW_PROBLEMS:
    print(f"PROBLEM   {problem}")
every_flow_live = not FLOW_PROBLEMS
for f in FLOWS:
    ok = flows.live_at_corner(f, f.target)
    gap = flows.GAP_FLOWS.get(f.id)
    every_flow_live = every_flow_live and (ok or gap is not None)
    report(
        f"flow {f.id}",
        "PROVED  " if ok else "COUNTER ",
        f"{f.tier}: fee {f.fee / WAD:g}, targetRelayerProfit {f.profit / WAD:g}, maxSubsidyPerOperation "
        f"{f.cap / WAD:g}, coverGas {f.cover:,}, unpricedGas {f.unpriced:,}, live at {f.target / GWEI:g} gwei"
        + ("" if gap is None else f" (known gap {gap})"),
        ok if gap is None else not ok,
    )
for stale in sorted(flows.GAP_FLOWS.keys() - {f.id for f in FLOWS}):
    every_flow_live = False
    print(f"PROBLEM   flows.GAP_FLOWS names {stale}, which is not a mainnet flow")
report(
    "mainnet-flows-live-at-their-targets",
    "PROVED  " if every_flow_live else "COUNTER ",
    f"every mainnet flow ({len(FLOWS)}) other than a known gap is live at its target, and every routed flow has "
    f"its gas row and config",
    every_flow_live,
)
if not every_flow_live:
    print("          formulas/limits.py gives each flow's limit and the smallest config that meets its target")

print("\n== Known gap: the deposit subsidy counts an sUSDS share as $1")
# A share was worth $1.11421 on 26 October 2026. DepositSubsidy._tokenWeiPerEth reads only the ETH/USD feed
# (test/KnownGaps.halmos.t.sol), so it pays shares as if each were worth $1. The fix must flip both checks. The gain
# counts the resweep's cover gas, an upper bound on the gas it uses.
SHARE_USD = 1_114_212_657_365_763_455
susds = next((f for f in FLOWS if f.row == "susds" and f.variant == "susdsDepositResweep"), None)
if susds is None:
    report("susds-resweep-no-farming", "MISSING ", "no mainnet sUSDS resweep flow to check", False)
else:
    gp = z3.Int("gasPriceWei")
    token_per_eth = flows.token_per_eth(ETH_USD_REFERENCE)
    v, r, o, _ = dq.model(
        {
            "fee": z3.IntVal(susds.fee), "reimbursableGas": z3.IntVal(susds.priced), "tokenPerEth": token_per_eth,
            "targetRelayerProfit": z3.IntVal(susds.profit), "maxSubsidyPerOperation": z3.IntVal(susds.cap),
            "pot": z3.IntVal(susds.cap), "txGasPrice": gp, "baseFee": gp,
        }
    )
    gain = v * SHARE_USD / WAD - susds.cover * gp * token_per_eth / WAD
    hyp = z3.And(gp >= 1, gp <= 1000 * GWEI, z3.Not(r), z3.Not(o))
    check(
        "susds-resweep-no-farming",
        "sUSDS resweep at ETH = $2,324.26: the subsidy is worth at most the gas the resweep uses",
        hyp,
        gain <= 0,
        expect_proved=False,
        show=(gp,),
    )
    for sense, word in ((z3.Optimize.minimize, "lowest"), (z3.Optimize.maximize, "highest")):
        opt = z3.Optimize()
        opt.add(hyp, gain > 0)
        sense(opt, gp)
        if opt.check() == z3.sat:
            print(f"          the {word} gas price with a gain: {opt.model().eval(gp).as_long() / GWEI:.3f} gwei")

if "--results" in sys.argv[1:]:
    pathlib.Path(sys.argv[sys.argv.index("--results") + 1]).write_text(json.dumps(RESULTS, indent=2) + "\n")
if FAILURES:
    print(f"\n{len(FAILURES)} unexpected result(s): {', '.join(FAILURES)}")
    sys.exit(1)
