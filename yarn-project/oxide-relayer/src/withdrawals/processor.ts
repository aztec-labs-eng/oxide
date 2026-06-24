import type { AztecNode } from '@aztec/aztec.js/node';
import { createExtendedL1Client } from '@aztec/ethereum/client';
import { BlockNumber } from '@aztec/foundation/branded-types';

import { OxideTippedWithdrawalProcessor } from '@oxide/atlatl-oxide/index.js';
import { TEEPortalContract } from '@oxide/l1-contracts/tee_portal.js';
import { RemoteTeeSigner } from '@oxide/oxide-client/remote_signer.js';

import type { RunConfig } from '../cli/config.js';
import type { EnvRegistryPublicConfig } from '../config/env_registry.js';
import { getL1PublicClient, l2NetworkName } from '../deposits/clients.js';
import type { LoadedSigner } from '../signers/index.js';
import { type L2LogCursor, LogCursorSources, type StateStore } from '../state/types.js';
import { createWithdrawalPriceOracle } from './price_oracle.js';

export interface WithdrawalRuntime {
  stop(): Promise<void>;
}

/** Start the Atlatl withdrawal processor for the configured portal and enclave. */
export async function startWithdrawals(
  config: RunConfig,
  publicConfig: EnvRegistryPublicConfig,
  state: StateStore,
  signer: LoadedSigner,
  node: AztecNode,
): Promise<WithdrawalRuntime> {
  const enclaveUrl = publicConfig.enclaveUrl;
  if (!enclaveUrl) {
    throw new Error('withdrawals mode requires enclaveUrl in the env registry public config.');
  }

  const subsidyManager = config.withdrawalSubsidyManager;
  if (!subsidyManager) {
    throw new Error(
      '--withdrawal-subsidy-manager (or --subsidy-manager) is required when the withdrawals mode submits L1 transactions.',
    );
  }

  const { publicClient } = await getL1PublicClient(config.l1RpcUrl, node);
  const l1Signer = createExtendedL1Client([config.l1RpcUrl], signer.account, publicClient.chain);

  const portalContract = new TEEPortalContract(l1Signer, publicConfig.portal);
  const poolAddress = await portalContract.getPool();
  const teeSigner = await RemoteTeeSigner.connect(enclaveUrl, portalContract);
  const priceOracle = createWithdrawalPriceOracle(publicClient, config.depositSubmission.gasSafetyMultiplier);
  const fromBlock = await resolveWithdrawalStartBlock(state, node, publicConfig);
  console.log(`withdrawal processor replay start block=${fromBlock}`);

  const processor = await OxideTippedWithdrawalProcessor.create({
    node,
    poolAddress,
    portalAddress: publicConfig.portal,
    subsidyManagerAddress: subsidyManager,
    teeSigner,
    l1Signer,
    priceOracle,
    txSourceOptions: { fromBlock },
    onError: error => {
      console.error(`withdrawal processor error: ${error}`);
    },
  });

  await processor.start();
  return { stop: () => processor.stop() };
}

type WithdrawalCursorStore = Pick<StateStore, 'getL2Cursor' | 'upsertL2Cursor'>;
type ProvenBlockNode = Pick<AztecNode, 'getProvenBlockNumber'>;
type WithdrawalCursorConfig = Pick<EnvRegistryPublicConfig, 'l2Token' | 'rollupVersion'>;

/**
 * Resolve the conservative L2 replay point for withdrawal discovery.
 *
 * The cursor is seeded once on a fresh state DB so operators do not replay all historical withdrawals. It is not
 * advanced here because Atlatl keeps unfinished withdrawal jobs in memory; moving the cursor past a discovered but
 * unpublished withdrawal could make a restart forget it.
 */
export async function resolveWithdrawalStartBlock(
  store: WithdrawalCursorStore,
  node: ProvenBlockNode,
  publicConfig: WithdrawalCursorConfig,
): Promise<BlockNumber> {
  const key = withdrawalCursorKey(publicConfig);
  const existing = await store.getL2Cursor(key);
  if (existing) {
    return blockNumberFromBigint(existing.blockNumber);
  }

  const provenBlock = await node.getProvenBlockNumber();
  await store.upsertL2Cursor({
    ...key,
    blockNumber: BigInt(provenBlock),
    lastPolledAt: new Date(),
  });
  return provenBlock;
}

function withdrawalCursorKey(
  publicConfig: WithdrawalCursorConfig,
): Pick<L2LogCursor, 'source' | 'networkName' | 'address'> {
  return {
    source: LogCursorSources.withdrawalDiscovery,
    networkName: l2NetworkName(publicConfig.rollupVersion),
    address: publicConfig.l2Token,
  };
}

function blockNumberFromBigint(value: bigint): BlockNumber {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`stored withdrawal cursor block ${value} is outside the supported block number range.`);
  }
  return BlockNumber(Number(value));
}
