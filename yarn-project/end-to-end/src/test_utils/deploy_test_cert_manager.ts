import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { TestCertManagerAbi, TestCertManagerBytecode } from '@oxide/l1-contracts';

import type { Hex } from 'viem';

import type { RootArgs } from './gen_test_attestation.js';

/**
 * Deploys a `TestCertManager` that trusts `rootArgs` as its root. Pair with a real `NitroValidator` to
 * validate self-issued test attestation chains end-to-end.
 */
export async function deployTestCertManager(client: ExtendedViemWalletClient, rootArgs: RootArgs): Promise<EthAddress> {
  const { address } = await deployL1Contract(client, TestCertManagerAbi, TestCertManagerBytecode, [
    {
      certHash: rootArgs.certHash.toString() as Hex,
      notAfter: BigInt(rootArgs.notAfter),
      maxPathLen: BigInt(rootArgs.maxPathLen),
      subjectHash: rootArgs.subjectHash.toString() as Hex,
      pubKey: ('0x' + rootArgs.pubKey.toString('hex')) as Hex,
    },
  ]);
  return address;
}
