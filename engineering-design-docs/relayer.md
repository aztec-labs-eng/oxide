# Relayer

> **Do not change this document with an AI agent.** Only humans write this file.

The purpose of the relayer is to finish actions on L1 on behalf of users without them needing to own ETH for gas.

Relayer is a long-running process that is looking for operations to be executed and that are publicly emitted by anyone on the `Broadcaster` contract deployed on Aztec L2.

The data constituting L1 operation are:
- `target` - Ethereum address of the contract that is to be called
- `calldata` - The calldata to be used to invoke a function on the `target`
- `payout_token` - Ethereum address of the ERC20 contract that is used to pay the relayer
- `condition` - A condition that determines whether a given operation is ready to be executed

Condition kinds:

| Kind | Fires when |
| --- | --- |
| `Immediate` | at discovery |
| `Balance` | a token balance reaches a recipient |
| `BroadcastBlockProven` | the L2 block carrying the broadcast is proven |


`Immediate` condition is used when a given operation can be immediately executed on Ethereum.
`Balance` condition means that a given operation can be executed only when a given `recipient` address receives a `token` (both `recipient` and `token` are specified in the `Condition` struct).
`BroadcastBlockProven` condition implies that a given operation can be executed only when an Aztec block in which the L2 transaction (tx) that emitted the operation was included is proven on L1.

This need for `Condition` along with us wanting to use Aztec L2 for broadcasting the L1 operations is the reason why it's not practical to use ERC4337 relayers for the purposes of zk.money:
- We use `Balance` condition when relaying a SIPA that has not yet been funded at the time of broadcasting.
- We use `BroadcastBlockProven` condition to process a withdrawal (withdrawal is available to process once the corresponding L2 to L1 message is in the `Outbox` on L1 which is when a given L2 block is proven on L1).

We want to use Aztec L2 to broadcast because we are commonly sending a private log to some L2 recipient with an information about a given operation that is then used by the L2 recipient for discovery purposes (e.g. it can inform the L2 recipient about a deposit to Aztec).

Other than this the relayer behaves just like ERC4337 relayer - the relayer is not trusted and it's profit motivated.
It simulates a given operation and decides to submit it on L1 only if it's profitable to do so.

There will be multiple relayers that are in competition with each other.
Hence we don't need to worry about relaying liveness and the relayer can treat individual operations as ephemeral piece of data
that if it gets dropped from his db/memory for whatever reason will be relayed by a different relayer.

Given this competition and given that relaying is permissionless the relayer needs to protect himself against reverts.
This is achieved by:
- Relaying the operations via an `OperationExecutor` contract that at the end of executions checks if the amount of funds received in `payoutToken` is enough to cover the gas cost (called `_minPayout` in the contract)
- setting a max gas price of a transaction that guarantees that we don't pay more than `_minPayout` worth of ETH for the transaction gas,
- submitting the transaction via Flashbots Protect RPC in order for the relayer to not need to pay for reverts and to protect himself against frontrunning by MEV searcher bots that are always scanning the public Ethereum mempool.



## The channel

Anyone can call a broadcast function on the L2 SIPA broadcaster contract with `(target, payoutToken, l1Calldata, condition)`. There are multiple variants of the broadcast function with different calldata sizes (2KB, 4KB, 16KB, 32KB, 64KB, 128KB) since arguments have to be fixed length: a deposit or registration sweep bundle fits the 2KB tier, the 4KB tier is headroom for a larger intent, and refund proofs take the larger ones. `broadcast_sipa` is the deposit variant: it inserts the recipient's `SIPANote` and enqueues the operation on the 2KB tier in one call. Every variant calls a public function with the tuple, who never declares the arguments or emits them. Instead, the public function just emits a public log as small as possible to notify that the broadcast happens.

This allows us to have very cheap temporary data availability, because in the meantime between a transaction being checkpointed and finalized, the TX object is made available by the node and its public logs are observable at the same time. So we can make a relayer listen to the small public logs, and when it finds the log, fetch the tx object from the node and get the public function calldata that contains `(target, payoutToken, l1Calldata, condition)`. After the tx is finalized the tx object is dropped from the node's mempool and the data is no longer available, so as long as the relayers poll these events fast enough, the availability should be enough. None of the calldata makes it to ethereum blobs.

