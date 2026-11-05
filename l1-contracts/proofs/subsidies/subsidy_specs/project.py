"""The l1-contracts project that every spec builds, with the subsidy-proofs profile of foundry.toml.

`Project.foundry` does not fit this layout, so the project is built by hand:

- the profile's `src` is proofs/subsidies/src, which holds only the harnesses. The contracts under test are in `src`,
  which the profile reaches through the @core and @periphery remappings, so the run copies `src` too;
- the remappings also map @nitro-validator and @solarity into .deps, which the run links;
- the links call the setup contracts of proofs/subsidies/test/SubsidySetup.sol, which the run copies.

The root is the l1-contracts directory, so that `solift.run.load` finds the project without the command line.
"""

import pathlib

from solift import Project

L1 = pathlib.Path(__file__).resolve().parents[3]

PROJECT = Project(
    root=L1,
    profile="subsidy-proofs",
    link=("foundry.toml", "node_modules", ".deps"),
    copy=("src", "proofs/subsidies/src/SubsidyHarnesses.sol", "proofs/subsidies/test/SubsidySetup.sol"),
    generated="proofs/subsidies/test/solift",
)
