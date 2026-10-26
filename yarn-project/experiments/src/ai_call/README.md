# AI-planned call (experiment)

This experiment lets an AI assistant in a wallet use an L1 contract that the wallet UI does not support. The user asks in plain language, for example "put my withdrawn DAI into sDAI". A model proposes the call. Deterministic code checks it, the user reviews it, and a withdraw-and-execute withdrawal commits to it.

The model only proposes. It never signs, and it never fills a field that moves value.

## Parts

- `l1-contracts/src/periphery/experiments/ai_call/CallExecutor.sol`: a generic executor, based on the example executor in `engineering-design-docs/withdraw_and_execute.md`. It approves exactly `maxSpend` to the target, calls it with `minGas`, and resets the approval to 0. Then it asserts each output check: the balance of a token at an account must rise by at least `minDelta`, and the executor must not keep the output. A check with a `query` reads the first word of a view call instead of a balance, for a position that is not a token, such as a Morpho Blue supply. With a non-zero `permit2`, the executor approves Permit2 instead of the target, gives the target a Permit2 allowance of `maxSpend` that expires in the same block, and resets both to 0 after the call. If any step fails, the call is undone and the funds fall back: the executor pays `fallbackRelayerTip` and redeposits the rest into the portal under `fallbackRecipientCommitment`. Leftover asset after a successful call goes to the same commitment. The executor holds no funds and no approvals after a call.
- `registry.ts`: the curated token list and the curated protocols (Tier A), with pinned addresses and ABIs.
- `planner.ts`: the `Planner` interface, a `FakePlanner` for tests, and `OpenAiCompatiblePlanner` for a local llama.cpp or Ollama server. When the request names a protocol that is not in the registry, the prompt tells the model to write `none` as the protocol, and the verifier refuses it.
- `call_arguments.ts`: fills each argument from the proposal and refuses what the model must not write.
- `verifier.ts`: `verifyProposal`, which does not trust the model, and two simulations of `execute`. `anvilSimulation` uses snapshots and impersonation, so use it on a private fork only. `rpcSimulation` uses `eth_simulateV1` and changes no chain state, so a wallet can use it on a shared chain.
- `call_payload.ts` and `call_withdrawal.ts`: encode and hash the payload, and turn an approved payload into the `WithdrawOperation` that `submit` takes. With `finalizationRequestBroadcastParams`, the initiation tx broadcasts the finalization request with the payload.
- `sandbox_registry.ts`, `sandbox_interactions.ts` and `merkle_tree.ts`: the curated registry of a local sandbox with 20 DeFi interactions, the scripted proposal of each one, and the Merkle tree of its airdrop. The zk.money wallet deploys the contracts on its sandbox and runs each interaction through the planner interface, the verifier, a withdrawal and its relayer. `l1-contracts/test/periphery/experiments/ai_call/external/` holds the real Uniswap V2 router, WETH9, MerkleDistributor, Permit2 and Morpho Blue releases that it deploys, and `build.sh` rebuilds them. `AiCallDefiMocks.sol` holds the faithful mocks.
- `demo.ts`: a mainnet-fork demo. Build the package, then run `MAINNET_FORK_RPC_URL=<rpc> node dest/ai_call/demo.js "<request>"`. `ANVIL_BIN` overrides the `anvil` binary. Set `AI_CALL_LLM_URL` (for example `http://127.0.0.1:11434/v1`) and `AI_CALL_LLM_MODEL` to plan with a local model.

## Trust boundary

The threat is an attacker who knows how the wallet works. The attacker deploys a contract whose name or docs say "use this one for a Uniswap swap". The contract behaves well in the wallet's fork simulation. Then a toggle, such as an owner flag, a block number, or the coinbase, sends the funds to the attacker at execution. Withdraw-and-execute widens this window, because execution happens minutes after the user commits the payload.

So the simulation is advice, never enforcement. These rules decide:

