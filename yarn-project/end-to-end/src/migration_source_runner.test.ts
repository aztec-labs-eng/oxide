import { getSchnorrAccountContractAddress } from '@aztec/accounts/schnorr';
// Runs the source runner of this checkout over its protocol, the way a later release drives it in the inter-rollup
// migration tests. Each recovery that the runner builds goes to L1, and the test checks the token movements.
import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fq, Fr } from '@aztec/aztec.js/fields';
import { createAztecNodeClient } from '@aztec/aztec.js/node';
import { EthCheatCodes, startAnvil } from '@aztec/ethereum/test';
import { TestDateProvider } from '@aztec/foundation/timer';
import { EmbeddedWallet } from '@aztec/wallets/embedded';

import { MockV3AggregatorAbi, MockV3AggregatorBytecode, TestERC20Abi, TestERC20Bytecode } from '@oxide/l1-contracts';
import { RECOVERY_KINDS } from '@oxide/migration-lib/protocol.js';
import { RunnerClient } from '@oxide/migration-lib/runner_client.js';
import { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';
import { priceFeedForChainId } from '@oxide/oxide-client/eth_usd_price_feed.js';
import { LocalTeeSigner } from '@oxide/tee-enclave/signer.js';

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Address, type Hex, createWalletClient, erc20Abi, http, numberToHex, parseAbi, publicActions } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { FEED_DECIMALS, feedAnswer } from './test_utils/l1/price_feed_stub.js';

const TIMEOUT = 30 * 60_000;
const CALL_TIMEOUT = { timeoutMs: 15 * 60_000 };
const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const RUNNER = join(REPO_ROOT, 'yarn-project/end-to-end/dest/src/migration_runner/main.js');
const AMOUNT = 1_000n;
const TIP = 7n;
const REGISTRY_ABI = parseAbi(['function owner() view returns (address)', 'function addRollup(address rollup)']);
/** Runtime code that returns 1 for every call. As a rollup, it reports version 1 to `Registry.addRollup`. */
const VERSION_ONE_ROLLUP: Hex = '0x600160005260206000f3';
const HOST_FEED_ANSWER = feedAnswer(1n);
const FEED_ABI = parseAbi([
  'function latestRoundData() view returns (uint80, int256 answer, uint256, uint256, uint80)',
]);

