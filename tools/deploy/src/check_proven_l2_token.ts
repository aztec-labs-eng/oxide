import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { address, bytes32, requireValue } from './lib/commands.js';
import { deploymentAztecNode } from './lib/aztec_node.js';

type Node = ReturnType<typeof deploymentAztecNode>;

// OxideToken.portal_address is storage slot 1 in the released contract.
const portalSlot = new Fr(1);

export async function verifyProvenL2Token(
  node: Node, tokenText: string, portalText: string, chainIdText: string, rollupText: string,
) {
  requireValue(bytes32.test(tokenText), 'invalid L2 token address');
  requireValue(address.test(portalText), 'invalid Portal address');
  requireValue(/^[1-9][0-9]*$/.test(chainIdText), 'invalid L1 chain ID');
  requireValue(address.test(rollupText), 'invalid Rollup address');

  const info = await node.getNodeInfo();
  requireValue(info.realProofs, 'Aztec node is not configured for real proofs');
  requireValue(info.l1ChainId === Number(chainIdText), 'Aztec node L1 chain differs from manifest');
  requireValue(info.l1ContractAddresses.rollupAddress.toString().toLowerCase() === rollupText.toLowerCase(),
    'Aztec node Rollup differs from Portal Rollup');

  const token = AztecAddress.fromStringUnsafe(tokenText);
  const instance = await node.getContract(token, 'proven');
  requireValue(instance, 'L2 token is absent at the proven tip');
  requireValue(instance.address.equals(token), 'Aztec node returned a different token address');
  const storedPortal = await node.getPublicStorageAt('proven', token, portalSlot);
  requireValue(storedPortal.equals(EthAddress.fromString(portalText).toField()),
    'proven L2 token has a different Portal binding');

  const provenBlock = await node.getBlockNumber('proven');
  return { token: tokenText, portal: portalText, rollup: rollupText,
    provenBlock, classId: instance.currentContractClassId.toString() };
}

export async function checkProvenL2Token(args: string[]): Promise<void> {
  requireValue(args.length === 4, 'usage: check_proven_l2_token TOKEN PORTAL CHAIN_ID ROLLUP');
  const url = process.env.AZTEC_NODE_URL;
  requireValue(url, 'AZTEC_NODE_URL is required');
  console.log(JSON.stringify(await verifyProvenL2Token(deploymentAztecNode(url),
    args[0]!, args[1]!, args[2]!, args[3]!)));
}