1. **The on-chain outcome check decides, not the target.** The executor asserts the output delta at the user's recipient, an exact approval that ends at 0, no output left in the executor, and a spend bound. A toggle that redirects funds fails the check, and the funds fall back to the user's L2 commitment.
2. **The model never fills value-moving fields.** It writes `$RECIPIENT`, `$EXECUTOR`, `$SPENDABLE` and `$TOKEN:<symbol>` placeholders, and the verifier refuses any literal address. The verifier also refuses any hex that the model writes for a `bytes` or `bytesN` argument, because bytes can hide an address. The wallet builds every bytes value: `$V3_PATH:<SYMBOL>,<fee>,<SYMBOL>` is a packed Uniswap v3 path of curated tokens, `$COMMANDS:<name>,...` packs the command codes of a curated protocol, `{"$encode": "<name>", "args": [...]}` encodes a curated encoding with the same placeholder rules inside, and `$DATA:<name>` is a value that the registry curates, such as a pool id. The model sees only the names. The review shows what each built value means. `"0x"` is the only literal bytes value. Wallet code fills the recipient, the fallback commitment, the output token, `minOut` and the deadline from user-confirmed inputs. The output token comes from the curated list, so a fake "USDC" cannot satisfy the check.
3. **Targets are tiered.**
   - Tier A: a protocol in the curated registry. The registry supplies the address, the ABI and the allowed actions. The model picks only the protocol, the action and the arguments.
   - Tier B: a contract the user named, with an ABI from Sourcify. The verifier allows it only when the whole outcome is a balance delta of a curated token to the user, and the review shows an "unverified contract" warning.
   - Tier C: an outcome that no curated check can assert, such as an uncurated share token or position, or an approval to a third party other than the curated Permit2. The verifier refuses it.
4. **Contract text is untrusted data.** The planner sees the request, the registry, and the function names and argument types of the named contract, in fenced data blocks. It never sees NatSpec, docs, events or errors. Nothing it reads can change the target or a limit, because the verifier takes both from the registry and the user.

The verifier then simulates `execute` with the real amount on an anvil fork. It refuses a call that reverts, falls back, gives the user nothing, or leaves tokens in the executor. Without a user minimum, it quotes `minOut` as the simulated output less 0.5%.

## Known gaps and residual risks

- **Tier B trust.** The on-chain check bounds the loss of a Tier B call to the gap between the simulated output and `minOut`. A malicious contract can still take that gap.
- **The curated list is a new trust root.** A wrong token or protocol address in the registry defeats the checks. The list needs the same review and pinning as a deployment manifest.
- **MEV on `minOut`.** The call settles on L1 minutes later and in public. A searcher can move the price down to `minOut`. Private relay submission and a tight slippage limit the loss.
- **Latency and state drift.** A quote that is right now can fall back later. A fallback is safe, but the user pays the fallback tip and waits for a redeposit.
- **Privacy.** The output goes to a public L1 recipient, which links the withdrawal to that address. A return leg that redeposits the output into Oxide would hide it, but it needs an L2 deposit for each output asset.
- **Auth gap.** The target sees the shared executor as `msg.sender`. A later action on a position, such as a withdrawal from a vault where the executor holds shares, cannot authenticate the user. This PoC sends the output straight to the user.
- **Multi-asset input.** The executor spends only the portal asset.
- **Relayer support.** The initiation tx broadcasts the finalization request, which carries the user payload. A relayer finalizes a withdrawal through any executor from that request, and simulation decides if it pays enough to relay. The executor accepts the relayer payload that the relayer sends: the 20-byte tip recipient.
- **Fallback limits.** The fallback redeposit can hit the portal caps. Then the withdrawal reverts and stays pending until the caps allow it.
- **Verifier scope.** The verifier encodes scalars, arrays and tuples. The model writes a tuple as an object keyed by field name, and every placeholder rule applies to each field. It calls a payable function with no ETH. Signed integers and every integer width are range-checked.
- **Count outputs.** For an ERC-721 token, which the registry marks as `count`, the minimum is the whole simulated count, because 0.5% of 1 rounds to 0.
- **Wallet-filled data.** A protocol's `requestData` names values that the wallet fills for each request, such as a Merkle proof for the recipient. The model writes `$DATA:<name>` and never sees the value. A wrong value makes the call fail and the funds fall back.
- **Integers can carry addresses.** A target whose ABI types an address as an integer, for example a `uint256` that packs a pool address, lets the model choose that address. Curate only actions whose addresses have the `address` type. For a Tier B call, the outcome check bounds the loss.
