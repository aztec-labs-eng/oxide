// Aztec's `L1TxUtils` sets the tip of each L1 tx to the recent tip (anvil's suggestion, pending txs, the last blocks)
// plus `L1_PRIORITY_FEE_BUMP_PERCENTAGE`, 20% by default, to outbid other senders. The sequencer, the prover and
// `deployL1Contract` read the margin from this variable. On mainnet, other senders set the recent tip, so the margin is
// a fixed premium. The anvil of a suite has no other senders, so each tx outbids the tx before it and the tip grows 20%
// per tx (measured: 46 gwei after the 21 contract deploys of e2e_swap_on_withdraw, 240 gwei after 30 sequencer
// publishes). With no margin, the tip stays at the 1 gwei floor that anvil suggests, as on a quiet mainnet. The suites
// that check relayer and subsidy economics need this.
process.env.L1_PRIORITY_FEE_BUMP_PERCENTAGE = '0';