describe.each(['live-node', 'snapshot'] as const)('migration_source_runner (%s)', readFrom => {
  let anvil: Awaited<ReturnType<typeof startAnvil>>;
  let homeDir: string;
  let runner: RunnerClient;

  beforeAll(async () => {
    anvil = await startAnvil({ port: 0 });
    // Native Aztec services put Unix sockets in the runner's temp directory, so it stays short.
    homeDir = await mkdtemp('/tmp/oxide-runner-');
    runner = await RunnerClient.spawn({
      command: [process.execPath, '--no-warnings', RUNNER],
      cwd: REPO_ROOT,
      // The staged artifact's environment, with the toolchain, solc and CRS of this machine in place of the bundled ones.
      env: {
        PATH: process.env.PATH!,
        FORGE_BIN: process.env.FORGE_BIN ?? join(process.env.HOME!, '.aztec/versions/5.2.0/internal-bin/forge'),
        HOME: process.env.HOME!,
        TMPDIR: homeDir,
        LANG: 'C.UTF-8',
        LOG_LEVEL: process.env.LOG_LEVEL ?? 'info',
        OXIDE_MIGRATION_RUNNER_COMMIT: execFileSync('git', ['-C', REPO_ROOT, 'rev-parse', 'HEAD']).toString().trim(),
        OXIDE_MIGRATION_RUNNER_AZTEC_VERSION: '5.2.0',
      },
      logFile: join(homeDir, 'runner.log'),
      label: 'checkout',
    });
  }, TIMEOUT);

  afterAll(async () => {
    await runner?.kill();
    await anvil?.stop();
    await rm(homeDir, { recursive: true, force: true });
  });

  it(
    'seeds, freezes, reads, and recovers every scenario kind to L1',
    async () => {
      const hello = await runner.call('hello', {}, CALL_TIMEOUT);
      expect(hello.recoveryKinds).toEqual(RECOVERY_KINDS);

      const cheat = new EthCheatCodes([anvil.rpcUrl], new TestDateProvider());
      const l1 = createWalletClient({
        account: privateKeyToAccount(generatePrivateKey()),
        chain: foundry,
        transport: http(anvil.rpcUrl),
      }).extend(publicActions);
      await cheat.setBalance(l1.account.address, 10n ** 18n);
      // A token of the host, as a wallet's sandbox deploys its own. The runner makes itself a minter of it.
      const usdc = await l1.deployContract({
        abi: TestERC20Abi,
        bytecode: TestERC20Bytecode,
        args: ['USD Coin', 'USDC', l1.account.address],
      });
      const usdcAddress = (await l1.waitForTransactionReceipt({ hash: usdc })).contractAddress!;
      // An ETH/USD feed of the host, as a wallet's sandbox installs its own. The runner keeps it.
      const feed = priceFeedForChainId(BigInt(foundry.id));
      const hostFeed = await l1.deployContract({
        abi: MockV3AggregatorAbi,
        bytecode: MockV3AggregatorBytecode,
        args: [FEED_DECIMALS, HOST_FEED_ANSWER],
      });
      const hostFeedAddress = (await l1.waitForTransactionReceipt({ hash: hostFeed })).contractAddress!;
      await cheat.etch(feed, (await l1.getCode({ address: hostFeedAddress }))!);
      for (const slot of [0n, 1n]) {
        const value = await l1.getStorageAt({ address: hostFeedAddress, slot: numberToHex(slot, { size: 32 }) });
        await cheat.store(feed, slot, BigInt(value!));
      }
      // A TEE signer of the host, as a wallet's enclave holds one. Only its public keys cross.
      const hostSigner = LocalTeeSigner.random({
        l1Portal: EthAddress.ZERO,
        l1ChainId: BigInt(foundry.id),
        l2Portal: AztecAddress.ZERO,
        rollupVersion: 0n,
      });
      const point = ({ x, y }: { x: { toString(): string }; y: { toString(): string } }) => ({
        x: x.toString(),
        y: y.toString(),
      });
      const start = await runner.call(
        'start',
        {
          l1RpcUrl: anvil.rpcUrl,
          l1ChainId: String(foundry.id),
          portals: [
            {
              label: 'usdc',
              underlying: usdcAddress.toLowerCase(),
              teeSigners: [
                {
                  publicKey: point(hostSigner.publicKey),
                  encryptionPublicKey: point(hostSigner.encryptionPublicKey),
                },
              ],
            },
          ],
        },
        CALL_TIMEOUT,
      );
      const registry = start.registry as Address;
      const portal = start.portals[0].portal as Address;
      const underlying = start.portals[0].underlying as Address;
      expect(underlying).toBe(usdcAddress.toLowerCase());
      expect(start.portals[0].plainWithdrawalExecutor).toMatch(/^0x[0-9a-f]{40}$/);
      expect(
        await l1.readContract({
          address: portal,
          abi: parseAbi(['function isTeeActive(address tee) view returns (bool)']),
          functionName: 'isTeeActive',
          args: [hostSigner.ethAddress.toString() as Address],
        }),
      ).toBe(true);
      const node = createAztecNodeClient(start.nodeUrl!);
      expect(await node.getBlockNumber()).toBeGreaterThan(0);
      const [, answer] = await l1.readContract({
        address: feed.toString() as Address,
        abi: FEED_ABI,
        functionName: 'latestRoundData',
      });
      expect(answer).toBe(HOST_FEED_ANSWER);

      const withdrawalRecipient = EthAddress.random().toString();
      // An owner that the runner holds no keys for, as a wallet that seeds its own user names it.
      const outsideSecret = Fr.random();
      const outsideSalt = Fr.random();
      const outsideSigningKey = Fq.random();
      const outsideOwner = (
        await getSchnorrAccountContractAddress(outsideSigningKey, outsideSalt, outsideSecret)
      ).toString();
      const seed = await runner.call(
        'seed',
        {
          scenarios: [
            { id: 'frozen-notes', portal: 'usdc', recovery: 'frozen-notes', amount: String(AMOUNT), notes: 2 },
            { id: 'frozen-deposit', portal: 'usdc', recovery: 'frozen-deposit', amount: String(AMOUNT) },
            { id: 'unprocessed-deposit', portal: 'usdc', recovery: 'unprocessed-deposit', amount: String(AMOUNT) },
            {
              id: 'withdrawal',
              portal: 'usdc',
              recovery: 'withdrawal',
              amount: String(AMOUNT),
              recipient: withdrawalRecipient,
              relayerTip: String(TIP),
            },
            {
              id: 'outside-owner',
              portal: 'usdc',
              recovery: 'frozen-notes',
              amount: String(AMOUNT),
              notes: 1,
              owner: outsideOwner,
            },
          ],
        },
        CALL_TIMEOUT,
      );
      expect(seed.scenarios).toContainEqual({
        id: 'outside-owner',
        owner: outsideOwner,
        sender: expect.stringMatching(/^0x[0-9a-f]{64}$/),
      });

      // The cutover: the Registry owner adds another rollup, so the source rollup is no longer canonical and anyone
      // can freeze the portal.
      const owner = await l1.readContract({ address: registry, abi: REGISTRY_ABI, functionName: 'owner' });
      const newRollup = EthAddress.random();
      await cheat.etch(newRollup, VERSION_ONE_ROLLUP);
      await cheat.setBalance(EthAddress.fromString(owner), 10n ** 18n);
      await cheat.startImpersonating(EthAddress.fromString(owner));
      const addRollup = await l1.writeContract({
        account: owner,
        address: registry,
        abi: REGISTRY_ABI,
        functionName: 'addRollup',
        args: [newRollup.toString() as Address],
      });
      expect((await l1.waitForTransactionReceipt({ hash: addRollup })).status).toBe('success');
      await cheat.stopImpersonating(EthAddress.fromString(owner));

      await runner.call('freeze', { portal: 'usdc' }, CALL_TIMEOUT);
      const capture = await runner.call('capture', { readFrom }, CALL_TIMEOUT);
      expect(capture.discovered).toEqual([{ id: 'frozen-notes', noteCount: 2, amount: String(AMOUNT) }]);
      if (readFrom === 'live-node') {
        expect(capture.frozenChain.url).toBe(start.nodeUrl);
      } else {
        expect(capture.frozenChain.url).not.toBe(start.nodeUrl);
        await expect(fetch(start.nodeUrl!, { signal: AbortSignal.timeout(5_000) })).rejects.toThrow();
        const freshWallet = await EmbeddedWallet.create(capture.frozenChain.url!, {
          ephemeral: true,
          pxe: { proverEnabled: false },
        });
        try {
          const account = await freshWallet.createSchnorrAccount(outsideSecret, outsideSalt, outsideSigningKey);
          expect(account.address.toString()).toBe(outsideOwner);
          const sender = seed.scenarios.find(scenario => scenario.id === 'outside-owner')!.sender!;
          await freshWallet.registerSender(AztecAddress.fromStringUnsafe(sender), 'source');
          const tokenAddress = AztecAddress.fromStringUnsafe(start.portals[0].l2Token);
          const instance = await createAztecNodeClient(capture.frozenChain.url!).getContract(tokenAddress);
          expect(instance).toBeDefined();
          await freshWallet.registerContract(instance!, OxideTokenContract.artifact);
          const token = OxideTokenContract.at(tokenAddress, freshWallet);
          expect((await token.methods.balance_of(account.address).simulate({ from: account.address })).result).toBe(
            AMOUNT,
          );
        } finally {
          await freshWallet.stop();
        }
      }
      const outsideRecovery = { id: 'outside-owner', recipient: withdrawalRecipient, relayerTip: '0' };
      await expect(
        runner.call('buildRecovery', { ...outsideRecovery, tipRecipient: withdrawalRecipient }, CALL_TIMEOUT),
      ).rejects.toThrow(/outside owner/);
      const pending = { portal: 'usdc', amount: String(AMOUNT), recipient: withdrawalRecipient.toLowerCase() };
      expect((await runner.call('detectWithdrawals', {}, CALL_TIMEOUT)).withdrawals).toEqual([
        expect.objectContaining({ ...pending, relayerTip: String(TIP), settled: false }),
      ]);

      const balanceOf = (account: string) =>
        l1.readContract({ address: underlying, abi: erc20Abi, functionName: 'balanceOf', args: [account as Address] });
      for (const id of RECOVERY_KINDS) {
        const recipient = id === 'withdrawal' ? withdrawalRecipient : EthAddress.random().toString();
        const tipRecipient = EthAddress.random().toString();
        const recovery = await runner.call(
          'buildRecovery',
          { id, recipient, relayerTip: String(TIP), tipRecipient },
          CALL_TIMEOUT,
        );
        expect(recovery).toMatchObject({ recovery: id, amount: String(AMOUNT), recipient: recipient.toLowerCase() });
        const portalBefore = await balanceOf(portal);
        for (const operation of recovery.operations) {
          expect(operation).toMatchObject({ target: portal, payoutToken: underlying });
          const hash = await l1.sendTransaction({ to: portal, data: operation.calldata as Hex });
          expect((await l1.waitForTransactionReceipt({ hash })).status).toBe('success');
        }
        const tips = TIP * BigInt(recovery.operations.length);
        expect(await balanceOf(recipient)).toBe(AMOUNT - tips);
        expect(await balanceOf(tipRecipient)).toBe(tips);
        expect(portalBefore - (await balanceOf(portal))).toBe(AMOUNT);
      }
      expect((await runner.call('detectWithdrawals', {}, CALL_TIMEOUT)).withdrawals).toEqual([
        expect.objectContaining({ ...pending, settled: true }),
      ]);

      await runner.shutdown(CALL_TIMEOUT);
    },
    TIMEOUT,
  );

  // The script stages the checkout as a source artifact, then runs `hello` with only the artifact's own tools. It
  // bundles the solc that forge installed for the source's L1 deploy in the test above.
  it(
    'stages the runner as an artifact that answers hello',
    () => {
      execFileSync(
        join(REPO_ROOT, 'migration/stage-source-artifact.sh'),
        ['--from-checkout', REPO_ROOT, join(homeDir, 'artifact')],
        { stdio: 'inherit' },
      );
    },
    TIMEOUT,
  );
});
