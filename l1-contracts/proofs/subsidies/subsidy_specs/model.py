"""Helpers that read an extracted model, and the constants that the contracts compile."""

import pathlib
import re

from solift.ir import Const, walk
from solift.theorem import Terms

OXIDE_CONSTANTS = pathlib.Path(__file__).resolve().parents[3] / "src" / "generated" / "OxideConstants.gen.sol"


def oxide_constant(name: str) -> int:
    """A uint constant of OxideConstants, as src/generated/OxideConstants.gen.sol defines it."""
    found = re.search(rf"\buint\d*\s+internal\s+constant\s+{name}\s*=\s*(\d+)\s*;", OXIDE_CONSTANTS.read_text())
    if found is None:
        raise KeyError(f"OxideConstants defines no uint constant {name}")
    return int(found.group(1))


def constant(q: Terms, name: str) -> int:
    """The value of a named constant that the model uses, such as MAX_PRIORITY_FEE_WEI, as the contract defines it."""
    for function in (q.model.function, *q.model.callees):
        for e in walk(function):
            if isinstance(e, Const) and e.name is not None and e.name.rpartition(".")[2] == name:
                return e.value
    raise KeyError(f"{q.model.name} uses no constant {name}")
