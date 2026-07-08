import { type NoirCompiledContract, loadContractArtifact } from '@aztec/aztec.js/abi';
import { NO_FROM } from '@aztec/aztec.js/account';
import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Contract, getContractInstanceFromInstantiationParams } from '@aztec/aztec.js/contracts';
import { ContractDeployer } from '@aztec/aztec.js/deployment';
import { SponsoredFeePaymentMethod } from '@aztec/aztec.js/fee/testing';
import { Fr, GrumpkinScalar } from '@aztec/aztec.js/fields';
import { createAztecNodeClient, waitForNode } from '@aztec/aztec.js/node';
import { SponsoredFPCContract } from '@aztec/noir-contracts.js/SponsoredFPC';
import { getContractClassFromArtifact } from '@aztec/stdlib/contract';
import { EmbeddedWallet } from '@aztec/wallets/embedded';

import 'dotenv/config';

import sponsoredFpcArtifactJson from '../../artifacts/sponsored_fpc_5.0.0-nightly.20260528.json' with { type: 'json' };
import { PINNED_SPONSORED_FPC_SALT } from '../lib/env.js';

const DEFAULT_TESTNET_NODE = 'https://rpc.testnet.aztec-labs.com';

/**
 * Oxide pins its own SponsoredFPC: the canonical SponsoredFPC artifact universally deployed at a fixed
 * non-zero salt, giving a fixed address and class id. `setup.ts` requires `node.getContract(<pinned addr>)`
 * to resolve with that class id.
 *
 * The node's genesis-injected FPC (salt 0) is not surfaced by `getContract`, so the pinned FPC uses a
 * distinct salt and is publicly deployed here: the node then indexes its class-registration and
 * public-deployment events. The publish tx is paid via the already-funded genesis FPC as sponsored payer.
 *
 * Env:
 *   AZTEC_NODE_URL             node to publish against
 *   PINNED_SPONSORED_FPC       target (canonical) address of the pinned artifact
 *   PAYER_SPONSORED_FPC        genesis FPC address that sponsors the publish tx
 */
async function main() {
  const nodeUrl = process.env.AZTEC_NODE_URL ?? DEFAULT_TESTNET_NODE;
  const pinnedFpcAddress = AztecAddress.fromStringUnsafe(requireEnv('PINNED_SPONSORED_FPC'));
  const payerFpcAddress = AztecAddress.fromStringUnsafe(requireEnv('PAYER_SPONSORED_FPC'));

  console.log(`Connecting to ${nodeUrl}`);
  console.log(`Pinned (target) SponsoredFPC: ${pinnedFpcAddress.toString()}`);
  console.log(`Payer (genesis) SponsoredFPC: ${payerFpcAddress.toString()}`);

  const node = createAztecNodeClient(nodeUrl);
  await waitForNode(node);
  const info = await node.getNodeInfo();
  console.log(`Node version: ${info.nodeVersion}, l1ChainId: ${info.l1ChainId}, rollupVersion: ${info.rollupVersion}`);

  const sponsoredFpcArtifact = loadContractArtifact(sponsoredFpcArtifactJson as NoirCompiledContract);
  const localClass = await getContractClassFromArtifact(sponsoredFpcArtifact);
  console.log(`Pinned artifact class id: ${localClass.id.toString()}`);

  // Short-circuit if the pinned instance already resolves with the matching class.
  const existing = await node.getContract(pinnedFpcAddress);
  if (existing && existing.currentContractClassId.equals(localClass.id)) {
    console.log('Pinned SponsoredFPC already published with matching class id — nothing to do.');
    return;
  }

  const wallet = await EmbeddedWallet.create(node, {
    ephemeral: true,
    pxe: { proverEnabled: info.realProofs },
  });

  // The genesis FPC is injected into rollup genesis (the node's bundled SponsoredFPC, salt 0, universal
  // deploy) and is NOT surfaced by `node.getContract`. Derive its instance locally from the node's bundled
  // artifact and register it so the wallet can build a sponsored fee payload against it.
  const payerArtifact = SponsoredFPCContract.artifact;
  const payerInstance = await getContractInstanceFromInstantiationParams(payerArtifact, { salt: Fr.ZERO });
  if (!payerInstance.address.equals(payerFpcAddress)) {
    throw new Error(
      `Derived genesis FPC ${payerInstance.address.toString()} != expected payer ${payerFpcAddress.toString()}.`,
    );
  }
  await wallet.registerContract(payerInstance, payerArtifact);
  const paymentMethod = new SponsoredFeePaymentMethod(payerFpcAddress);

  // Publishing the class + public instance emits multiple calls in one tx, which the default
  // (account-less) entrypoint rejects. Deploy a throwaway Schnorr account first (paid via the
  // genesis FPC), then publish the pinned FPC from that account so its multi-call entrypoint applies.
  const account = await wallet.createSchnorrAccount(Fr.random(), Fr.random(), GrumpkinScalar.random());
  console.log(`Deploying throwaway deployer account ${account.address.toString()} (sponsored, real proof, ~10s)...`);
  const accountDeploy = await account.getDeployMethod();
  const { receipt: accountReceipt } = await accountDeploy.send({ from: NO_FROM, fee: { paymentMethod } });
  console.log(`  account deploy tx ${accountReceipt.txHash.toString()} (block ${accountReceipt.blockNumber})`);

  // Publish the pinned FPC at its canonical universal-deploy address (salt PINNED_SPONSORED_FPC_SALT).
  // Publishing the class and the public instance (both default-on) is what `node.getContract` indexes.
  // SponsoredFPC has no constructor, so there are no constructor args and no private initialization.
  const deployer = new ContractDeployer(sponsoredFpcArtifact, wallet);
  const deployMethod = deployer.deploy([], { salt: new Fr(PINNED_SPONSORED_FPC_SALT), universalDeploy: true });

  const derived = await deployMethod.getInstance();
  console.log(`Derived deploy address: ${derived.address.toString()}`);
  if (!derived.address.equals(pinnedFpcAddress)) {
    throw new Error(
      `Derived address ${derived.address.toString()} != pinned ${pinnedFpcAddress.toString()}. ` +
        `Artifact/salt/public-keys do not reproduce the canonical pinned address.`,
    );
  }

  console.log('Publishing pinned SponsoredFPC (class + public instance, sponsored fee, real proof, ~10s)...');
  const { receipt } = await deployMethod.send({
    from: account.address,
    fee: { paymentMethod },
    skipInitialization: true,
  });
  console.log(
    `Publish tx ${receipt.txHash.toString()} mined in block ${receipt.blockNumber}, status ${receipt.status}`,
  );

  // Verify the node now indexes the pinned instance with the matching class id, exactly as setup.ts checks.
  const onChain = await node.getContract(pinnedFpcAddress);
  if (!onChain) {
    throw new Error(`After publish, node.getContract(${pinnedFpcAddress.toString()}) still returns nothing.`);
  }
  if (!onChain.currentContractClassId.equals(localClass.id)) {
    throw new Error(
      `After publish, on-chain class id ${onChain.currentContractClassId.toString()} != pinned ${localClass.id.toString()}.`,
    );
  }
  // Sanity: the registered handle is usable.
  void Contract.at(pinnedFpcAddress, sponsoredFpcArtifact, wallet);
  console.log('Pinned SponsoredFPC published and resolves with matching class id.');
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
