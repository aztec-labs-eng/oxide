"""The mainnet flows that the subsidy check covers, read from the seeds and from gas.json.

A deposit flow is one execution variant (a row of gas.json) of one SIPA type of one forwarding-table row, in an environment
whose profile is on chain 1. Its fee is the sweep tip that the name-core seed gives the type on the row, and its config is
the deposit policy of the row's bridge.

A withdrawal flow is one execution variant of the withdrawals of one bridge with a withdrawal subsidy, in an environment
whose profile is on chain 1. Its config is the stablecoin withdrawal pricing of the bridge, and its tip is the relayer
tip that a wallet puts in each withdrawal (`WITHDRAWAL_TIP`).

The gas row of a flow gives two upper bounds that forge pins: `coverGas`, on the gas that the relayer submits to cover,
and `unpricedGas`, on that gas less the gas that the subsidy prices.
"""

import json
import pathlib
import re
from dataclasses import dataclass

import gas_rows

ROOT = pathlib.Path(__file__).resolve().parents[2]
PROFILES = ROOT / "environments" / "profiles"
SEEDS = ROOT / "environments" / "deployments" / "seeds"
OXIDE_CONSTANTS = ROOT / "l1-contracts" / "src" / "generated" / "OxideConstants.gen.sol"


def oxide_constant(name: str) -> int:
    """A uint constant of OxideConstants, as src/generated/OxideConstants.gen.sol defines it."""
    found = re.search(rf"\buint\d*\s+internal\s+constant\s+{name}\s*=\s*(\d+)\s*;", OXIDE_CONSTANTS.read_text())
    if found is None:
        raise KeyError(f"OxideConstants defines no uint constant {name}")
    return int(found.group(1))


GWEI = 10**9
# The priority fee that the subsidies price on top of the base fee.
MAX_PRIORITY_FEE_WEI = oxide_constant("MAX_PRIORITY_FEE_WEI")
# The highest ETH/USD feed answer (8 decimals) that each flow must be live at. A flow live there is live at every
# lower ETH price (the lower-price argument of README.md, which the lower-price tests sample).
ETH_USD_MAX = 3_900 * 10**8
# The transaction gas price that each flow must be live at: a base fee plus the priority fee that the subsidies pay.
TARGET_WEI = 3 * GWEI + MAX_PRIORITY_FEE_WEI
# The SIPA types that the deposit subsidy model covers. A user operation can make the relayer raise its gas limit, which
# the liveness argument does not cover, so a routed type outside this list must have a sweep gas ceiling of 0.
SIPA_TYPES = ("deposit", "registration")
# The operation of the withdrawal rows of gas.json.
WITHDRAWAL_OPERATION = gas_rows.WITHDRAWAL_OPERATION
# The relayer tip that a wallet puts in each plain withdrawal, in token-wei: 0.10 of the bridge's token. The wallets do
# not change it with the gas price.
WITHDRAWAL_TIP = 10**17
# The gas rows of a withdrawal bridge, by the address of its underlying token.
WITHDRAWAL_ROWS = {
    "0x6b175474e89094c44da98b954eedeac495271d0f": "dai",
    "0xa3931d71877c0e7a3148cb7eb4463524fec27fbd": "susds",
    "0xbeef088055857739c12cd3765f20b7679def0f51": "steakusdc",
}
# The sUSDS and steakUSDC withdrawal flows, which the v6-prod withdrawal pricing of their bridges does not pay at their
# target, each with the Linear issue that fixes it. The wallet's tip and the cap (0.25) give the relayer at most 0.35 of
# the token, and a withdrawal costs 7.84 to 8.40 at the target. At the fork's prices, the simulated payout does not clear
# the relayer's quoted cost either, so the relayer defers each of them. The sUSDS pricing waits for the value of an sUSDS
# share. The steakUSDC flows leave more gas unpriced than the tip pays for, so no pricing makes them live.
WITHDRAWAL_PRICING_GAPS: dict[str, str] = {
    "v6-prod/susds/withdrawal/susdsWithdrawalSusds": "OX-2495",
    "v6-prod/susds/withdrawal/susdsWithdrawalSusdsDonated": "OX-2495",
    "v6-prod/susds/withdrawal/susdsWithdrawalSusdsSkippedGasShare": "OX-2495",
    "v6-prod/susds/withdrawal/susdsWithdrawalSusdsSkippedGasShareDonated": "OX-2495",
    "v6-prod/steakusdc/withdrawal/steakusdcWithdrawalSteakusdc": "OX-2496",
    "v6-prod/steakusdc/withdrawal/steakusdcWithdrawalSteakusdcDonated": "OX-2496",
    "v6-prod/steakusdc/withdrawal/steakusdcWithdrawalSteakusdcSkippedGasShare": "OX-2496",
    "v6-prod/steakusdc/withdrawal/steakusdcWithdrawalSteakusdcSkippedGasShareDonated": "OX-2496",
}
# The registration flows that install two passkeys, which the v6-prod registration ceiling does not cover, each with the
# Linear issue that fixes it. The ceiling is sized for one passkey, and the second passkey adds about 125,000 gas, so
# the subsidy does not price 60,000 to 94,000 gas of the sweep. The sweep tip does not pay that gas at the target.
TWO_PASSKEY_CEILING_GAPS: dict[str, str] = {
    "v6-prod/dai/registration/daiRegistrationFirstSweepTwoPasskeys": "OX-2566",
    "v6-prod/dai/registration/daiRegistrationSweepTwoPasskeys": "OX-2566",
    "v6-prod/dai/registration/daiRegistrationFirstSweepUsdcTwoPasskeys": "OX-2566",
    "v6-prod/dai/registration/daiRegistrationSweepUsdcTwoPasskeys": "OX-2566",
    "v6-prod/dai/registration/daiRegistrationFirstSweepUsdtTwoPasskeys": "OX-2566",
    "v6-prod/dai/registration/daiRegistrationSweepUsdtTwoPasskeys": "OX-2566",
}
# Flows that are not live at their target, each with the Linear issue that fixes it. Its corner test asserts the
# shortfall, so a fix makes the check fail until its entry goes.
GAP_FLOWS: dict[str, str] = {
    **WITHDRAWAL_PRICING_GAPS,
    **TWO_PASSKEY_CEILING_GAPS,
}
# The registration flows, whose UserOp needs EntryPoint to have more gas than 3/2 of the relay's gas (AA95), so the
# relayer doubles its gas limit, and its cover becomes about twice the gas that the relay uses. The relayer defers them
# at the fork's prices.
REGISTRATION_ESCALATION_GAPS: dict[str, str] = {
    f"v6-prod/dai/registration/daiRegistration{sweep}{passkeys}": "OX-2325"
    for passkeys in ("", "TwoPasskeys")
    for sweep in ("FirstSweep", "Sweep", "FirstSweepUsdc", "SweepUsdc", "FirstSweepUsdt", "SweepUsdt")
}

