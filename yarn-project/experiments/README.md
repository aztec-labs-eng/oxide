# @oxide/experiments

Experimental features that are not part of the product yet. Each experiment is one folder under `src/`, and the package index re-exports it with one line.

## The convention

- One folder per experiment. `src/sky/` is the Sky savings experiment, and its design is in [`src/sky/README.md`](./src/sky/README.md); the next one gets its own sibling folder.
- An experiment owns all of its TypeScript. It does not add files to another package.
- An experiment touches shared code only through one-line hooks:
  - a target in `yarn-project/l1-contracts/scripts/gen_abis.mjs` for each of its Solidity contracts, so the generated ABI is available at `@oxide/l1-contracts/abis/<Contract>.js`;
  - one line in `src/index.ts` of this package, and at most one `scripts` entry in `package.json` for its command.
- An experiment is removed by a delete: remove `src/<experiment>/`, its line in `src/index.ts`, its ABI targets, and its Solidity under `l1-contracts/src/periphery/experiments/<experiment>/` and `l1-contracts/test/periphery/experiments/<experiment>/`. Nothing else must change.

## Rules

- Do not import an experiment from a non-experimental package. The dependency points one way: an experiment imports the product, the product does not import an experiment.
- Do not change a shared package to make an experiment work. If a change is necessary, it must be general and must stand on its own after the experiment is deleted.
