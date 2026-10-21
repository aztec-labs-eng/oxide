import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { type AztecNode, waitForTx } from '@aztec-labs/aztec.js/node';
import type { TxHash } from '@aztec-labs/stdlib/tx';

import { PasskeyTestEmbeddedWallet } from '@oxide/deploy-lib/passkey_test_account/index.js';
import { withResilientReads } from '@oxide/deploy-lib/resilient_node.js';
import { l2TokenImmutablesOf } from '@oxide/deploy-lib/setup.js';
import { OxidePortalContract } from '@oxide/l1-contracts';
import { registerBroadcaster } from '@oxide/oxide-client/broadcaster.js';
import type { L1OperationBroadcaster } from '@oxide/oxide-client/broadcaster_calls.js';
import type { SipaNotifier } from '@oxide/oxide-client/sipa_event_calls.js';
import { registerOxideToken } from '@oxide/oxide-client/token.js';
import { createNodeClient } from '@oxide/oxide-lib/aztec_node_client.js';

import { type Hex, type PublicClient, createPublicClient, http } from 'viem';

import { type AppConfig, type AppDeployment, appDeployment } from './app_config.js';
import { type ClaimFpcSender, claimFpcSender } from './claim_fpc.js';
import { readNodeUrl } from './node_url.js';

export interface App {
  deployment: AppDeployment;
  sender: ClaimFpcSender;
  l1: PublicClient;
  address: AztecAddress;
  token: SipaNotifier;
  broadcaster: L1OperationBroadcaster;
  mined(txHash: TxHash): Promise<void>;
}

/** The probe account on the label's L2, with the fee token and the Broadcaster registered. */
export async function connectApp(config: AppConfig): Promise<App> {
  const response = await fetch(config.manifestUrl);
  if (!response.ok) {
    throw new Error(`Manifest ${config.manifestUrl} returned HTTP ${response.status}`);
  }
  const deployment = appDeployment(await response.json(), config.label);
  // Before any spend: a probe without a sponsor skips here.
  const sender = await claimFpcSender(deployment.claimFpc);

  const l1 = createPublicClient({ transport: http(config.l1RpcUrl) }) as PublicClient;
  const url = await readNodeUrl(config.deployParameterPrefix, deployment.rollupVersion);
  const node: AztecNode = withResilientReads(createNodeClient({ url, apiKey: config.aztecNodeApiKey }));
  const { realProofs, rollupVersion } = await node.getNodeInfo();
  if (String(rollupVersion) !== deployment.rollupVersion) {
    throw new Error(`The Aztec node ${url} serves rollup ${rollupVersion}, not ${deployment.rollupVersion}`);
  }
  const wallet = await PasskeyTestEmbeddedWallet.create(node, { ephemeral: true, pxe: { proverEnabled: realProofs } });
  const account = await wallet.createPasskeyTestAccount(config.account.secret, config.account.salt);
  const portal = new OxidePortalContract(l1, deployment.portal as Hex);
  const immutables = await l2TokenImmutablesOf(l1, portal, EthAddress.fromString(deployment.teeRegistry));
  const token = await registerOxideToken(wallet, immutables, AztecAddress.fromStringUnsafe(deployment.l2Token));
  const broadcaster = await registerBroadcaster(node, wallet, AztecAddress.fromStringUnsafe(deployment.l2Broadcaster));
  return {
    deployment,
    sender,
    l1,
    address: account.address,
    token,
    broadcaster,
    mined: async (txHash: TxHash) => {
      await waitForTx(node, txHash);
    },
  };
}
