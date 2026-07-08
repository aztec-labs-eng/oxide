import { type NoirCompiledContract, loadContractArtifact } from '@aztec/aztec.js/abi';
import { NO_FROM } from '@aztec/aztec.js/account';
import { AztecAddress } from '@aztec/aztec.js/addresses';
import { SponsoredFeePaymentMethod } from '@aztec/aztec.js/fee/testing';
import { Fr, GrumpkinScalar } from '@aztec/aztec.js/fields';
import { createAztecNodeClient, waitForNode } from '@aztec/aztec.js/node';
import { getContractClassFromArtifact } from '@aztec/stdlib/contract';
import { EmbeddedWallet } from '@aztec/wallets/embedded';

import 'dotenv/config';

import sponsoredFpcArtifactJson from '../../artifacts/sponsored_fpc_5.0.0-nightly.20260528.json' with { type: 'json' };

const DEFAULT_TESTNET_NODE = 'https://rpc.testnet.aztec-labs.com';
const DEFAULT_TESTNET_SPONSORED_FPC = '0x1a983c88b348d2e4505e78d41c022cebb82f7bcf70d072f8ea497a16614ea280';

async function main() {
  const nodeUrl = process.env.AZTEC_NODE_URL ?? DEFAULT_TESTNET_NODE;
  const sponsoredFpcAddress = AztecAddress.fromStringUnsafe(
    process.env.SPONSORED_FPC_ADDRESS ?? DEFAULT_TESTNET_SPONSORED_FPC,
  );
  console.log(`Connecting to ${nodeUrl}`);
  console.log(`SponsoredFPC: ${sponsoredFpcAddress.toString()}`);

  const node = createAztecNodeClient(nodeUrl);
  await waitForNode(node);
  const info = await node.getNodeInfo();
  console.log(`Node version: ${info.nodeVersion}, l1ChainId: ${info.l1ChainId}`);

  const sponsoredFpcArtifact = loadContractArtifact(sponsoredFpcArtifactJson as NoirCompiledContract);
  const localClass = await getContractClassFromArtifact(sponsoredFpcArtifact);

  const onChainInstance = await node.getContract(sponsoredFpcAddress);
  if (!onChainInstance) {
    throw new Error(`No contract instance registered at ${sponsoredFpcAddress.toString()}`);
  }
  console.log(`On-chain currentContractClassId: ${onChainInstance.currentContractClassId.toString()}`);
  console.log(`Pinned artifact class id:        ${localClass.id.toString()}`);
  if (!onChainInstance.currentContractClassId.equals(localClass.id)) {
    throw new Error(`Pinned artifact class id does not match on-chain class id — wrong artifact pinned.`);
  }
  console.log('Class ids match — pinned artifact is correct.');

  const wallet = await EmbeddedWallet.create(node, {
    ephemeral: true,
    pxe: { proverEnabled: info.realProofs },
  });

  const account = await wallet.createSchnorrAccount(Fr.random(), Fr.random(), GrumpkinScalar.random());
  console.log(`Ephemeral account: ${account.address.toString()}`);

  await wallet.registerContract(onChainInstance, sponsoredFpcArtifact);
  const paymentMethod = new SponsoredFeePaymentMethod(sponsoredFpcAddress);

  const deployMethod = await account.getDeployMethod();
  console.log('Sending account deployment tx with sponsored fee payment...');
  const { receipt } = await deployMethod.send({ from: NO_FROM, fee: { paymentMethod } });
  console.log(
    `Tx ${receipt.txHash.toString()} mined in block ${receipt.blockNumber}, ` +
      `status ${receipt.status}, fee ${receipt.transactionFee}`,
  );
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
