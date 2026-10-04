import { type NoirCompiledContract, loadContractArtifact } from '@aztec/aztec.js/abi';
import { EthAddress } from '@aztec/aztec.js/addresses';
import { Contract, getContractInstanceFromInstantiationParams } from '@aztec/aztec.js/contracts';
import { SponsoredFeePaymentMethod } from '@aztec/aztec.js/fee';
import { Fr } from '@aztec/aztec.js/fields';
import { TxStatus } from '@aztec/aztec.js/tx';
import { ContractInitializationStatus } from '@aztec/aztec.js/wallet';
import { SPONSORED_FPC_SALT } from '@aztec/constants';
import { SponsoredFPCContract } from '@aztec/noir-contracts.js/SponsoredFPC';
import { type ContractInstanceWithAddress, getContractClassFromArtifact } from '@aztec/stdlib/contract';
import { deriveMasterMessageSigningSecretKey } from '@aztec/stdlib/keys';
import { EmbeddedWallet } from '@aztec/wallets/embedded';

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { deploymentAztecNode } from '../lib/aztec_node.js';
import { address, bytes32, noArgs, requireValue, root } from '../lib/commands.js';

function requiredEnv(name: string): string {
  const value = process.env[name];
  requireValue(value, `${name} is required`);
  return value;
}

function localNetwork(): boolean {
  const value = process.env.AZTEC_LOCAL ?? 'false';
  requireValue(['true', 'false', '1', '0'].includes(value), 'AZTEC_LOCAL must be true or false');
  return value === 'true' || value === '1';
}

function instanceRecord(instance: ContractInstanceWithAddress) {
  return {
    address: instance.address.toString(),
    version: instance.version,
    salt: instance.salt.toString(),
    deployer: instance.deployer.toString(),
    originalContractClassId: instance.originalContractClassId.toString(),
    currentContractClassId: instance.currentContractClassId.toString(),
    initializationHash: instance.initializationHash.toString(),
    immutablesHash: instance.immutablesHash.toString(),
    publicKeys: instance.publicKeys.toString(),
  };
}

