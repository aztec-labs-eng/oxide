"""Every spec of one run of the subsidy proof check. From proofs/subsidies:

SOLIFT_FORGE=aztec-forge solift run subsidy_specs.specs:SPECS --root ../..
"""

from subsidy_specs import flow_theorems  # noqa: F401  (adds the flow theorems to QUOTE)
from subsidy_specs.deposit_subsidy import PRICED_GAS, QUOTE, SWEEP_GAS_CEILING
from subsidy_specs.withdrawal_subsidy import WITHDRAWAL_QUOTE

SPECS = [QUOTE, PRICED_GAS, SWEEP_GAS_CEILING, WITHDRAWAL_QUOTE]
