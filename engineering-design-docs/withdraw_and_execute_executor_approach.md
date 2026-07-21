# Withdraw-and-Execute: Executor Approach

An alternative shape for [withdraw-and-execute](./withdraw_and_execute.md) in which the L2→L1 message commits to an arbitrary L1 call instead of a CREATE2 deployment. The committed call runs through a shared, stateless **executor** contract; anything the CREATE2 model expresses — including deploying a contract, via any factory — is expressible as calldata, so deployment stops being protocol surface.

The commitment carries explicit gas budgets for the action. A processor's worst-case cost is therefore fixed by the message itself, and the tip is earned unconditionally: finalisation never reverts because the user's action failed.

# Design philosophy and requirements

The purpose of this system is to make it possible for Aztec to be the privacy layer of Ethereum.
This means that we need to achieve:
- arbitrary intent can be executed using this system,
- just like on Ethereum there are no whitelists and other related operational hassle, any ERC20 can work with the system out of the box,
- the portal is the contract that holds all the funds and since danger always lies in complexity whatever can be pushed out of it will be pushed out of it (if pracitcal, e.g. portal will not be subsidy aware),
- anyone can be a relayer,
- this is an MVP we are not optimizing yet.

### Note on the current Pool-Portal separation

We want to support multiple assets in one portal as otherwise the system could not be fully generalized (who will go through the hassle of deploying new portal for some random ERC20?).

As far as I am aware the motivation for the Pool-Portal separation was that we planned on keeping one portal per asset and having these separted then made it easier operation-wise for processors, provers etc.
Given that this is no longer the case I would merge these 2.
The separation was even originally not that great as the Pool had a total control over Portal assets via the release function which made the separation a bit fake.

---

## New executor contract

The Portal must never be the `msg.sender` from which committed code runs, as that would endanger the funds the Portal holds. The withdrawn funds are handed to the executor and the execution happens from there.

The executor is a neutral contract with no privileged relationship with the Portal.

Related notes
1. The portal is not processor subsidy aware as processor subsidy can be handled by the executor,
2. the executor should also handle recovery in case the relevant operation reverts. (Full executor design is not a concern of this spec),
3. we don't want the processor to need to understand the executor so we distribute the processor tip from within the portal.

## Message

The L2→L1 message hash folds in the standard withdrawal fields — `amount`, `processorTip`, `proverTip`, `randomness` — alongside:

- `asset` - the asset we are withdrawing,
- `target` — the address the executor calls.
- `calldataHash` — `keccak256` of the call payload.
- `gasLimit` — gas budget for the action attempt.
- `transferGasLimit` — gas budget for the asset transfer (various implementations of ERC20 can have different transfer cost)

The payload itself is broadcasted on L2 to the relayer network; the Portal recomputes `calldataHash` against the supplied bytes and rejects any mismatch.

> Note that unlike in the previous spec there is no fallbackRecipient or deadline here as both can be implemented in the executor.

---

## Portal processing

At finalisation the Portal runs the usual checks then:
1. checks there is enoug remaining gas to cover `gasLimit`,
2. transfers `processorTip` to the processor,
3. transfers `amount − processorTip − proverTip` to the executor,
4. calls the executor with the gasLimit:

```solidity
interface IExecutor {
  function execute(IERC20 _asset, address _target, bytes calldata _payload) external;
}

// in the Portal:
EXECUTOR.execute{ gas: gasLimit - transferGasLimit * 2 }(asset, target, payload);
```

`_token` tells the executor what it received and must sweep; `_target` and `_payload` come straight from the message (the Portal checks `keccak256(_payload) == calldataHash`). Fallback recipient and deadline, when the user wants them, are encoded inside `_payload` and interpreted by the executor.

The maximum gas the execution can consume is `gasLimit - transferGasLimit * 2` such that the processor can care only about gas limit when evaluating whether to execute a withdrawal.
We subtract the `transferGasLimit * 2` because of the 2 transfers above.

> Note on batching: I would worry about processor batching in a future version as it's a good engineering principle to come up with an MVP first and here it got complicated with variable gas limits. Prover batching is not affected by this redesing.

TODO: Consider not caring about processor tip here at all as the executor could handle it as well and flashbots protect could give relayers guarantees.

---