export async function deployL2Token(args: string[]): Promise<void> {
  noArgs(args, 'deploy_l2_token');
  const nodeUrl = requiredEnv('AZTEC_NODE_URL');
  const portal = requiredEnv('L1_PORTAL_ADDRESS');
  const name = requiredEnv('L2_TOKEN_NAME');
  const symbol = requiredEnv('L2_TOKEN_SYMBOL');
  const decimalText = requiredEnv('L2_TOKEN_DECIMALS');
  const saltText = requiredEnv('L2_DEPLOYMENT_SALT');
  const local = localNetwork();

  requireValue(address.test(portal), 'L1_PORTAL_ADDRESS must be a 20-byte hex address');
  requireValue(bytes32.test(saltText), 'L2_DEPLOYMENT_SALT must be a 32-byte hex value');
  requireValue(Buffer.byteLength(name, 'utf8') <= 31, 'L2_TOKEN_NAME must fit in 31 bytes');
  requireValue(Buffer.byteLength(symbol, 'utf8') <= 31, 'L2_TOKEN_SYMBOL must fit in 31 bytes');
  requireValue(
    /^\d+$/.test(decimalText) && Number(decimalText) <= 255,
    'L2_TOKEN_DECIMALS must be an integer from 0 to 255',
  );

  const artifactFile = path.resolve(
    process.env.L2_TOKEN_ARTIFACT ?? path.join(root, 'dist/l2_token/artifacts/OxideToken.json'),
  );
  let compiled: NoirCompiledContract;
  try {
    compiled = JSON.parse(readFileSync(artifactFile, 'utf8')) as NoirCompiledContract;
  } catch (error) {
    throw new Error(`Cannot read ${artifactFile}; run build_l2_token first`, { cause: error });
  }
  const artifact = loadContractArtifact(compiled);
  requireValue(artifact.name === 'OxideToken', `Expected OxideToken artifact, found ${artifact.name}`);
  const classId = (await getContractClassFromArtifact(artifact)).id.toString();
  const portalSlot = artifact.storageLayout.portal_address?.slot;
  if (!portalSlot) throw new Error('OxideToken artifact has no portal_address storage slot');
  const node = deploymentAztecNode(nodeUrl);
  const nodeInfo = await node.getNodeInfo();
  requireValue(
    !local || !nodeInfo.realProofs,
    'AZTEC_LOCAL cannot be used with an Aztec node that requires real proofs',
  );
  const expectedChainId = process.env.AZTEC_EXPECTED_L1_CHAIN_ID;
  if (expectedChainId !== undefined) {
    requireValue(
      /^\d+$/.test(expectedChainId) && Number(expectedChainId) === nodeInfo.l1ChainId,
      `Aztec node L1 chain ID ${nodeInfo.l1ChainId} differs from ${expectedChainId}`,
    );
  }
  const expectedRollup = process.env.AZTEC_EXPECTED_ROLLUP_ADDRESS;
  if (expectedRollup !== undefined) {
    requireValue(address.test(expectedRollup), 'AZTEC_EXPECTED_ROLLUP_ADDRESS must be a 20-byte hex address');
    requireValue(
      nodeInfo.l1ContractAddresses.rollupAddress.toString().toLowerCase() === expectedRollup.toLowerCase(),
      `Aztec node Rollup ${nodeInfo.l1ContractAddresses.rollupAddress} differs from ${expectedRollup}`,
    );
  }
  // A checkpoint confirms the deployment on L1. Proving is a separate gate before
  // irreversible bridge handoff, not a prerequisite for binding the Portal address.
  const requiredStatus = TxStatus.CHECKPOINTED;
  const blockTag = 'checkpointed';
  const requireExisting = process.env.AZTEC_REQUIRE_EXISTING_TOKEN ?? 'false';
  requireValue(['true', 'false'].includes(requireExisting), 'AZTEC_REQUIRE_EXISTING_TOKEN must be true or false');

  async function verifyLiveToken(instance: ContractInstanceWithAddress, slot: Fr): Promise<void> {
    const live = await node.getContract(instance.address, blockTag);
    requireValue(
      live && isDeepStrictEqual(instanceRecord(live), instanceRecord(instance)),
      `Expected OxideToken instance is not published at ${requiredStatus} on this Aztec node`,
    );
    const storedPortal = await node.getPublicStorageAt(blockTag, instance.address, slot);
    requireValue(
      storedPortal.equals(EthAddress.fromString(portal).toField()),
      `OxideToken at ${instance.address} has a different Portal address at ${requiredStatus}`,
    );
  }

  const wallet = await EmbeddedWallet.create(node, { ephemeral: true, pxe: { proverEnabled: !local } });
  try {
    const deploy = Contract.deploy(
      wallet,
      artifact,
      [EthAddress.fromString(portal), name, symbol, Number(decimalText)],
      'constructor',
      { salt: Fr.fromString(saltText), universalDeploy: true },
    );
    const instance = await deploy.getInstance();
    const expectedToken = process.env.AZTEC_EXPECTED_TOKEN_ADDRESS;
    if (expectedToken) {
      requireValue(bytes32.test(expectedToken), 'AZTEC_EXPECTED_TOKEN_ADDRESS must be a 32-byte hex address');
      requireValue(
        instance.address.toString().toLowerCase() === expectedToken.toLowerCase(),
        `Derived token ${instance.address} differs from the Portal binding ${expectedToken}`,
      );
    }
    await deploy.register();
    const existing = await wallet.getContractMetadata(instance.address);
    requireValue(!existing.isContractUpdated, `Contract at ${instance.address} has been updated`);
    if (existing.isContractPublished) {
      requireValue(
        existing.initializationStatus === ContractInitializationStatus.INITIALIZED,
        `Contract at ${instance.address} is published but its initializer is not confirmed`,
      );
      await verifyLiveToken(instance, portalSlot);
      console.log(
        JSON.stringify({
          action: 'reused',
          address: instance.address.toString(),
          portal,
          salt: instance.salt.toString(),
          classId,
          verifiedAt: requiredStatus,
        }),
      );
      return;
    }

    console.error(`OxideToken is absent at ${instance.address}; preparing deployment`);
    requireValue(
      requireExisting !== 'true',
      `Portal is already initialized, but token ${instance.address} is not published on this Aztec node`,
    );
    const secretText = requiredEnv('AZTEC_DEPLOYER_SECRET');
    requireValue(bytes32.test(secretText), 'AZTEC_DEPLOYER_SECRET must be a 32-byte hex value');
    const secret = Fr.fromString(secretText);
    const account = await wallet.createSchnorrInitializerlessAccount(
      secret,
      Fr.ZERO,
      deriveMasterMessageSigningSecretKey(secret),
    );

    let fee;
    if (local) {
      const fpc = await getContractInstanceFromInstantiationParams(SponsoredFPCContract.artifact, {
        salt: new Fr(SPONSORED_FPC_SALT),
      });
      await wallet.registerContract(fpc, SponsoredFPCContract.artifact);
      fee = { paymentMethod: new SponsoredFeePaymentMethod(fpc.address) };
    }

    const { receipt } = await deploy.send({
      from: account.address,
      fee,
      wait: { waitForStatus: requiredStatus, timeout: 1800 },
    });
    const published = await wallet.getContractMetadata(instance.address);
    requireValue(
      published.isContractPublished && published.initializationStatus === ContractInitializationStatus.INITIALIZED,
      `Deployment ${receipt.txHash} has not confirmed an initialized contract at ${instance.address}`,
    );
    await verifyLiveToken(instance, portalSlot);
    console.log(
      JSON.stringify({
        action: 'deployed',
        address: instance.address.toString(),
        portal,
        salt: instance.salt.toString(),
        classId,
        txHash: receipt.txHash.toString(),
        txStatus: receipt.status,
        verifiedAt: requiredStatus,
      }),
    );
  } finally {
    await wallet.stop();
  }
}
