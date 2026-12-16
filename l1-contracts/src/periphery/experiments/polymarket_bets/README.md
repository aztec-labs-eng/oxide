# Polymarket bets (experiment)

Do not deploy. This experiment is a prototype. Its purpose is to show that friends can bet privately on a Polymarket outcome through the Oxide portal, and that the bet can settle from Polygon data without a trusted oracle.

## Flow

1. Each friend withdraws a stake from Aztec to `PolymarketBetExecutor` with `OxidePortal.withdraw`. The user payload holds the bet terms, the outcome, a payout commitment, and a relayer tip.
2. The first stake opens the bet. The bet id is `keccak256(abi.encode(BetTerms))`. All friends must use the same terms.
3. The executor accepts stakes until the deadline. If the executor cannot accept a stake (late, settled bet, outcome out of range, unsupported outcome count), it sends the stake back into Aztec with `OxidePortal.deposit` to the payout commitment.
4. After Polymarket resolves the market on Polygon and a Polygon checkpoint includes the resolution block, anyone calls `settle` with a proof.
5. Anyone calls `claim` for the stakes. The executor deposits each payout into Aztec to the payout commitment of the stake.

## Payout rules

- The market has a sole winner if one outcome has the full payout (`payoutNumerators[i] == payoutDenominator`). Each stake on the winner gets `stake * totalStaked / winnerTotal`, rounded down. The rounding dust stays in the executor.
- The bet is void, and each stake gets its own amount back, if one of these is true:
  - The market resolves with a split payout, for example 50/50.
  - Nobody staked on the winning outcome.
  - The resolution block on Polygon has a timestamp at or before the bet deadline. A person who saw the result before the deadline cannot win from it.
- If nobody settles the bet before `deadline + SETTLEMENT_WINDOW`, the bet cannot settle and each stake gets its own amount back.

## What the proof verifies

Polygon PoS checkpoints do not commit to the Polygon state root. Each checkpoint on Ethereum (`RootChain.headerBlocks(headerNumber).root`) is the root of a binary Merkle tree. Each leaf of the tree is `keccak256(abi.encodePacked(uint256 number, uint256 timestamp, bytes32 transactionsRoot, bytes32 receiptsRoot))` for one Polygon block in the range `[start, end]`. The tree has a width that is the next power of two, and the empty leaves are zero. Thus a proof of a storage slot of `ConditionalTokens` has no root on Ethereum.

The settlement proves the `ConditionResolution` event instead. `ConditionalTokens.reportPayouts` emits this event in the same call that writes `payoutNumerators` and `payoutDenominator`, and it can emit it only one time for each condition. The event holds the condition id (topic 1) and the payout numerators (data). This is the same receipt-proof path that the Polygon PoS exit bridge uses.

`settle` checks this chain:

1. `RootChain.headerBlocks(headerNumber)` gives the checkpoint root and the block range.
2. A Merkle proof shows that the block leaf (number, timestamp, transactions root, receipts root) is in the checkpoint. The proof length must be the depth of the tree.
3. A Merkle-Patricia proof (`TrieProof` from OpenZeppelin 5.6) shows that the receipt at key `rlp(transactionIndex)` is in the receipts root.
4. The log at `logIndex` in the receipt must come from `CONDITIONAL_TOKENS`, have the `ConditionResolution` topic, and have the condition id of the bet.

## How to make the settle proof

`test/periphery/experiments/polymarket_bets/build_resolution_proof.mjs` makes the proof. Run it with the resolution transaction hash and the condition id. It uses these RPC calls:

1. Polygon `eth_getTransactionReceipt`: the block, the transaction index, and the log index in the receipt.
2. Polygon `eth_getBlockByNumber`: the block timestamp, the transactions root, and the receipts root.
3. Polygon `eth_getBlockReceipts`: all receipts of the block, to build the receipts trie and the proof.
4. Ethereum `eth_call` to `RootChain.currentHeaderBlock()` and `RootChain.headerBlocks(id)`: a binary search for the checkpoint that holds the block. Checkpoint ids are multiples of 10000.
5. Polygon `eth_getBlockByNumber` for each block in the checkpoint range: the leaves of the checkpoint tree. Polygon `bor_getRootHash(start, end)` gives the same root.
