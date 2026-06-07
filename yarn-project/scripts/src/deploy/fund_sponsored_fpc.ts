import { NO_FROM } from '@aztec/aztec.js/account';
import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { getContractInstanceFromInstantiationParams } from '@aztec/aztec.js/contracts';
import { L1FeeJuicePortalManager } from '@aztec/aztec.js/ethereum';
import { SponsoredFeePaymentMethod } from '@aztec/aztec.js/fee/testing';
import { Fr } from '@aztec/aztec.js/fields';
import { isL1ToL2MessageReady, waitForL1ToL2MessageReady } from '@aztec/aztec.js/messaging';
import { createAztecNodeClient, waitForNode } from '@aztec/aztec.js/node';
import { getFeeJuiceBalance } from '@aztec/aztec.js/utils';
import { createEthereumChain } from '@aztec/ethereum/chain';
import { createExtendedL1Client } from '@aztec/ethereum/client';
import { createLogger } from '@aztec/foundation/log';
import { FeeJuiceContract } from '@aztec/noir-contracts.js/FeeJuice';
import { SponsoredFPCContract } from '@aztec/noir-contracts.js/SponsoredFPC';
import { ProtocolContractAddress } from '@aztec/protocol-contracts';
import { GasFees } from '@aztec/stdlib/gas';
import { EmbeddedWallet } from '@aztec/wallets/embedded';

import 'dotenv/config';

const DEFAULT_TESTNET_NODE = 'https://rpc.testnet.aztec-labs.com';

// A freshly-started local rollup carries an elevated L2 base fee that decays over its first minutes.
// The wallet's own fee prediction can land below that early-life base fee, so the node rejects the tx
// (maxFeesPerGas.feePerL2Gas < gasFees.feePerL2Gas). Cap maxFeesPerGas at the node's current min fees
// scaled by this factor so a sponsored tx clears whether it runs early or late in the rollup's life.
const FEE_HEADROOM_MULTIPLIER = 3n;

/**
 * Credit a public fee-juice balance to the pinned SponsoredFPC so it can sponsor oxide's deploy txs.
 *
 * On a local rollup only the genesis-injected FPC is prefunded with fee juice; a separately-published
 * pinned FPC starts at zero. This bridges fee juice from L1 to the pinned FPC's address and claims it
 * into the FPC's public balance, paying the L2 claim tx via the genesis FPC as sponsored payer.
 *
 * Env:
 *   AZTEC_NODE_URL         node to fund against
 *   ETHEREUM_HOST          L1 RPC
 *   L1_PRIVATE_KEY         L1 funder key (bridges + mints fee juice)
 *   PINNED_SPONSORED_FPC   the FPC to fund (oxide's pinned address)
 *   PAYER_SPONSORED_FPC    genesis FPC address that sponsors the L2 claim tx
 *   MIN_FEE_JUICE          optional floor; skip bridging if balance already >= this
 */