# Flows whose measured settlement (test/subsidy-check/fork/DepositSubsidy.settlements.fork.t.sol) is not live at
# the target corner, each with the Linear issue that fixes it. The measured gas is below the bounds of gas.json, so
# this set can be smaller than GAP_FLOWS. Its test asserts the shortfall, so a fix makes the check fail until its
# entry goes.
SETTLEMENT_GAP_FLOWS: dict[str, str] = {
    # The tests of the registration gaps require the escalation (GAS_LIMIT_ESCALATION_ISSUE), and the other gap tests
    # require that the first gas limit confirms.
    **REGISTRATION_ESCALATION_GAPS,
    **WITHDRAWAL_PRICING_GAPS,
}
# The issue of the settlement gaps where the relayer's first gas limit does not confirm, so the relayer raises it.
GAS_LIMIT_ESCALATION_ISSUE = "OX-2325"
# The settlement gaps that the relayer defers at the fork's prices, because the simulated payout does not clear its
# quoted cost. Their tests assert that the relayer does not send them, and the tests of the other gaps assert that it
# sends them at a payout that clears the cost.
DEFERRED_GAP_FLOWS: frozenset[str] = frozenset({
    *REGISTRATION_ESCALATION_GAPS,
    *WITHDRAWAL_PRICING_GAPS,
})
# Flows where a relayer that holds the token gains from relaying its own sweep, at the fork's prices and the real token
# value, each with its Linear issue. Its test asserts the gain.
FARMING_GAP_FLOWS: dict[str, str] = {
    # The deposit subsidy values an sUSDS share at $1, and a share is worth more.
    "v6-prod/susds/deposit/susdsDepositFirstSweep": "OX-2234",
    "v6-prod/susds/deposit/susdsDepositResweep": "OX-2234",
    # The deposit subsidy values a steakUSDC share at $1, and a share is worth more.
    "v6-prod/steakusdc/deposit/steakusdcDepositFirstSweep": "OX-2234",
    "v6-prod/steakusdc/deposit/steakusdcDepositResweep": "OX-2234",
}


@dataclass(frozen=True)
class Flow:
    env: str
    row: str
    operation: str
    variant: str
    fee: int
    profit: int
    cap: int
    cover: int
    unpriced: int
    target: int

    @property
    def id(self) -> str:
        return f"{self.env}/{self.row}/{self.operation}/{self.variant}"

    @property
    def priced(self) -> int:
        return self.cover - self.unpriced


@dataclass(frozen=True)
class WithdrawalFlow:
    env: str
    row: str
    variant: str
    tip: int
    start: int
    cap: int
    cover: int
    unpriced: int
    target: int
    operation: str = WITHDRAWAL_OPERATION

    @property
    def id(self) -> str:
        return f"{self.env}/{self.row}/{self.operation}/{self.variant}"

    @property
    def priced(self) -> int:
        return self.cover - self.unpriced


