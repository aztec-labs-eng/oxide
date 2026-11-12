import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr, GrumpkinScalar } from '@aztec-labs/aztec.js/fields';
import { createExtendedL1Client } from '@aztec-labs/ethereum/client';
import { EmbeddedWallet } from '@aztec-labs/wallets/embedded';

import { OxidePortalContract } from '@oxide/l1-contracts';
import { registerBroadcaster } from '@oxide/oxide-client/broadcaster.js';
import { registerOxideToken } from '@oxide/oxide-client/token.js';
import { createNodeClient } from '@oxide/oxide-lib/aztec_node_client.js';

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { mainnet } from 'viem/chains';

import { DATA, L1_RPC, NODE_RPC, assertFork, devKey } from './config.js';
import { type SmokeDeployment, smokeDeployment } from './smoke.js';

await assertFork();
const state = JSON.parse(readFileSync(path.join(DATA, 'deployment.json'), 'utf8')) as {
  rollupVersion: string;
  bridges: SmokeDeployment['bridges'];
  nameRegistry: SmokeDeployment['names']['nameRegistry'];
  accountMetadataRegistry: SmokeDeployment['names']['accountMetadataRegistry'];
  sipaFactory: SmokeDeployment['names']['sipaFactory'];
  sipaResolver: SmokeDeployment['names']['sipaResolver'];
  accountFactory: SmokeDeployment['accountFactory'];
  forwardingTable: SmokeDeployment['table'];
  implementations: SmokeDeployment['implementations'];
  operationExecutor: SmokeDeployment['operationExecutor'];
  l2Broadcaster: SmokeDeployment['broadcaster'];
};
const stored = JSON.parse(readFileSync(path.join(DATA, 'accounts.json'), 'utf8')) as {
  address: string;
  secret: string;
  salt: string;
  signingKey: string;
}[];
const accountData = stored.map(a => ({
  address: AztecAddress.fromStringUnsafe(a.address),
  secret: Fr.fromString(a.secret),
  salt: Fr.fromString(a.salt),
  signingKey: GrumpkinScalar.fromString(a.signingKey),
  type: 'schnorr' as const,
}));
const node = createNodeClient({ url: NODE_RPC });
const info = await node.getNodeInfo();
if (info.l1ChainId !== 1 || String(info.rollupVersion) !== state.rollupVersion) {
  throw new Error('The running node does not match the local deployment record');
}
const wallet = await EmbeddedWallet.create(node, { ephemeral: true, pxe: { proverEnabled: info.realProofs } });
try {
  wallet.setMinFeePadding(30);
  const accounts = [];
  for (const data of accountData) {
    const account = await wallet.createSchnorrAccount(data.secret, data.salt, data.signingKey);
    if (!account.address.equals(data.address)) {
      throw new Error('The stored account keys do not match their address');
    }
    accounts.push(account);
  }
  const client = createExtendedL1Client([L1_RPC], devKey(3), mainnet, 250);
  const bridge = state.bridges.find(
    bridge => bridge.token.toLowerCase() === '0x6b175474e89094c44da98b954eedeac495271d0f',
  );
  if (!bridge) {throw new Error('The standard smoke test requires the DAI bridge');}
  const portal = new OxidePortalContract(client, bridge.portal);
  const domain = await portal.getPortalDomain();
  const { name, symbol, decimals, maxNoteAmount } = bridge.l2TokenImmutables;
  await registerOxideToken(
    wallet,
    {
      portal: portal.address,
      teeRegistry: domain.teeRegistry,
      name,
      symbol,
      decimals,
      maxNoteAmount: BigInt(maxNoteAmount),
    },
    AztecAddress.fromStringUnsafe(bridge.l2Token),
  );
  await registerBroadcaster(node, wallet, AztecAddress.fromStringUnsafe(state.l2Broadcaster));
  const result = await smokeDeployment(
    { node, wallet, accounts, accountData },
    {
      client,
      bridges: state.bridges,
      names: {
        nameRegistry: state.nameRegistry,
        accountMetadataRegistry: state.accountMetadataRegistry,
        sipaFactory: state.sipaFactory,
        sipaResolver: state.sipaResolver,
      },
      accountFactory: state.accountFactory,
      table: state.forwardingTable,
      implementations: state.implementations,
      operationExecutor: state.operationExecutor,
      broadcaster: state.l2Broadcaster,
      rollupVersion: state.rollupVersion,
    },
  );
  writeFileSync(path.join(DATA, 'smoke.json'), JSON.stringify(result, null, 2), { mode: 0o600 });
  console.log(JSON.stringify(result, null, 2));
} finally {
  await wallet.stop();
}
