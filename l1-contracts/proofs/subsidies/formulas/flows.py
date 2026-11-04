"""The mainnet deposit flows that the subsidy proof check covers, read from the seeds and from gas.json.

A flow is one execution variant (a row of gas.json) of one intent of one forwarding-table row, in an environment whose
profile is on chain 1. Its fee is the row's sweep tip, and its config is the deposit policy of the row's bridge. Its gas
row gives two upper bounds that forge pins: `coverGas`, on the gas that the relayer submits to cover, and `unpricedGas`,
on that gas less the gas that the subsidy prices.
"""

import json
import pathlib
from dataclasses import dataclass

import z3

from subsidies import MAX_PRIORITY_FEE_WEI, WAD, deposit_quote

ROOT = pathlib.Path(__file__).resolve().parents[4]
PROFILES = ROOT / "environments" / "profiles"
SEEDS = ROOT / "environments" / "deployments" / "seeds"
GAS = pathlib.Path(__file__).resolve().parents[1] / "gas.json"

GWEI = 10**9
# The highest ETH/USD feed answer (8 decimals) that each flow must be live at. A flow live there is live at every
# lower ETH price (the liveness-dominates-lower-prices theorem in prove.py).
ETH_USD_MAX = 5_000 * 10**8
# The transaction gas price that each flow must be live at: a base fee plus the priority fee that the subsidies pay.
DEFAULT_TARGET_WEI = 5 * GWEI + MAX_PRIORITY_FEE_WEI
TARGET_WEI: dict[tuple[str, str], int] = {}
# The intents that the deposit subsidy model covers. A user operation can make the relayer raise its gas limit, which
# the liveness argument does not cover.
INTENTS = ("deposit", "registration")
# Intents that a mainnet table routes and that the model does not cover, each with the Linear issue that settles it.
# The check notes such an intent while its sweep gas ceiling is above 0. It fails on an entry that no mainnet table
# routes with a ceiling above 0, so the fix makes the check fail until its entry goes.
UNMODELED_INTENTS: dict[str, str] = {
    # A passkey addition runs a user operation. The plan stops its subsidy with a ceiling of 0.
    "add_passkey": "OX-2391",
}
# Flows that are not live at their target, each with the Linear issue that fixes it. prove.py expects each one to
# fail, so a fix makes the check fail until its entry goes.
GAP_FLOWS: dict[str, str] = {
    # The registration gas ceiling clips a DAI-input registration by more gas than the 0.5 DAI fee covers.
    "v6-prod/dai/registration/daiRegistrationFirstSweep": "OX-2320",
    "v6-prod/dai/registration/daiRegistrationSweep": "OX-2320",
    # The deposit gas ceiling clips an sUSDS first sweep by about 4.9k gas, more than the config's profit covers.
    "v6-prod/susds/deposit/susdsDepositFirstSweep": "OX-2320",
    # DAI already in a USDC or USDT SIPA makes the refund estimate too large, so the subsidy prices too little gas.
    "v6-prod/dai/deposit/daiDepositFirstSweepUsdcIdleDai": "OX-2327",
    "v6-prod/dai/deposit/daiDepositResweepUsdcIdleDai": "OX-2327",
    "v6-prod/dai/deposit/daiDepositFirstSweepUsdtIdleDai": "OX-2327",
    "v6-prod/dai/deposit/daiDepositResweepUsdtIdleDai": "OX-2327",
    "v6-prod/dai/registration/daiRegistrationFirstSweepUsdcIdleDai": "OX-2327",
    "v6-prod/dai/registration/daiRegistrationSweepUsdcIdleDai": "OX-2327",
    "v6-prod/dai/registration/daiRegistrationFirstSweepUsdtIdleDai": "OX-2327",
    "v6-prod/dai/registration/daiRegistrationSweepUsdtIdleDai": "OX-2327",
}


@dataclass(frozen=True)
class Flow:
    env: str
    row: str
    intent: str
    variant: str
    tier: str
    fee: int
    profit: int
    cap: int
    cover: int
    unpriced: int
    target: int

    @property
    def id(self) -> str:
        return f"{self.env}/{self.row}/{self.intent}/{self.variant}"

    @property
    def priced(self) -> int:
        return self.cover - self.unpriced


def token_per_eth(usd_per_eth_8: int) -> int:
    """Token units per ETH for an 18-decimal token worth $1, from an ETH/USD answer with 8 decimals."""
    return usd_per_eth_8 * 10**10


def live(fee, profit, cap, priced, cover, gas_price, tokens_per_eth, margin=0, pot=None):
    """The quote does not revert, and fee + subsidy reaches the payout that the executor requires plus `margin`. The
    transaction gas price is `gas_price`, at most the base fee plus MAX_PRIORITY_FEE_WEI, so the subsidy prices it."""
    v, r, o, _ = deposit_quote().model(
        {
            "fee": fee, "reimbursableGas": priced, "tokenPerEth": tokens_per_eth, "targetRelayerProfit": profit,
            "maxSubsidyPerOperation": cap, "pot": cap if pot is None else pot, "txGasPrice": gas_price,
            "baseFee": gas_price,
        }
    )
    required = (cover * gas_price * tokens_per_eth + WAD - 1) / WAD
    return z3.And(z3.Not(r), z3.Not(o), fee + v >= required + margin)