async function main() {
  const nodeUrl = process.env.AZTEC_NODE_URL ?? DEFAULT_TESTNET_NODE;
  const ethHost = requireEnv('ETHEREUM_HOST');
  const l1PrivateKey = requireEnv('L1_PRIVATE_KEY');
  const pinnedFpcAddress = AztecAddress.fromString(requireEnv('PINNED_SPONSORED_FPC'));
  const payerFpcAddress = AztecAddress.fromString(requireEnv('PAYER_SPONSORED_FPC'));
  const minFeeJuice = process.env.MIN_FEE_JUICE ? BigInt(process.env.MIN_FEE_JUICE) : 0n;

  const logger = createLogger('fund-sponsored-fpc');
  console.log(`Connecting to ${nodeUrl}`);
  console.log(`Funding pinned SponsoredFPC: ${pinnedFpcAddress.toString()}`);

  const node = createAztecNodeClient(nodeUrl);
  await waitForNode(node);
  const info = await node.getNodeInfo();

  // Bound maxFeesPerGas above the rollup's current base fee so the sponsored claim/deploy txs clear
  // even against an elevated early-life base fee. Re-read per tx would be tighter, but the rollup only
  // decays, so a single up-front headroom snapshot stays valid for the whole flow.
  const minFees = await node.getCurrentMinFees();
  const maxFeesPerGas = new GasFees(
    minFees.feePerDaGas * FEE_HEADROOM_MULTIPLIER,
    minFees.feePerL2Gas * FEE_HEADROOM_MULTIPLIER,
  );
  console.log(
    `Current min fees feePerL2Gas=${minFees.feePerL2Gas}; capping maxFeesPerGas.feePerL2Gas=${maxFeesPerGas.feePerL2Gas}`,
  );

  const before = await getFeeJuiceBalance(pinnedFpcAddress, node);
  console.log(`Current fee-juice balance: ${before}`);
  if (before > 0n && before >= minFeeJuice) {
    console.log('Pinned SponsoredFPC already funded — nothing to do.');
    return;
  }

  const wallet = await EmbeddedWallet.create(node, {
    ephemeral: true,
    pxe: { proverEnabled: info.realProofs },
  });

  // Register the genesis FPC (derived locally; it is genesis-injected, not surfaced by getContract)
  // so the wallet can sponsor the L2 claim tx through it.
  const payerArtifact = SponsoredFPCContract.artifact;
  const payerInstance = await getContractInstanceFromInstantiationParams(payerArtifact, { salt: Fr.ZERO });
  if (!payerInstance.address.equals(payerFpcAddress)) {
    throw new Error(`Derived genesis FPC ${payerInstance.address.toString()} != ${payerFpcAddress.toString()}.`);
  }
  await wallet.registerContract(payerInstance, payerArtifact);
  const paymentMethod = new SponsoredFeePaymentMethod(payerFpcAddress);

  // A deployed account is needed as the entrypoint for the (multi-call) claim tx.
  const account = await wallet.createSchnorrAccount(Fr.random(), Fr.random());
  const accountDeploy = await account.getDeployMethod();
  const { receipt: ar } = await accountDeploy.send({
    from: NO_FROM,
    fee: { paymentMethod, gasSettings: { maxFeesPerGas } },
  });
  console.log(`Funder account ${account.address.toString()} deployed (block ${ar.blockNumber}).`);

  // Bridge fee juice from L1 to the pinned FPC's address (public), minting the L1 token first.
  // The node does not surface the fee-asset handler address, so construct the portal manager with the
  // handler supplied explicitly (the local rollup's FeeAssetHandler) plus the node's fee-juice + portal.
  const chain = createEthereumChain([ethHost], info.l1ChainId);
  const l1Client = createExtendedL1Client([ethHost], l1PrivateKey, chain.chainInfo);
  const { feeJuiceAddress, feeJuicePortalAddress } = info.l1ContractAddresses;
  const handlerAddress = EthAddress.fromString(requireEnv('FEE_ASSET_HANDLER'));
  const portal = new L1FeeJuicePortalManager(feeJuicePortalAddress, feeJuiceAddress, handlerAddress, l1Client, logger);
  const mintAmount = await portal.getTokenManager().getMintAmount();
  console.log(`Bridging ${mintAmount} fee juice from L1 to ${pinnedFpcAddress.toString()}...`);
  const claim = await portal.bridgeTokensPublic(pinnedFpcAddress, mintAmount, true /* mint */);

  // The L2 sequencer only ingests pending L1->L2 messages when it builds a new block, and a bridged
  // message needs the subtree min-delay (a couple of blocks) before it is claimable. On this local
  // rollup the sequencer builds a block per L2 tx, so drive blocks by deploying throwaway accounts
  // (sponsored by the genesis FPC) until the message is ready.
  const msgHash = Fr.fromHexString(claim.messageHash);
  console.log('Driving L2 blocks until the L1->L2 message is ready...');
  for (let i = 0; i < 12; i++) {
    if (await isL1ToL2MessageReady(node, msgHash)) {
      break;
    }
    const filler = await wallet.createSchnorrAccount(Fr.random(), Fr.random());
    const fillerDeploy = await filler.getDeployMethod();
    const { receipt: fr } = await fillerDeploy.send({
      from: NO_FROM,
      fee: { paymentMethod, gasSettings: { maxFeesPerGas } },
    });
    console.log(`  drove L2 block ${fr.blockNumber} (ready=${await isL1ToL2MessageReady(node, msgHash)})`);
  }
  await waitForL1ToL2MessageReady(node, msgHash, { timeoutSeconds: 120 });

  // Claim the bridged amount into the FPC's public balance. The claim is permissionless (public secret);
  // pay the tx via the genesis FPC.
  const feeJuice = FeeJuiceContract.at(ProtocolContractAddress.FeeJuice, wallet);
  console.log('Claiming bridged fee juice into the pinned FPC public balance...');
  const { receipt: claimReceipt } = await feeJuice.methods
    .claim(pinnedFpcAddress, claim.claimAmount, claim.claimSecret, new Fr(claim.messageLeafIndex))
    .send({ from: account.address, fee: { paymentMethod, gasSettings: { maxFeesPerGas } } });
  console.log(`Claim tx ${claimReceipt.txHash.toString()} mined (block ${claimReceipt.blockNumber}).`);

  const after = await getFeeJuiceBalance(pinnedFpcAddress, node);
  console.log(`New fee-juice balance: ${after}`);
  if (after <= before) {
    throw new Error(`Fee-juice balance did not increase (before=${before}, after=${after}).`);
  }
  console.log('Pinned SponsoredFPC funded.');
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required env var ${name}.`);
  }
  return value;
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
