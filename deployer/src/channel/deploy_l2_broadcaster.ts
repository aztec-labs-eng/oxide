import { type NoirCompiledContract, loadContractArtifact } from '@aztec-labs/aztec.js/abi';
import { Contract, getContractInstanceFromInstantiationParams } from '@aztec-labs/aztec.js/contracts';
import { SponsoredFeePaymentMethod } from '@aztec-labs/aztec.js/fee';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { TxStatus } from '@aztec-labs/aztec.js/tx';
import { SPONSORED_FPC_SALT } from '@aztec-labs/constants';
import { SponsoredFPCContract } from '@aztec-labs/noir-contracts.js/SponsoredFPC';
import { deriveMasterMessageSigningSecretKey } from '@aztec-labs/stdlib/keys';
import { EmbeddedWallet } from '@aztec-labs/wallets/embedded';

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { deploymentAztecNode } from '../lib/aztec_node.js';
import { bytes32, requireValue, root } from '../lib/commands.js';
import { deployEnvironment } from '../lib/environment.js';
import { parseUnitId } from '../lib/unit_id.js';
import { broadcasterSalt } from './derive_broadcaster_salt.js';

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

// deploy_l2_broadcaster CHANNEL_ID: publishL2Broadcaster for the channel. It prints the result.
export async function deployL2Broadcaster(args: string[]): Promise<void> {
  const [idArg, ...extra] = args;
  requireValue(idArg && extra.length === 0, 'usage: deploy_l2_broadcaster CHANNEL_ID');
  console.log(JSON.stringify(await publishL2Broadcaster(idArg)));
}

// Deploys the channel's Broadcaster at the address its ID derives in the target environment, or gives it as reused
// when it is already published there.
export async function publishL2Broadcaster(channelId: string): Promise<Record<string, unknown>> {
  const id = parseUnitId('channel', channelId);
  const salt = broadcasterSalt(deployEnvironment().name, id);
  const nodeUrl = requiredEnv('AZTEC_NODE_URL');
  const local = localNetwork();

  const artifactFile = path.resolve(
    process.env.L2_BROADCASTER_ARTIFACT ?? path.join(root, 'dist/l2_broadcaster/artifacts/Broadcaster.json'),
  );
  let compiled: NoirCompiledContract;
  try {
    compiled = JSON.parse(readFileSync(artifactFile, 'utf8')) as NoirCompiledContract;
  } catch (error) {
    throw new Error(`Cannot read ${artifactFile}; run build_l2_broadcaster first`, { cause: error });
  }
  const artifact = loadContractArtifact(compiled);
  requireValue(artifact.name === 'Broadcaster', `Expected Broadcaster artifact, found ${artifact.name}`);

  const wallet = await EmbeddedWallet.create(deploymentAztecNode(nodeUrl), {
    ephemeral: true,
    pxe: { proverEnabled: !local },
  });
  try {
    const deploy = Contract.deploy(wallet, artifact, [], undefined, {
      salt: Fr.fromString(salt),
      universalDeploy: true,
    });
    const instance = await deploy.getInstance();
    await deploy.register();
    const existing = await wallet.getContractMetadata(instance.address);
    requireValue(!existing.isContractUpdated, `Contract at ${instance.address} has been updated`);
    if (existing.isContractPublished) {
      return { action: 'reused', address: instance.address.toString(), salt };
    }

    console.error(`Broadcaster is absent at ${instance.address}; preparing deployment`);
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
      wait: { waitForStatus: TxStatus.CHECKPOINTED },
    });
    const published = await wallet.getContractMetadata(instance.address);
    requireValue(
      published.isContractPublished && !published.isContractUpdated,
      `Deployment ${receipt.txHash} has not confirmed the expected contract at ${instance.address}`,
    );
    return {
      action: 'deployed',
      address: instance.address.toString(),
      salt,
      txHash: receipt.txHash.toString(),
      txStatus: receipt.status,
    };
  } finally {
    await wallet.stop();
  }
}