This was driven by the need to cheaply publish refund proofs (honk).

## Condition

Condition informs relayers when an l1 operation is ready to be executed on l1:

| Kind | Fires when | Consumer |
| --- | --- | --- |
| `Immediate` | at discovery | refund proofs, ops scripts |
| `Balance` | a token balance reaches an account | SIPA sweeps |
| `BroadcastBlockProven` | the L2 block carrying the broadcast is proven | swap on withdraw |

## OperationExecutor

Relayers execute operations through the `OperationExecutor`, a small permissionless L1 contract: it calls `target` with the calldata, requires its resulting `payoutToken` balance to be at least the relayer-supplied `minPayout`, and transfers the full balance to `msg.sender`. Relayers pass their break even point as `minPayout`, so a lost race or a smaller than expected payout reverts. Transactions must go through a Flashbots Protect relay, so the operator does not pay for reverts. The break-even is priced in the payout token's own decimals; it assumes the payout token is USD-pegged, and valuing any other token is relayer-side policy.

## Rebroadcasts

An operation is keyed by the content hash of `(target, payoutToken, calldata)`, so a rebroadcast of the same operation is the same work item. A rebroadcast from a later L2 block reopens an operation the relayer had executed or given up on: it goes back to pending with a fresh retry budget. A rebroadcast means "please retry", which is how a deposit address that is paid twice gets its second sweep. A blocked operation stays blocked. Spam stays bounded by the retry budget per rebroadcast and by the broadcaster's fee juice.

## Trust model

A broadcast is unauthenticated data, so relayers need to make sure they'll break even by relaying the l1 operation.

## Sanctions screening

The relayer must not put a sanctioned flow on chain no matter who broadcast it, and it must do so without knowing what the operation is. The only source of truth it has is what the operation does when executed, so both screens run on the `eth_simulateV1` quote (with `traceTransfers`, so ETH moves show up too).

Parties: the relayer screens `target`, `payoutToken`, every log emitter, and both parties of an ERC-20 `Transfer` log against the OFAC SDN list, then Predicate when configured. The protocol's own contracts are exempt: the portal, the pool, the subsidy managers, the SIPA factory, the registries, the operation executor, and the FPC funder of every deployment the manifest publishes for the rollup version, plus the executor and the relayer itself. They sit on every deposit's path and are not something a broadcast can choose.

Source of funds: for every non-exempt address the execution debits in a token (a `Transfer(token, address, *)` log), the relayer reads every transfer of that token into the address over `--funder-lookback-blocks` below the operation's discovery block and up to the tip, keeps the funder set and a screened-through cursor per address and token, and screens every funder against the SDN list. This is what catches a deposit a sanctioned address made to a stealth deposit address: the address holds exactly what its senders put there, so the senders are who the sweep moves funds for. The scan skips an address that has code: a pool, a router, or a deployed escrow is a shared contract whose inbound transfers are the public's, not one depositor's, and its own address is still screened as a party. Funds the execution itself credits to the address count as funded by whoever sent them in the execution. An address that no funder reached inside the window, and that nothing credits in the execution, cannot be screened: the operation defers as `unscreenable` and waits for an operator, without burning a retry.

A match writes the terminal status `blocked`; a screening error defers with `screening_error`; every retry screens again, so an address listed after its transfer was read is still caught. The relayer downloads the list at startup and probes the read RPC for `eth_simulateV1`; if either fails, the process exits with an error instead of starting. The screen sees only what the simulation logs: a contract that emits nothing, a non-standard token, or a recipient that state changes before inclusion is not seen.

## Profit policy and `allowUnprofitable`

`--allow-unprofitable` exists so an operator can eat losses on purpose, which is what makes testing possible at all: tips are a few base units against a real settlement cost, so nothing would ever clear break-even in a test environment. For L1 operations it pins `minPayout` to `0`, and that is the flag working as intended, not a defect. This is stated explicitly here because a zero payout floor reads as a bug on first contact and has been filed as one ([OX-905](https://linear.app/aztec-labs/issue/OX-905/oxide-allow-unprofitable-l1-operation-relayers-submit-with-a-zero)) before. The flag is an explicit operator opt-in: mainnet runs without it, and the stage deploy sets it on purpose.
