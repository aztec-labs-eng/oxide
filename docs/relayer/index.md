# How relayers work

A relayer sends the Ethereum transactions that users do not want to send themselves, so a user needs no ETH. It finishes deposits to stealth addresses, finalizes withdrawals and claims prover tips.

The relayer and stealth deposits are periphery. They are not part of the Oxide protocol, and zk.money runs them alongside its wallet. Their code is in the zk.money repository (`aztec-labs-eng/zkmoney`): the relayer in `packages/backend/oxide-relayer`, and the deposit addresses, resolver and executors with the zk.money contracts. Aztec Labs publishes the relayer image as [`azteclabs/oxide-relayer`](https://hub.docker.com/r/azteclabs/oxide-relayer). External operators run it on mainnet. Aztec Labs runs it on its dev and staging networks.

A relayer has no special role. It reads public L2 data and public contracts, and calls an enclave as any user can. Each transaction that it sends would also succeed from a user. It cannot change a recipient, an amount or a committed tip: the portal checks the message, and the executor reads the user payload that the message commits to. If no relayer acts, the user can finish the operation.

## L1 operations

Users publish work for relayers as **L1 operations** on the `Broadcaster` contract on Aztec. An operation is a `target` contract, its `calldata`, a `payoutToken` and a condition:

| Condition | The operation is ready when |
| --- | --- |
| `Immediate` | The relayer finds it |
| `Balance` | An address holds a token, for example a funded deposit address |
| `MessageInOutbox` | The L2 to L1 message of the broadcasting transaction is in the outbox |

The `Broadcaster` emits only a small public log. The relayer then reads the operation from the broadcasting transaction, which the node keeps only until the transaction is finalized. A relayer must therefore watch the pending L2 chain. No relayer can read an operation after that window. The user can still finish the operation without a relayer.

For each ready operation the relayer:

1. Simulates the call with `eth_simulateV1` to find the payout and the gas.
2. Screens the addresses that the operation and its token transfers touch against the OFAC SDN list, and optionally against Predicate. It drops an operation that matches.
3. Sends the call through the `OperationExecutor`, which sends the whole payout to the relayer and reverts if the payout does not cover the gas.

On mainnet the relayer sends through Flashbots Protect, so a transaction that would revert is not included and costs nothing.

<OxFlow
  :lanes="[
    { title: 'Deposits', items: [
      { label: 'Resolver', detail: 'Publishes the deposit address and its sweep', tag: 'Aztec', tone: 'aztec' },
      { via: 'Balance condition met', label: 'Relayer', detail: 'Simulates, screens, sends', tone: 'actor' },
      { via: 'deploy + sweep', label: 'Deposit address', tag: 'Ethereum', tone: 'contract' },
      { via: 'deposit()', label: 'OxidePortal', tag: 'Escrow', tone: 'escrow' },
    ] },
    { title: 'Withdrawals', items: [
      { label: 'Wallet', detail: 'Broadcasts the finalization request', tag: 'Aztec', tone: 'aztec' },
      { via: 'MessageInOutbox condition met', label: 'Relayer', detail: 'Gets the outbox witness', tone: 'actor' },
      { via: 'finalization request', label: 'Enclave', detail: 'Returns the L1 co-signature', tag: 'AWS Nitro', tone: 'enclave' },
      { via: 'withdraw()', label: 'OxidePortal', detail: 'Pays the executor', tag: 'Escrow', tone: 'escrow' },
    ] },
  ]"
/>

## Deposits

A zk.money name such as `alice.zk.money` resolves through ENS and CCIP-Read to a fresh, counterfactual L1 address: a SIPA (segregated incoming payment address). The resolver's gateway returns the address with a proof, and the L1 resolver contract checks the proof before it returns the address. Nothing on L1 links the address to the Aztec recipient. The sender makes a normal ERC-20 transfer to it.

1. When the address is resolved, one L2 transaction sends the recipient a private `SIPA` event with the `shared_secret_salt`, and broadcasts a sweep operation with a `Balance` condition for each token that the address accepts.
2. When the address holds a token, a relayer runs the sweep. One call deploys the SIPA contract if needed and sweeps its balance into `OxidePortal.deposit`.
3. The recipient's wallet finds the sweep, waits for the L1 to L2 message, and runs `store_deposit`.

A deposit subsidy contract adds to the relayer's payout so that small sweeps still clear when gas is expensive. If no relayer sweeps the address, the recipient can sweep it or recover the tokens to an L1 address.

## Withdrawals

A wallet that wants a relayer to finalize a withdrawal broadcasts a finalization request in the initiation transaction, with the `MessageInOutbox` condition. The request holds the withdrawal fields, the enclave's initiation signature and the user payload. The relayer:

1. Rebuilds the withdrawal message hash from the request and drops the request if the initiation transaction did not sign and send that message.
2. Waits until the message is in the outbox of a proven checkpoint.
3. Gets the outbox witness and the enclave's finalization signature over that checkpoint's archive.
4. Calls `withdraw` on the portal, or on a withdrawal subsidy that forwards the call to the portal.

The relayer's tip is in the user payload. The executor pays it to the address that the relayer names in the relayer payload. A withdrawal subsidy can add to it.

## Prover tips and early proofs

A withdrawal can finalize only when a proof covers its checkpoint. A relayer that runs next to an Aztec prover node can ask the node for a partial epoch proof when the waiting prover tips, plus any `ProverSubsidy`, pay for it. The node submits the proof through the bridge's `FirstProverProofSubmitter`, which rejects a partial proof whose checkpoints are already proven. The rollup records the first prover of each checkpoint, and `claimProverTips` on each portal pays the tips to that address.

## After a freeze

The user builds each refund proof on their own device, from their own keys. A relayer can submit the finished refund request. It never gets the raw witnesses.

## Races

All relayer work is permissionless, so relayers race. The protocol makes this safe:

- A withdrawal finalizes once (`withdrawalId` replay protection), and a deposit address sweeps only what it holds.
- The `OperationExecutor` reverts when the payout does not cover the gas, and Flashbots Protect does not include a reverting transaction.

A relayer that loses a race on mainnet loses nothing. On Sepolia, relayers use the public mempool, where an included revert costs gas.

Ready to run one? See [Run a relayer](./run).
