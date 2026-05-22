import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import type { RootArgs } from '@oxide/tee-attestation/fixtures/gen_test_attestation.js';

import type { Hex } from 'viem';

import { TestCertManagerAbi, TestCertManagerBytecode } from '../abis/TestCertManager.js';
import { recordContract } from '../verify/recorder.js';
import type { DeploymentRecorder } from '../verify/types.js';

export type TestCertManagerRootArgs = RootArgs;

/**
 * Deploys `TestCertManager(rootArgs)`. Pair with a real `NitroValidator` (also from this
 * package's deploy helpers) to validate self-issued test attestation chains end-to-end —
 * `TestCertManager` knows the test root, so it accepts cabundle entries signed by it.
 */
export async function deployTestCertManager(
  client: ExtendedViemWalletClient,
  rootArgs: TestCertManagerRootArgs,
  record?: DeploymentRecorder,
): Promise<EthAddress> {
  const constructorArgs = [
    {
      certHash: rootArgs.certHash.toString() as Hex,
      notAfter: BigInt(rootArgs.notAfter),
      maxPathLen: BigInt(rootArgs.maxPathLen),
      subjectHash: rootArgs.subjectHash.toString() as Hex,
      pubKey: ('0x' + rootArgs.pubKey.toString('hex')) as Hex,
    },
  ];
  const { address } = await deployL1Contract(client, TestCertManagerAbi, TestCertManagerBytecode, constructorArgs);
  recordContract(record, {
    name: 'TestCertManager',
    fqn: 'test/oxide/fixtures/TestCertManager.sol:TestCertManager',
    address,
    abi: TestCertManagerAbi,
    args: constructorArgs,
  });
  return address;
}
