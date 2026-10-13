# @oxide/experiments

The TypeScript of each experiment, one folder per experiment. AGENTS.md describes what an experiment is and how it touches shared code.

- `ai_call/`: an AI-planned generic call through the `CallExecutor`. A model proposes the call, and deterministic code and on-chain output checks decide. See `src/ai_call/README.md`.
- `sky/`: the client for the Sky savings escrow. It encodes and predicts escrows and builds the withdrawals that fund them.
