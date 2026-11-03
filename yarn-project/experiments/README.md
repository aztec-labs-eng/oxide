# @oxide/experiments

The TypeScript of each experiment, one folder per experiment. AGENTS.md describes what an experiment is and how it touches shared code.

- `sky/`: the client for the Sky savings escrow. It encodes and predicts escrows and builds the withdrawals that fund them.
- `position/`: the client for the position escrow, which moves funds between Main and an ERC-4626 vault position. It encodes and predicts escrows and builds the withdrawals that fund them.
