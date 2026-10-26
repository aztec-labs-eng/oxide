import { type NoirCompiledContract, loadContractArtifact } from '@aztec-labs/aztec.js/abi';
import { BatchCall, Contract, getContractInstanceFromInstantiationParams } from '@aztec-labs/aztec.js/contracts';
import { SponsoredFeePaymentMethod } from '@aztec-labs/aztec.js/fee';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { TxStatus } from '@aztec-labs/aztec.js/tx';
import { SPONSORED_FPC_SALT } from '@aztec-labs/constants';
import { SponsoredFPCContract } from '@aztec-labs/noir-contracts.js/SponsoredFPC';
import { getContractClassFromArtifact } from '@aztec-labs/stdlib/contract';
import { deriveMasterMessageSigningSecretKey } from '@aztec-labs/stdlib/keys';
import { EmbeddedWallet } from '@aztec-labs/wallets/embedded';

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

import { deploymentAztecNode } from '../lib/aztec_node.js';
import { address, bytes32, noArgs, parseJson, requireValue, root } from '../lib/commands.js';
import { isTokenLocked, recordedL2Token } from './check_checkpointed_l2_token.js';
import {
  type TokenImmutables,
  computeTokenImmutablesHash,
  instanceRecord,
  parseTokenImmutables,
  predictTokenInstance,
} from './token_immutables.js';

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

// The token's immutables from the environment: the Portal the factory predicted, the factory's TeeRegistry, the
// seed's token metadata, and the Portal's transaction cap as the note limit.
function tokenImmutablesFromEnv(): TokenImmutables {
  const decimals = requiredEnv('L2_TOKEN_DECIMALS');
  requireValue(/^\d+$/.test(decimals), 'L2_TOKEN_DECIMALS must be an integer from 0 to 255');
  return parseTokenImmutables({
    portal: requiredEnv('L1_PORTAL_ADDRESS'),
    teeRegistry: requiredEnv('TEE_REGISTRY_ADDRESS'),
    name: requiredEnv('L2_TOKEN_NAME'),
    symbol: requiredEnv('L2_TOKEN_SYMBOL'),
    decimals: Number(decimals),
    maxNoteAmount: requiredEnv('L2_TOKEN_MAX_NOTE_AMOUNT'),
  });
}

// Publishes the bridge's OxideToken and locks its class-update delay, the port of publishAndLockOxideToken in
// yarn-project/oxide-client/src/token.ts. The token's address commits to its immutables, so a rerun finds the same
// token and only completes what an earlier run left out. It prints the token evidence once the published instance
// and the locked delay are checkpointed. When BRIDGE_CURRENT_RECORD names the bridge's current revision, the token is
// the one that revision recorded: the run only verifies it and sends no L2 transaction.
export async function deployL2Token(args: string[]): Promise<void> {
  noArgs(args, 'deploy_l2_token');
  const nodeUrl = requiredEnv('AZTEC_NODE_URL');
  const immutables = tokenImmutablesFromEnv();
  const local = localNetwork();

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
  const immutablesHash = await computeTokenImmutablesHash(immutables);
  const predicted = await predictTokenInstance(classId, immutables);
  const currentRecordFile = process.env.BRIDGE_CURRENT_RECORD;
  const recorded = currentRecordFile
    ? recordedL2Token(parseJson(readFileSync(currentRecordFile), 'current bridge record'), classId, immutables)
    : undefined;
  if (recorded) {
    requireValue(
      predicted.address.toString().toLowerCase() === recorded.address.toLowerCase(),
      `the recorded L2 token ${recorded.address} differs from the token its class and immutables give ` +
        `${predicted.address}`,
    );
    requireValue(
      predicted.immutablesHash.toString().toLowerCase() === recorded.immutablesHash.toLowerCase(),
      'the recorded L2 token immutables hash differs from the hash its immutables give',
    );
  }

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
  // A checkpoint confirms the publication and the delay lock on L1. Proving is not a gate for the Portal.
  const requiredStatus = TxStatus.CHECKPOINTED;
  const timeoutSeconds = 1800;

  async function checkpointed(): Promise<boolean> {
    const live = await node.getContract(predicted.address, 'checkpointed');
    if (!live) return false;
    requireValue(
      isDeepStrictEqual(instanceRecord(live), instanceRecord(predicted)),
      `OxideToken at ${predicted.address} differs from the instance its immutables give`,
    );
    return await isTokenLocked(node, predicted.address, 'checkpointed');
  }

  // A bridge with a revision keeps its token, which an earlier run published and locked. Only verify it.
  if (recorded) {
    requireValue(
      await checkpointed(),
      `the recorded L2 token ${recorded.address} is not published and locked at the checkpointed tip; ` +
        'this run sends no L2 transaction for a bridge that has a revision',
    );
    console.log(
      JSON.stringify({
        action: 'reused',
        address: predicted.address.toString(),
        classId,
        immutables,
        immutablesHash: immutablesHash.toString(),
        locked: true,
        verifiedAt: requiredStatus,
      }),
    );
    return;
  }

  const wallet = await EmbeddedWallet.create(node, { ephemeral: true, pxe: { proverEnabled: !local } });
  try {
    const publish = Contract.deploy(wallet, artifact, [], undefined, {
      salt: Fr.ZERO,
      immutablesHash,
      universalDeploy: true,
    });
    const instance = await publish.getInstance();
    requireValue(
      isDeepStrictEqual(instanceRecord(instance), instanceRecord(predicted)),
      `Derived token ${instance.address} differs from the token its immutables give ${predicted.address}`,
    );
    const token = await publish.register();
    const lockUpdateDelay = token.methods.lock_update_delay;
    requireValue(lockUpdateDelay, 'OxideToken artifact has no lock_update_delay function');
    const metadata = await wallet.getContractMetadata(instance.address);
    requireValue(!metadata.isContractUpdated, `Contract at ${instance.address} has been updated`);
    const published = metadata.isContractPublished;
    const locked = published && (await isTokenLocked(node, instance.address, 'latest'));

    let action = 'reused';
    let txHash: string | undefined;
    if (!locked) {
      console.error(
        published
          ? `OxideToken at ${instance.address} has no locked update delay; locking it`
          : `OxideToken is absent at ${instance.address}; publishing it and locking its update delay`,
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
      const lock = lockUpdateDelay();
      const { receipt } = await (published ? lock : new BatchCall(wallet, [publish, lock])).send({
        from: account.address,
        fee,
        wait: { waitForStatus: requiredStatus, timeout: timeoutSeconds },
      });
      action = published ? 'locked' : 'published';
      txHash = receipt.txHash.toString();
    }

    // A run after an earlier one sent the transactions can see them before they are checkpointed.
    const deadline = Date.now() + timeoutSeconds * 1000;
    while (!(await checkpointed())) {
      requireValue(Date.now() < deadline, `OxideToken at ${instance.address} is not locked at ${requiredStatus}`);
      await sleep(12_000);
    }
    console.log(
      JSON.stringify({
        action,
        address: instance.address.toString(),
        classId,
        immutables,
        immutablesHash: immutablesHash.toString(),
        locked: true,
        verifiedAt: requiredStatus,
        ...(txHash === undefined ? {} : { txHash }),
      }),
    );
  } finally {
    await wallet.stop();
  }
}
