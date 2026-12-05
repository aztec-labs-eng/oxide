import { DefaultWaitOpts } from '@aztec-labs/aztec.js/contracts';
import { isL1ToL2MessageReady } from '@aztec-labs/aztec.js/messaging';
import { createAztecNodeClient } from '@aztec-labs/aztec.js/node';
import { L1_DIRECT_WRITE_ACCOUNT_INDEX } from '@aztec-labs/end-to-end/fixtures/fixtures.js';
import { getLogger, getPrivateKeyFromIndex } from '@aztec-labs/end-to-end/fixtures/utils.js';
import { TestWallet } from '@aztec-labs/end-to-end/test-wallet/test_wallet.js';
import { createExtendedL1Client } from '@aztec-labs/ethereum/client';
import { RollupContract } from '@aztec-labs/ethereum/contracts';
import { EthCheatCodes } from '@aztec-labs/ethereum/test';
import { retryUntil } from '@aztec-labs/foundation/retry';
import { DateProvider } from '@aztec-labs/foundation/timer';

import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { foundry } from 'viem/chains';

import { createFundedPasskeyTestAccounts, findPasskeyTestAccount } from './passkey_accounts.js';
import {
  type RollupRoot,
  RollupSetup,
  type RollupSetupCreateOptions,
  assertReceiptProven,
  makePasskeyTestAccounts,
} from './rollup_setup.js';

export type PortalTestRollup = RollupRoot & Pick<RollupSetup, 'fundedAccount' | 'passkeyAccount' | 'teardown'>;

export async function createPortalTestRollup(options: RollupSetupCreateOptions = {}): Promise<PortalTestRollup> {
  const zkMoney = process.env.OXIDE_ZKMONEY_DIR;
  if (!zkMoney) {
    return RollupSetup.create(options);
  }

  const sdk = resolve(zkMoney, 'packages/sdk');
  const require = createRequire(join(sdk, 'package.json'));
  const tsx = pathToFileURL(require.resolve('tsx')).href;
  const fundedAccounts = await makePasskeyTestAccounts(options.accounts);
  const accounts = fundedAccounts.map(account => account.address);
  const child = fork(new URL('./start_light_node.mts', import.meta.url), [sdk, ...accounts.map(String)], {
    execArgv: ['--import', tsx],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, LOG_LEVEL: process.env.LOG_LEVEL, LIGHT_NODE_HTTP: '1' },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  const exited = once(child, 'exit');
  const oldWaitInterval = DefaultWaitOpts.interval;
  let directory: string | undefined;
  let wallet: TestWallet | undefined;
  const teardown = async () => {
    try {
      await wallet?.stop();
    } finally {
      DefaultWaitOpts.interval = oldWaitInterval;
      if (child.connected) {
        child.disconnect();
      }
      await exited;
      if (directory) {
        await rm(directory, { recursive: true, force: true });
      }
    }
  };

  try {
    const [{ nodeUrl, l1Url }] = await Promise.race([
      once(child, 'message', { signal: AbortSignal.timeout(60_000) }) as Promise<[{ nodeUrl: string; l1Url: string }]>,
      exited.then(([code, signal]) => {
        throw new Error(`The zk.money light node stopped during setup (${code ?? signal}).`);
      }),
    ]);
    const aztecNode = createAztecNodeClient(nodeUrl, { versions: {} });
    const { l1ContractAddresses, rollupVersion } = await aztecNode.getNodeInfo();
    const l1Key = getPrivateKeyFromIndex(L1_DIRECT_WRITE_ACCOUNT_INDEX)!;
    const l1Client = createExtendedL1Client([l1Url], `0x${l1Key.toString('hex')}`, foundry);
    const rollup = new RollupContract(l1Client, l1ContractAddresses.rollupAddress.toString());
    DefaultWaitOpts.interval = 0.05;
    directory = await mkdtemp(join(tmpdir(), 'oxide-light-pxe-'));
    wallet = await TestWallet.create(aztecNode, { dataDirectory: directory });
    await createFundedPasskeyTestAccounts(wallet, fundedAccounts);

    const root: PortalTestRollup = {
      context: {
        wallet,
        accounts,
        aztecNode,
        logger: getLogger(),
        deployL1ContractsValues: { l1Client, l1ContractAddresses, rollupVersion },
        cheatCodes: { eth: new EthCheatCodes([l1Url], new DateProvider()) },
        config: { l1RpcUrls: [l1Url] },
      },
      fundedAccounts,
      rollup,
      fundedAccount: address => findPasskeyTestAccount(fundedAccounts, address),
      passkeyAccount: address => findPasskeyTestAccount(fundedAccounts, address).account,
      async makeInboxMessageConsumable(...keys) {
        await retryUntil(
          async () => (await Promise.all(keys.map(key => isL1ToL2MessageReady(aztecNode, key)))).every(Boolean),
          'L1-to-L2 messages in the light node',
          30,
          0.05,
        );
      },
      waitForReceiptProven: receipt => assertReceiptProven(root, receipt),
      async startProverForPortal() {},
      assertSettlesOutbox() {},
      teardown,
    };
    return root;
  } catch (error) {
    await teardown();
    throw error;
  }
}
