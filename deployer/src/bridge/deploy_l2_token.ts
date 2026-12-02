import { BatchCall, Contract, getContractInstanceFromInstantiationParams } from '@aztec-labs/aztec.js/contracts';
import { SponsoredFeePaymentMethod } from '@aztec-labs/aztec.js/fee';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { TxStatus } from '@aztec-labs/aztec.js/tx';
import { SPONSORED_FPC_SALT } from '@aztec-labs/constants';
import { SponsoredFPCContract } from '@aztec-labs/noir-contracts.js/SponsoredFPC';
import { deriveMasterMessageSigningSecretKey } from '@aztec-labs/stdlib/keys';
import { EmbeddedWallet } from '@aztec-labs/wallets/embedded';

import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

import { deploymentAztecNode } from '../lib/aztec_node.js';
import { address, bytes32, noArgs, parseJson, requireValue } from '../lib/commands.js';
import { isTokenLocked, localNetwork, recordedL2Token } from './check_checkpointed_l2_token.js';
import {
  type TokenImmutables,
  builtTokenArtifact,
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

// Fails unless the Aztec node serves the L1 chain and the Rollup that the run expects. A local network cannot use a node
// that requires real proofs.
export async function requireAztecNode(
  node: ReturnType<typeof deploymentAztecNode>,
  local: boolean,
  expectedChainId?: string,
  expectedRollup?: string,
): Promise<void> {
  const nodeInfo = await node.getNodeInfo();
  requireValue(
    !local || !nodeInfo.realProofs,
    'AZTEC_LOCAL cannot be used with an Aztec node that requires real proofs',
  );
  if (expectedChainId !== undefined) {
    requireValue(
      /^\d+$/.test(expectedChainId) && Number(expectedChainId) === nodeInfo.l1ChainId,
      `Aztec node L1 chain ID ${nodeInfo.l1ChainId} differs from ${expectedChainId}`,
    );
  }
  if (expectedRollup !== undefined) {
    requireValue(address.test(expectedRollup), 'AZTEC_EXPECTED_ROLLUP_ADDRESS must be a 20-byte hex address');
    requireValue(
      nodeInfo.l1ContractAddresses.rollupAddress.toString().toLowerCase() === expectedRollup.toLowerCase(),
      `Aztec node Rollup ${nodeInfo.l1ContractAddresses.rollupAddress} differs from ${expectedRollup}`,
    );
  }
}

export type DeployerAccount = Awaited<ReturnType<typeof deployerAccount>>;

// The L2 account of AZTEC_DEPLOYER_SECRET, which sends every L2 transaction of a bridge run, and the fee it pays with:
// the sponsored FPC on a local network, else its own fee juice.
export async function deployerAccount(wallet: EmbeddedWallet, local: boolean) {
  const secretText = requiredEnv('AZTEC_DEPLOYER_SECRET');
  requireValue(bytes32.test(secretText), 'AZTEC_DEPLOYER_SECRET must be a 32-byte hex value');
  const secret = Fr.fromString(secretText);
  const account = await wallet.createSchnorrInitializerlessAccount(
    secret,
    Fr.ZERO,
    deriveMasterMessageSigningSecretKey(secret),
  );
  let fee: { paymentMethod: SponsoredFeePaymentMethod } | undefined;
  if (local) {
    const fpc = await getContractInstanceFromInstantiationParams(SponsoredFPCContract.artifact, {
      salt: new Fr(SPONSORED_FPC_SALT),
    });
    await wallet.registerContract(fpc, SponsoredFPCContract.artifact);
    fee = { paymentMethod: new SponsoredFeePaymentMethod(fpc.address) };
  }
  return { account, fee };
}

// What a run knows about the token of a bridge: its immutables, the current revision of the bridge when it has one,
// and the L1 chain and the Rollup that the Aztec node must serve.
export type L2TokenRequest = {
  immutables: TokenImmutables;
  currentRecord?: unknown;
  expectedChainId?: string;
  expectedRollup?: string;
};

// deploy_l2_token: publishLockedL2Token with the request of the environment, which names the current revision of
// the bridge as BRIDGE_CURRENT_RECORD. It prints the token evidence.
export async function deployL2Token(args: string[]): Promise<void> {
  noArgs(args, 'deploy_l2_token');
  const file = process.env.BRIDGE_CURRENT_RECORD;
  const evidence = await publishLockedL2Token({
    immutables: tokenImmutablesFromEnv(),
    currentRecord: file ? parseJson(readFileSync(file), 'current bridge record') : undefined,
    expectedChainId: process.env.AZTEC_EXPECTED_L1_CHAIN_ID,
    expectedRollup: process.env.AZTEC_EXPECTED_ROLLUP_ADDRESS,
  });
  console.log(JSON.stringify(evidence));
}

// Publishes the bridge's OxideToken and locks its class-update delay, the port of publishAndLockOxideToken in
// yarn-project/oxide-client/src/token.ts. The token's address commits to its immutables, so a rerun finds the same
// token and only completes what an earlier run left out. It gives the token evidence once the published instance
// and the locked delay are checkpointed. When the request has the bridge's current revision, the token is the one
// that revision recorded: the run only verifies it and sends no L2 transaction.
export async function publishLockedL2Token(request: L2TokenRequest): Promise<Record<string, unknown>> {
  const nodeUrl = requiredEnv('AZTEC_NODE_URL');
  const { immutables, expectedChainId, expectedRollup } = request;
  const local = localNetwork();

  const { artifact, classId } = await builtTokenArtifact();
  const immutablesHash = await computeTokenImmutablesHash(immutables);
  const predicted = await predictTokenInstance(classId, immutables);
  const recorded =
    request.currentRecord === undefined ? undefined : recordedL2Token(request.currentRecord, classId, immutables);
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
  await requireAztecNode(node, local, expectedChainId, expectedRollup);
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
    return {
      action: 'reused',
      address: predicted.address.toString(),
      classId,
      immutables,
      immutablesHash: immutablesHash.toString(),
      locked: true,
      verifiedAt: requiredStatus,
    };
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
      const { account, fee } = await deployerAccount(wallet, local);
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
    return {
      action,
      address: instance.address.toString(),
      classId,
      immutables,
      immutablesHash: immutablesHash.toString(),
      locked: true,
      verifiedAt: requiredStatus,
      ...(txHash === undefined ? {} : { txHash }),
    };
  } finally {
    await wallet.stop();
  }
}