def holds(expr) -> bool:
    s = z3.Solver()
    s.add(z3.Not(expr))
    result = s.check()
    if result == z3.unknown:
        raise RuntimeError(f"the solver returned unknown: {s.reason_unknown()}")
    return result == z3.unsat


def live_at_corner(flow: Flow, gas_price: int, usd_per_eth_8: int = ETH_USD_MAX, cap: int | None = None,
                   profit: int | None = None) -> bool:
    """Live, with a 1 token-wei margin, at the flow's gas bounds."""
    return holds(
        live(
            z3.IntVal(flow.fee), z3.IntVal(flow.profit if profit is None else profit),
            z3.IntVal(flow.cap if cap is None else cap), z3.IntVal(flow.priced), z3.IntVal(flow.cover),
            z3.IntVal(gas_price), z3.IntVal(token_per_eth(usd_per_eth_8)), margin=1,
        )
    )


def _number(value, what: str, problems: list[str]) -> int | None:
    try:
        return int(value)
    except (TypeError, ValueError):
        problems.append(f"{what} is {value!r}, not a number")
        return None


def mainnet_envs() -> list[str]:
    envs = []
    for path in sorted(PROFILES.glob("*.json")):
        if json.loads(path.read_text()).get("chain", {}).get("chainId") == 1:
            envs.append(path.stem)
    return envs


def _bridge(env: str, key: str, tag: str) -> pathlib.Path | None:
    bridges = SEEDS / env / "bridges"
    default = bridges / f"brg-{key}-{tag}.json"
    if default.exists():
        return default
    found = sorted(bridges.glob(f"brg-{key}-*.json"))
    return found[0] if len(found) == 1 else None


def sweep_gas_ceilings(env: str) -> dict[str, int] | None:
    """The sweep gas ceiling of each intent in the env's name-core seed, or None without exactly one name core."""
    cores = sorted((SEEDS / env / "name-cores").glob("*.json"))
    if len(cores) != 1:
        return None
    ceilings = json.loads(cores[0].read_text())["deployment"]["sweepGasCeilings"]
    return {intent: int(gas) for intent, gas in ceilings.items()}


def flows() -> tuple[list[Flow], list[str], list[str]]:
    """Each mainnet flow, the problems that leave a flow unchecked, and notes for the log."""
    gas = json.loads(GAS.read_text())["rows"]
    found, problems, notes = [], [], []
    unmodeled = set()
    for env in mainnet_envs():
        tables = sorted((SEEDS / env / "forwarding-tables").glob("ftb-*.json"))
        if not tables:
            notes.append(f"{env}: no routes (no forwarding table)")
            continue
        ceilings = sweep_gas_ceilings(env)
        if ceilings is None:
            problems.append(f"{env}: no single name-core seed gives the sweep gas ceilings")
            continue
        for table in tables:
            tag = table.stem.removeprefix("ftb-")
            for key, row in json.loads(table.read_text())["rows"].items():
                for intent, fees in row["intents"].items():
                    where = f"{env} {table.name} row {key} {intent}"
                    if ceilings.get(intent, 0) == 0:
                        notes.append(f"{where}: no subsidy (sweep gas ceiling 0)")
                        continue
                    if intent not in INTENTS:
                        if intent in UNMODELED_INTENTS:
                            unmodeled.add(intent)
                            notes.append(f"{where}: not modeled, known gap {UNMODELED_INTENTS[intent]}")
                        else:
                            problems.append(f"{where}: the liveness model covers only {', '.join(INTENTS)}")
                        continue
                    bridge = _bridge(env, key, tag)
                    if bridge is None:
                        problems.append(f"{where}: no bridge seed brg-{key}-{tag}.json")
                        continue
                    policy = json.loads(bridge.read_text())["policies"]["deposits"]
                    fee = _number(fees["sweepTip"], f"{where} sweepTip", problems)
                    profit = _number(policy["targetRelayerProfit"], f"{bridge.name} targetRelayerProfit", problems)
                    cap = _number(policy["maxSubsidyPerOperation"], f"{bridge.name} maxSubsidyPerOperation", problems)
                    variants = {v: g for v, g in gas.items() if g["row"] == key and g["intent"] == intent}
                    if not variants:
                        problems.append(f"{where}: no gas row in gas.json. Add one, with its forge pin")
                    if None in (fee, profit, cap):
                        continue
                    for variant, g in sorted(variants.items()):
                        if "unreachable" in g:
                            notes.append(f"{env}/{key}/{intent}/{variant}: unreachable: {g['unreachable']}")
                            continue
                        found.append(
                            Flow(env, key, intent, variant, g["tier"], fee, profit, cap, int(g["coverGas"]),
                                 int(g["unpricedGas"]), TARGET_WEI.get((key, intent), DEFAULT_TARGET_WEI))
                        )
    for stale in sorted(UNMODELED_INTENTS.keys() - unmodeled):
        problems.append(f"flows.UNMODELED_INTENTS names {stale}, which no mainnet table routes with a ceiling above 0")
    return found, problems, notes
