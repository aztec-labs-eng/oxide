// Drive N filler L2 blocks against the local node by deploying throwaway sponsored Schnorr accounts.
//
// The local sequencer builds one L2 block per tx, and L1->L2 messages (fee-juice claim, TEE
// registration consume, deposit/withdraw bridging) only ripen after the subtree min-delay — a couple
// of blocks past ingestion. With no L2 txs flowing, those waits spin forever. Run this alongside a
// step that is blocked on `waitForL1ToL2MessageReady` to advance the chain.
//
// Run in place from helpers/ so the driver survives `yarn build` wiping dest/ under a concurrent
// filler; helpers/ resolves the `@aztec/*` package subpaths the same as dest/ would:
//   N=24 node helpers/_drive_l2.mjs   (pays each deploy via the genesis FPC at 0x08b8…765b)
import { NO_FROM } from '@aztec/aztec.js/account';
import { AztecAddress } from '@aztec/aztec.js/addresses';
import { getContractInstanceFromInstantiationParams } from '@aztec/aztec.js/contracts';
import { SponsoredFeePaymentMethod } from '@aztec/aztec.js/fee/testing';
import { Fr } from '@aztec/aztec.js/fields';
import { createAztecNodeClient, waitForNode } from '@aztec/aztec.js/node';
import { SponsoredFPCContract } from '@aztec/noir-contracts.js/SponsoredFPC';
import { EmbeddedWallet } from '@aztec/wallets/embedded';

const nodeUrl = process.env.AZTEC_NODE_URL ?? 'http://localhost:8080';
const payerAddress =
  process.env.PAYER_SPONSORED_FPC ?? '0x08b888c4be63ed67f61a622fdd013ea028326bac22a8982a3b5a7e9ec62f765b';

const node = createAztecNodeClient(nodeUrl);
await waitForNode(node);
const info = await node.getNodeInfo();
const wallet = await EmbeddedWallet.create(node, { ephemeral: true, pxe: { proverEnabled: info.realProofs } });

// The genesis FPC is injected into rollup genesis and is not surfaced by `node.getContract`, so derive
// its instance locally (salt 0, universal deploy) and register it as the sponsored payer.
const payer = AztecAddress.fromStringUnsafe(payerAddress);
const payerInstance = await getContractInstanceFromInstantiationParams(SponsoredFPCContract.artifact, {
  salt: Fr.ZERO,
});
await wallet.registerContract(payerInstance, SponsoredFPCContract.artifact);
const paymentMethod = new SponsoredFeePaymentMethod(payer);

const blocksToDrive = Number(process.env.N ?? 20);
for (let i = 0; i < blocksToDrive; i++) {
  const account = await wallet.createSchnorrAccount(Fr.random(), Fr.random());
  const deployMethod = await account.getDeployMethod();
  const { receipt } = await deployMethod.send({ from: NO_FROM, fee: { paymentMethod } });
  console.log(new Date().toISOString(), 'drove L2 block', receipt.blockNumber);
}
console.log('driver done');