def token_per_eth(usd_per_eth_8: int) -> int:
    """Token units per ETH for an 18-decimal token worth $1, from an ETH/USD answer with 8 decimals."""
    return usd_per_eth_8 * 10**10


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


def flows() -> tuple[list[Flow], list[str], list[str]]:
    """Each mainnet flow, the problems that leave a flow unchecked, and notes for the log."""
    gas = gas_rows.rows()
    found, problems, notes = [], [], []
    for env in mainnet_envs():
        cores = sorted((SEEDS / env / "name-cores").glob("*.json"))
        if not cores:
            notes.append(f"{env}: no routes (no name core)")
            continue
        if len(cores) != 1:
            problems.append(f"{env}: more than one name-core seed gives the sweep fees and the sweep gas ceilings")
            continue
        core = cores[0]
        tag = core.stem.removeprefix("nc-")
        deployment = json.loads(core.read_text())["deployment"]
        ceilings = {sipa_type: int(gas) for sipa_type, gas in deployment["sweepGasCeilings"].items()}
        fees_by_type = deployment["sweepFees"]
        for key in dict.fromkeys(key for rows in fees_by_type.values() for key in rows):
            for sipa_type, rows in fees_by_type.items():
                if key not in rows:
                    continue
                fees = rows[key]
                where = f"{env} {core.name} row {key} {sipa_type}"
                if ceilings.get(sipa_type, 0) == 0:
                    notes.append(f"{where}: no subsidy (sweep gas ceiling 0)")
                    continue
                if sipa_type not in SIPA_TYPES:
                    problems.append(f"{where}: the liveness model covers only {', '.join(SIPA_TYPES)}")
                    continue
                bridge = _bridge(env, key, tag)
                if bridge is None:
                    problems.append(f"{where}: no bridge seed brg-{key}-{tag}.json")
                    continue
                policy = json.loads(bridge.read_text())["policies"]["deposits"]
                fee = _number(fees["sweepTip"], f"{where} sweepTip", problems)
                profit = _number(policy["targetRelayerProfit"], f"{bridge.name} targetRelayerProfit", problems)
                cap = _number(policy["maxSubsidyPerOperation"], f"{bridge.name} maxSubsidyPerOperation", problems)
                variants = {v: g for v, g in gas.items() if g["row"] == key and g["operation"] == sipa_type}
                if not variants:
                    problems.append(f"{where}: no gas row in gas.json. Add one, with its forge pin")
                if None in (fee, profit, cap):
                    continue
                for variant, g in sorted(variants.items()):
                    found.append(
                        Flow(
                            env,
                            key,
                            sipa_type,
                            variant,
                            fee,
                            profit,
                            cap,
                            int(g["coverGas"]),
                            int(g["unpricedGas"]),
                            TARGET_WEI,
                        )
                    )
    return found, problems, notes


def _pending(value) -> bool:
    return isinstance(value, str) and value.startswith("PENDING_")


def withdrawal_flows() -> tuple[list[WithdrawalFlow], list[str], list[str]]:
    """Each mainnet withdrawal flow, the problems that leave a flow unchecked, and notes for the log."""
    gas = gas_rows.withdrawal_rows()
    found, problems, notes = [], [], []
    for env in mainnet_envs():
        for bridge in sorted((SEEDS / env / "bridges").glob("*.json")):
            where = f"{env} {bridge.name}"
            seed = json.loads(bridge.read_text())
            deployment = seed.get("deployment", {})
            if not deployment.get("withdrawalSubsidyEnabled"):
                notes.append(f"{where}: no withdrawal subsidy")
                continue
            pricing = seed.get("policies", {}).get("pricing", {})
            start = pricing.get("stablecoinWithdrawalSubsidyStartPriceWei")
            cap = pricing.get("maxSubsidyPerStablecoinWithdrawal")
            if _pending(start) or _pending(cap) or _pending(deployment.get("withdrawalFee")):
                notes.append(f"{where}: no withdrawal flows (the withdrawal fee or pricing is pending)")
                continue
            underlying = str(deployment.get("underlyingAddress", "")).lower()
            key = WITHDRAWAL_ROWS.get(underlying)
            if key is None:
                problems.append(f"{where}: no withdrawal gas rows for the token {underlying}. Add them, with pins")
                continue
            start = _number(start, f"{bridge.name} stablecoinWithdrawalSubsidyStartPriceWei", problems)
            cap = _number(cap, f"{bridge.name} maxSubsidyPerStablecoinWithdrawal", problems)
            variants = {v: g for v, g in gas.items() if g["row"] == key}
            if not variants:
                problems.append(f"{where}: no withdrawal gas row in gas.json. Add one, with its forge pin")
            if None in (start, cap):
                continue
            for variant, g in sorted(variants.items()):
                found.append(
                    WithdrawalFlow(
                        env,
                        key,
                        variant,
                        WITHDRAWAL_TIP,
                        start,
                        cap,
                        int(g["coverGas"]),
                        int(g["unpricedGas"]),
                        TARGET_WEI,
                    )
                )
    return found, problems, notes
