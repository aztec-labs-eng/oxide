"""Theorems over the z3 models that subsidies.py generates, and the v6-prod config checked with the same models.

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

from dsl import U256  # noqa: E402
from subsidies import MAX_PRIORITY_FEE_WEI, WAD, deposit_priced_gas, deposit_quote, withdrawal_quote  # noqa: E402

z3.set_param("timeout", 300_000)

SEEDS = pathlib.Path(__file__).resolve().parents[4] / "environments" / "deployments" / "seeds" / "v6-prod"
GWEI = 10**9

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


def seed(path):
    return json.loads((SEEDS / path).read_text())


def deposit_config(bridge, row):
    policy = seed(f"bridges/{bridge}")["policies"]["deposits"]
    fee = seed("forwarding-tables/ftb-v6.json")["rows"][row]["intents"]["deposit"]["sweepTip"]
    return int(fee), int(policy["targetRelayerProfit"]), int(policy["maxSubsidyPerOperation"])


# The relayer's fee is the sweep tip. The pot holds the cap, so it never binds.
DAI_FEE, DAI_PROFIT, DAI_CAP = deposit_config("brg-dai-v6.json", "dai")
SUSDS_FEE, SUSDS_PROFIT, SUSDS_CAP = deposit_config("brg-susds-v6.json", "susds")
# Transaction gas of a DAI first sweep and resweep on mainnet. A relayer covers it plus 768 gas of calldata padding. The
# subsidy prices it less the gap that the forge tests measure between the priced gas and the gas used.
FIRST_SWEEP_GAS, RESWEEP_GAS, CALLDATA_PADDING = 365_391, 280_281, 768
SWEEPS = (
    ("DAI first sweep", FIRST_SWEEP_GAS - 1_893, FIRST_SWEEP_GAS + CALLDATA_PADDING),
    ("DAI resweep", RESWEEP_GAS - 1_244, RESWEEP_GAS + CALLDATA_PADDING),
)
# The transaction gas price that each sweep must stay live at, for every ETH price in the range: the 5 gwei base fee
# target of the relayer profitability doc (29 September 2026) plus the 0.1 gwei priority fee that the subsidies pay.
REQUIRED_LIVE_WEI = 5 * GWEI + MAX_PRIORITY_FEE_WEI
ETH_USD_RANGE = (100 * 10**8, 5_000 * 10**8)
# The ETH/USD feed answer (8 decimals) on 26 October 2026.
ETH_USD_REFERENCE = 232_426_160_316


def quote_env(fee, profit, cap, priced, token_per_eth, gas_price):
    return {
        "fee": z3.IntVal(fee), "reimbursableGas": z3.IntVal(priced), "tokenPerEth": token_per_eth,
        "targetRelayerProfit": z3.IntVal(profit), "maxSubsidyPerOperation": z3.IntVal(cap), "pot": z3.IntVal(cap),
        "txGasPrice": gas_price, "baseFee": gas_price,
    }


def live(priced, cover, gas_price, usd):
    """The quote does not revert and fee + subsidy reaches the payout that the executor requires."""
    token_per_eth = usd * 10**10
    v, r, o, _ = dq.model(quote_env(DAI_FEE, DAI_PROFIT, DAI_CAP, priced, token_per_eth, gas_price))
    return z3.And(z3.Not(r), z3.Not(o), DAI_FEE + v >= ceil_div(cover * gas_price * token_per_eth, WAD))


def live_at(priced, cover, gas_price_wei, usd_lo, usd_hi):
    usd = z3.Int("usdPerEth8")
    s = z3.Solver()
    s.add(usd >= usd_lo, usd <= usd_hi, z3.Not(live(priced, cover, z3.IntVal(gas_price_wei), usd)))
    r = s.check()
    if r == z3.unknown:
        raise RuntimeError(f"the solver returned unknown at {gas_price_wei} wei: {s.reason_unknown()}")
    return r == z3.unsat


def window(priced, cover, usd_lo, usd_hi):
    """The highest gas price, to 0.001 gwei, at which the sweep is live for every ETH price in the range."""
    lo, hi = 0, 1000 * GWEI
    while hi - lo > 10**6:
        mid = (lo + hi) // 2
        lo, hi = (mid, hi) if live_at(priced, cover, mid, usd_lo, usd_hi) else (lo, mid)
    return lo


def live_up_to(tid, priced, cover, limit_wei, usd_lo, usd_hi, label):
    """Every gas price from 1 wei up to the limit, in one query, with a witness that the range is not empty."""
    gp, usd = z3.Int("gasPriceWei"), z3.Int("usdPerEth8")
    hyp = z3.And(gp >= 1, gp <= limit_wei, usd >= usd_lo, usd <= usd_hi)
    check(tid, f"live at every gas price from 1 wei up to {limit_wei / GWEI:.3f} gwei, {label}", hyp,
          live(priced, cover, gp, usd))
    nonvacuous(f"{tid}-witness", f"the range holds a gas price, {label}", hyp, gp == limit_wei)


print(f"\n== v6-prod DAI deposit config: fee {DAI_FEE / WAD}, targetRelayerProfit {DAI_PROFIT / WAD}, "
      f"maxSubsidyPerOperation {DAI_CAP / WAD}")
for name, priced, cover in SWEEPS:
    tid = name.lower().replace(" ", "-")
    live_up_to(f"{tid}-live-at-the-target", priced, cover, REQUIRED_LIVE_WEI, *ETH_USD_RANGE,
               "for every ETH price from $100 to $5,000")
    for (usd_lo, usd_hi), suffix, label in (
        ((ETH_USD_REFERENCE, ETH_USD_REFERENCE), "window-at-the-reference-price", "at ETH = $2,324.26"),
        (ETH_USD_RANGE, "window", "for every ETH price from $100 to $5,000"),
    ):
        limit = window(priced, cover, usd_lo, usd_hi)
        print(f"{name}: live up to {limit / GWEI:.3f} gwei {label}")
        live_up_to(f"{tid}-{suffix}", priced, cover, limit, usd_lo, usd_hi, label)

print("\n== Known gap: the deposit subsidy counts an sUSDS share as $1")
# A share was worth $1.11421 on 26 October 2026. DepositSubsidy._tokenWeiPerEth reads only the ETH/USD feed
# (test/KnownGaps.halmos.t.sol), so it pays shares as if each were worth $1. The fix must flip both checks.
SHARE_USD = 1_114_212_657_365_763_455
sweep_priced, sweep_gas = RESWEEP_GAS - 1_244, RESWEEP_GAS
gp = z3.Int("gasPriceWei")
token_per_eth = ETH_USD_REFERENCE * 10**10
v, r, o, _ = dq.model(quote_env(SUSDS_FEE, SUSDS_PROFIT, SUSDS_CAP, sweep_priced, token_per_eth, gp))
gain = v * SHARE_USD / WAD - sweep_gas * gp * token_per_eth / WAD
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
    o = z3.Optimize()
    o.add(hyp, gain > 0)
    sense(o, gp)
    if o.check() == z3.sat:
        print(f"         the {word} gas price with a gain: {o.model().eval(gp).as_long() / GWEI:.3f} gwei")

if "--results" in sys.argv[1:]:
    pathlib.Path(sys.argv[sys.argv.index("--results") + 1]).write_text(json.dumps(RESULTS, indent=2) + "\n")
if FAILURES:
    print(f"\n{len(FAILURES)} unexpected result(s): {', '.join(FAILURES)}")
    sys.exit(1)
