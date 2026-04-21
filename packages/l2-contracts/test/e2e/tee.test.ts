// End-to-end test: TEE-driven deposit -> breakfast -> claim -> withdraw ->
// afternoon -> evening against a live sandbox.
//
// Runs with lax `strictness.txNullifiersPresent` / `txNotesPresent` because
// the credited note's randomness is chosen by the L2 contract, so the
// TEE-computed `uniqueSiloedNoteHash` / nullifier won't equal the ones in
// the actual tx effect. The `OxideBinding` emission (driven from the TEE's
// own hashes that we pass into `claim`/`withdraw` as trailing args) is the
// part that's load-bearing here; evening's per-note / per-nullifier
// presence checks are downgraded to warnings.
//
// Expects a sandbox already running at the default endpoints:
//   aztec node @ http://localhost:8080
//   anvil      @ http://127.0.0.1:8545
// Start one in a separate terminal via `scripts/sandbox.sh`.

import { Socket } from 'node:net';

import { beforeAll, describe, expect, it } from 'vitest';

import { type AztecAddress } from '@aztec/aztec.js/addresses';
import { EthAddress } from '@aztec/foundation/eth-address';
import { Fr } from '@aztec/foundation/curves/bn254';
import { jsonStringify } from '@aztec/foundation/json-rpc';
import { createLogger } from '@aztec/aztec.js/log';
import { createAztecNodeClient } from '@aztec/aztec.js/node';
import { getInitialTestAccountsData } from '@aztec/accounts/testing';
import { EmbeddedWallet } from '@aztec/wallets/embedded';
import {
  createPublicClient,
  createWalletClient,
  decodeEventLog,
  defineChain,
  http,
  parseAbi,
  type Address,
  type Hex,
  type Log,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { computeL2ToL1MessageHash } from '@aztec/stdlib/hash';
import { computeL2ToL1MembershipWitness, type L2ToL1MembershipWitness } from '@aztec/stdlib/messaging';
import type { AztecNode } from '@aztec/stdlib/interfaces/client';

import {
  AztecNodeL2Client,
  LocalSigner,
  TEE,
  ViemL1Client,
  getWithdrawContentHash,
  type NotePreimage,
  type TeeConfig,
} from '@oxide/tee';

import { OxideBridgeContract } from '../../artifacts/OxideBridge.js';
import { computeStealthRecipientHash } from '../../scripts/lib/recipient_hash.js';

import mockErc20Json from '../../../l1-contracts/out/MockERC20.sol/MockERC20.json' with { type: 'json' };
import mockPredicateJson from '../../../l1-contracts/out/MockPredicate.sol/MockPredicate.json' with { type: 'json' };
import portalJson from '../../../l1-contracts/out/Portal.sol/Portal.json' with { type: 'json' };
import teeRegistryJson from '../../../l1-contracts/out/TeeRegistry.sol/TeeRegistry.json' with { type: 'json' };

const NODE_URL = process.env.AZTEC_NODE_URL ?? 'http://localhost:8080';
const L1_RPC_URL = process.env.L1_RPC_URL ?? 'http://127.0.0.1:8545';

const DEPLOYER_PK: Hex =
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

const portalAbi = portalJson.abi as readonly unknown[];
const mockErc20Abi = mockErc20Json.abi as readonly unknown[];
const mockPredicateAbi = mockPredicateJson.abi as readonly unknown[];
const teeRegistryAbi = teeRegistryJson.abi as readonly unknown[];

const portalBytecode = (portalJson.bytecode as { object: Hex }).object;
const mockErc20Bytecode = (mockErc20Json.bytecode as { object: Hex }).object;
const mockPredicateBytecode = (mockPredicateJson.bytecode as { object: Hex }).object;
const teeRegistryBytecode = (teeRegistryJson.bytecode as { object: Hex }).object;

const RATE = 0n;
const GLOBAL_LIMIT = 10n ** 27n;
const TX_LIMIT = 10n ** 27n;

const DEPOSIT_AMOUNT = 1_000n;
const NODE_RPC_TIMEOUT_MS = 5_000;

describe('TEE e2e: deposit -> breakfast -> claim -> withdraw -> afternoon -> evening', () => {
  const logger = createLogger('e2e:tee');
  const node = createAztecNodeClient(NODE_URL, {}, makeTimedJsonRpcFetch(NODE_RPC_TIMEOUT_MS, logger));

  beforeAll(async () => {
    logProgress(logger, `beforeAll starting node=${NODE_URL} l1=${L1_RPC_URL}`);
    await waitForTcpPort(NODE_URL, {
      logger,
      timeoutMs: 30_000,
      intervalMs: 1_000,
      connectTimeoutMs: 1_000,
    });
    const info = await waitForNodeReady(node, {
      logger,
      url: NODE_URL,
      timeoutMs: 120_000,
      intervalMs: 1_000,
      requestTimeoutMs: NODE_RPC_TIMEOUT_MS,
    });
    logProgress(
      logger,
      `beforeAll ready l1ChainId=${info.l1ChainId} rollupVersion=${info.rollupVersion}`,
    );
  }, 180_000);

  it('drives the full flow through the TEE with lax strictness', async () => {
    const { l1ChainId, rollupVersion } = await node.getNodeInfo();
    const { inboxAddress, outboxAddress } = await node.getL1ContractAddresses();
    const inboxAddr = inboxAddress.toString() as Address;
    const outboxAddr = outboxAddress.toString() as Address;

    const chain = l1ChainId === foundry.id
      ? foundry
      : defineChain({ ...foundry, id: l1ChainId, name: `local-${l1ChainId}` });

    const account = privateKeyToAccount(DEPLOYER_PK);
    const publicClient = createPublicClient({ chain, transport: http(L1_RPC_URL) });
    const walletClient = createWalletClient({ account, chain, transport: http(L1_RPC_URL) });

    // ---- L1 deploys ----
    const erc20Address = await deploy({
      walletClient,
      publicClient,
      abi: mockErc20Abi,
      bytecode: mockErc20Bytecode,
      args: [],
    });
    const predicateAddress = await deploy({
      walletClient,
      publicClient,
      abi: mockPredicateAbi,
      bytecode: mockPredicateBytecode,
      args: [true],
    });
    const teeRegistryAddress = await deploy({
      walletClient,
      publicClient,
      abi: teeRegistryAbi,
      bytecode: teeRegistryBytecode,
      args: [account.address],
    });
    const portalAddress = await deploy({
      walletClient,
      publicClient,
      abi: portalAbi,
      bytecode: portalBytecode,
      args: [
        account.address,
        predicateAddress,
        erc20Address,
        inboxAddr,
        outboxAddr,
        teeRegistryAddress,
        BigInt(rollupVersion),
        RATE,
        GLOBAL_LIMIT,
        TX_LIMIT,
      ],
    });

    // ---- L2 wallet + bridge deploy ----
    const [accountData] = await getInitialTestAccountsData();
    const wallet = await EmbeddedWallet.create(node, { ephemeral: true });
    const primary = await wallet.createSchnorrAccount(
      accountData.secret,
      accountData.salt,
      accountData.signingKey,
    );
    const recipient = primary.address;

    const portalEth = EthAddress.fromString(portalAddress);
    const bridge = (
      await OxideBridgeContract.deploy(wallet, recipient, portalEth).send({
        from: recipient,
      })
    ).contract;

    // ---- Initialize Portal with the L2 bridge ----
    const bridgeBytes32 = bridge.address.toField().toBuffer();
    const initHash = await walletClient.writeContract({
      address: portalAddress,
      abi: portalAbi,
      functionName: 'initialize',
      args: [`0x${bridgeBytes32.toString('hex')}`],
    });
    await publicClient.waitForTransactionReceipt({ hash: initHash });

    // ---- TEE setup ----
    const teeConfig: TeeConfig = {
      l2Bridge: bridge.address,
      tokenAddress: EthAddress.fromString(erc20Address),
      l1Portal: portalEth,
      l1ChainId: BigInt(l1ChainId),
      rollupVersion: BigInt(rollupVersion),
    };
    const l1Client = new ViemL1Client({
      publicClient,
      inboxAddress: inboxAddr,
      outboxAddress: outboxAddr,
      teeRegistryAddress,
      portalAddress,
      // Anvil's finalized tag doesn't advance past test-deployed contracts
      // on this sandbox, which would make the pinned registry read see no
      // bytecode. Use `latest` here; production callers keep the default.
      l1BlockTag: 'latest',
    });
    const tee = new TEE({
      signer: LocalSigner.random(),
      l1Client,
      l2Client: new AztecNodeL2Client({
        node: node as unknown as AztecNode,
        bridgeAddress: bridge.address,
      }),
      config: teeConfig,
      strictness: {
        txNullifiersPresent: false,
        txNotesPresent: false,
      },
      logger: (msg) => logProgress(logger, `[tee] ${msg}`),
    });
    logProgress(logger, `tee signer=${tee.ethAddress.toString()} bridge=${bridge.address.toString()}`);

    // Register the TEE's eth address with the on-L1 registry so `Portal.withdraw`
    // accepts its signature on the final digest.
    await publicClient.waitForTransactionReceipt({
      hash: await walletClient.writeContract({
        address: teeRegistryAddress,
        abi: teeRegistryAbi,
        functionName: 'addTee',
        args: [tee.ethAddress.toString() as Address],
      }),
    });

    // ---- Mint + approve + deposit ----
    await publicClient.waitForTransactionReceipt({
      hash: await walletClient.writeContract({
        address: erc20Address,
        abi: mockErc20Abi,
        functionName: 'mint',
        args: [account.address, DEPOSIT_AMOUNT],
      }),
    });
    await publicClient.waitForTransactionReceipt({
      hash: await walletClient.writeContract({
        address: erc20Address,
        abi: mockErc20Abi,
        functionName: 'approve',
        args: [portalAddress, DEPOSIT_AMOUNT],
      }),
    });

    const sharedSecret = Fr.random();
    const recipientHash = computeStealthRecipientHash(
      sharedSecret,
      recipient,
      portalEth,
      BigInt(l1ChainId),
    );
    const recipientHashHex = `0x${recipientHash.toBuffer().toString('hex')}` as Hex;

    const depositReceipt = await publicClient.waitForTransactionReceipt({
      hash: await walletClient.writeContract({
        address: portalAddress,
        abi: portalAbi,
        functionName: 'deposit',
        args: [recipientHashHex, DEPOSIT_AMOUNT, '0x'],
      }),
    });
    const { messageLeafIndex } = parseDepositEvent(depositReceipt.logs, portalAddress);
    logProgress(logger, `deposit emitted leafIndex=${messageLeafIndex}`);

    // Push L2 blocks so the rollup ingests the inbox checkpoint holding the
    // deposit. Needed before the `claim` tx can consume the L1->L2 message,
    // but not for breakfast itself - the inbox subtree is readable from L1
    // as soon as the deposit tx confirms.
    await mine2Blocks({ node, wallet, from: recipient, portal: portalEth, logger });

    // ---- breakfast ----
    // Reconstruct the L1 inbox subtree from `MessageSent` events pinned to the
    // same L1 snapshot model `breakfast` verifies against.
    const breakfastSnapshot = await l1Client.freezeFinalized();
    const inboxSiblingPath = await l1Client.getInboxSiblingPath(
      messageLeafIndex,
      breakfastSnapshot.number,
    );
    logProgress(logger, `inbox sibling path ready (length=${inboxSiblingPath.length})`);

    const noteRandomness = Fr.ZERO;
    const breakfast = await tee.breakfast({
      recipient,
      amount: DEPOSIT_AMOUNT,
      sharedSecret,
      noteRandomness,
      messageLeafIndex,
      inboxSiblingPath,
    });
    expect(breakfast.teeSig).toHaveLength(65);
    expect(breakfast.depositDigest).toHaveLength(32);
    logProgress(
      logger,
      `breakfast notesHash=${breakfast.notesHash.toString()} exitsHash=${breakfast.exitsHash.toString()}`,
    );

    // ---- claim on L2 with TEE hashes ----
    await bridge.methods
      .claim(
        recipient,
        DEPOSIT_AMOUNT,
        sharedSecret,
        new Fr(messageLeafIndex),
        breakfast.notesHash,
        breakfast.exitsHash,
      )
      .send({ from: recipient });

    const balance = await waitForPrivateBalance({
      bridge,
      owner: recipient,
      expectedBalance: DEPOSIT_AMOUNT,
      logger,
      timeoutMs: 30_000,
      intervalMs: 1_000,
    });
    expect(balance).toBe(DEPOSIT_AMOUNT);

    // ---- afternoon ----
    // Synthetic preimage - real randomness lives in the L2-credited note
    // which the TEE has no access to today (see note-randomness gap).
    const nskM = Fr.random();
    const syntheticNote: NotePreimage = {
      owner: recipient,
      amount: DEPOSIT_AMOUNT,
      randomness: Fr.random(),
    };
    const l1RecipientEth = EthAddress.fromString(account.address);
    const afternoon = await tee.afternoon({
      notesToExit: [syntheticNote],
      changeNote: null,
      nskM,
      l1Recipient: l1RecipientEth,
      exitAmount: DEPOSIT_AMOUNT,
    });
    expect(afternoon.teeSig).toHaveLength(65);
    logProgress(
      logger,
      `afternoon notesHash=${afternoon.notesHash.toString()} exitsHash=${afternoon.exitsHash.toString()}`,
    );

    // ---- withdraw on L2 with afternoon hashes ----
    const withdrawSend = await bridge.methods
      .withdraw(
        recipient,
        l1RecipientEth,
        DEPOSIT_AMOUNT,
        afternoon.notesHash,
        afternoon.exitsHash,
      )
      .send({ from: recipient });

    // Close the epoch holding the withdraw tx so the outbox can be proven.
    await mine2Blocks({ node, wallet, from: recipient, portal: portalEth, logger });

    // ---- wait for outbox proof + root ----
    const expectedContent = getWithdrawContentHash(l1RecipientEth, DEPOSIT_AMOUNT);
    const expectedMessageHash = computeL2ToL1MessageHash({
      l2Sender: bridge.address,
      l1Recipient: portalEth,
      content: expectedContent,
      rollupVersion: new Fr(BigInt(rollupVersion)),
      chainId: new Fr(BigInt(l1ChainId)),
    });

    const witness = await waitForMembershipWitness({
      node,
      message: expectedMessageHash,
      txHash: withdrawSend.receipt.txHash,
      logger,
      timeoutMs: 240_000,
      intervalMs: 2_000,
    });

    await waitForOutboxRoot({
      publicClient,
      outbox: outboxAddr,
      epoch: BigInt(witness.epochNumber),
      logger,
      timeoutMs: 240_000,
      intervalMs: 2_000,
    });

    // ---- evening ----
    // The TEE's `firstNullifier` hint must actually be in the withdraw tx's
    // nullifier set (it's the tx-level first nullifier that seeds note-hash
    // uniqueness). Read it back off the same effect the TEE will consume.
    const withdrawEffect = await tee.l2Client.getTxEffect(
      withdrawSend.receipt.txHash.hash,
    );
    const firstNullifier = withdrawEffect.nullifiers[0];
    if (firstNullifier === undefined) {
      throw new Error('withdraw tx effect has no nullifiers');
    }
    const evening = await tee.evening({
      l1Recipient: l1RecipientEth,
      exitAmount: DEPOSIT_AMOUNT,
      withdrawalDigest: afternoon.withdrawalDigest,
      initiationTeeSig: afternoon.teeSig,
      requiredNullifiers: afternoon.requiredNullifiers,
      validNotes: afternoon.validNotes,
      validNoteIndicesInTx: afternoon.validNotes.map(() => 0),
      firstNullifier,
      initiationL2BlockHash: afternoon.l2BlockHash,
      txHash: withdrawSend.receipt.txHash.hash,
      outboxEpochNumber: BigInt(witness.epochNumber),
      outboxLeafIndex: witness.leafIndex,
      outboxSiblingPath: witness.siblingPath.toBufferArray(),
    });

    expect(evening.epochNumber).toBe(BigInt(witness.epochNumber));
    expect(evening.leafIndex).toBe(witness.leafIndex);
    expect(evening.signature).toHaveLength(65);
    expect(evening.finalDigest).toHaveLength(32);
    logProgress(
      logger,
      `evening signed finalDigest=0x${evening.finalDigest.toString('hex')} l1Block=${evening.l1BlockNumber}`,
    );

    // ---- L1 Portal.withdraw with the TEE-signed final digest ----
    const l1RecipientBalanceBefore = (await publicClient.readContract({
      address: erc20Address,
      abi: mockErc20Abi,
      functionName: 'balanceOf',
      args: [account.address],
    })) as bigint;
    const portalBalanceBeforeWithdraw = (await publicClient.readContract({
      address: erc20Address,
      abi: mockErc20Abi,
      functionName: 'balanceOf',
      args: [portalAddress],
    })) as bigint;
    expect(portalBalanceBeforeWithdraw).toBe(DEPOSIT_AMOUNT);

    const siblingPathHex = witness.siblingPath
      .toFields()
      .map((field) => field.toString() as Hex);
    const withdrawalDigestHex = `0x${afternoon.withdrawalDigest.toString('hex')}` as Hex;
    const teeSignatureHex = `0x${evening.signature.toString('hex')}` as Hex;
    const withdrawArgs = [
      account.address,
      DEPOSIT_AMOUNT,
      evening.epochNumber,
      evening.leafIndex,
      siblingPathHex,
      evening.l1BlockNumber,
      withdrawalDigestHex,
      teeSignatureHex,
    ] as const;

    const withdrawHash = await walletClient.writeContract({
      address: portalAddress,
      abi: portalAbi,
      functionName: 'withdraw',
      args: withdrawArgs as unknown as readonly unknown[],
    });
    await publicClient.waitForTransactionReceipt({ hash: withdrawHash });

    const l1RecipientBalanceAfter = (await publicClient.readContract({
      address: erc20Address,
      abi: mockErc20Abi,
      functionName: 'balanceOf',
      args: [account.address],
    })) as bigint;
    expect(l1RecipientBalanceAfter - l1RecipientBalanceBefore).toBe(DEPOSIT_AMOUNT);

    // Value conservation: the deposit escrowed `DEPOSIT_AMOUNT` into the portal
    // and the withdraw moved exactly that out.
    const portalBalanceAfterWithdraw = (await publicClient.readContract({
      address: erc20Address,
      abi: mockErc20Abi,
      functionName: 'balanceOf',
      args: [portalAddress],
    })) as bigint;
    expect(portalBalanceAfterWithdraw).toBe(0n);

    // Replay guard: a second Portal.withdraw with the same inputs must revert on
    // the digest-level `$isWithdrawalSpent` check before hitting the outbox.
    let replayError: unknown;
    try {
      await walletClient.writeContract({
        address: portalAddress,
        abi: portalAbi,
        functionName: 'withdraw',
        args: withdrawArgs as unknown as readonly unknown[],
      });
    } catch (error) {
      replayError = error;
    }
    expect(replayError, 'replay Portal.withdraw should have reverted').toBeDefined();
  }, 900_000);
});

const outboxAbi = parseAbi([
  'function hasMessageBeenConsumedAtEpoch(uint256 epoch, uint256 leafId) view returns (bool)',
  'function getRootData(uint256 epoch) view returns (bytes32)',
]);

async function waitForOutboxRoot(params: {
  publicClient: ReturnType<typeof createPublicClient>;
  outbox: Address;
  epoch: bigint;
  logger: ReturnType<typeof createLogger>;
  timeoutMs: number;
  intervalMs: number;
}): Promise<void> {
  const deadline = Date.now() + params.timeoutMs;
  let attempt = 0;
  while (Date.now() < deadline) {
    attempt += 1;
    const root = (await params.publicClient.readContract({
      address: params.outbox,
      abi: outboxAbi,
      functionName: 'getRootData',
      args: [params.epoch],
    })) as Hex;
    if (root !== `0x${'0'.repeat(64)}`) {
      logProgress(params.logger, `outbox root probe ${attempt}: epoch=${params.epoch} root=${root}`);
      return;
    }
    logProgress(params.logger, `outbox root probe ${attempt}: epoch=${params.epoch} not inserted yet`);
    await sleep(params.intervalMs);
  }
  throw new Error(
    `outbox root for epoch ${params.epoch} not inserted on L1 within ${params.timeoutMs}ms`,
  );
}

async function waitForMembershipWitness(params: {
  node: ReturnType<typeof createAztecNodeClient>;
  message: Fr;
  txHash: Parameters<ReturnType<typeof createAztecNodeClient>['getTxEffect']>[0];
  logger: ReturnType<typeof createLogger>;
  timeoutMs: number;
  intervalMs: number;
}): Promise<L2ToL1MembershipWitness> {
  const deadline = Date.now() + params.timeoutMs;
  let attempt = 0;
  let lastError: unknown;

  while (Date.now() < deadline) {
    attempt += 1;
    try {
      const witness = await computeL2ToL1MembershipWitness(
        params.node,
        params.message,
        params.txHash,
      );
      if (witness) {
        logProgress(
          params.logger,
          `membership witness probe ${attempt}: proven epoch=${witness.epochNumber} leafIndex=${witness.leafIndex}`,
        );
        return witness;
      }
      logProgress(params.logger, `membership witness probe ${attempt}: not proven yet`);
    } catch (error) {
      lastError = error;
      logProgress(params.logger, `membership witness probe ${attempt}: ${formatError(error)}`);
    }
    await sleep(params.intervalMs);
  }

  throw new Error([
    `membership witness for message ${params.message.toString()} not available within ${params.timeoutMs}ms.`,
    lastError === undefined ? '' : `Last error: ${formatError(lastError)}`,
  ].join(' '));
}

async function mine2Blocks(params: {
  node: ReturnType<typeof createAztecNodeClient>;
  wallet: EmbeddedWallet;
  from: AztecAddress;
  portal: EthAddress;
  logger: ReturnType<typeof createLogger>;
}): Promise<void> {
  const startBlock = await params.node.getBlockNumber();
  logProgress(params.logger, `mining 2 L2 blocks from currentBlock=${startBlock}`);

  await OxideBridgeContract.deploy(params.wallet, params.from, params.portal).send({
    from: params.from,
    contractAddressSalt: Fr.random(),
  });
  await OxideBridgeContract.deploy(params.wallet, params.from, params.portal).send({
    from: params.from,
    contractAddressSalt: Fr.random(),
  });
  const after = await params.node.getBlockNumber();
  logProgress(params.logger, `mined 2 blocks currentBlock=${after}`);
}

async function waitForPrivateBalance(params: {
  bridge: OxideBridgeContract;
  owner: AztecAddress;
  expectedBalance: bigint;
  logger: ReturnType<typeof createLogger>;
  timeoutMs: number;
  intervalMs: number;
}): Promise<bigint> {
  const deadline = Date.now() + params.timeoutMs;
  let attempt = 0;
  let lastBalance: bigint | undefined;
  let lastError: unknown;

  while (Date.now() < deadline) {
    attempt += 1;
    try {
      const result = await params.bridge.methods
        .balance_of_private(params.owner)
        .simulate({ from: params.owner });
      const balance = result.result as bigint;
      lastBalance = balance;
      logProgress(
        params.logger,
        `private balance probe ${attempt}: owner=${params.owner.toString()} balance=${balance}`,
      );
      if (balance === params.expectedBalance) {
        return balance;
      }
    } catch (error) {
      lastError = error;
      logProgress(params.logger, `private balance probe ${attempt}: ${formatError(error)}`);
    }
    await sleep(params.intervalMs);
  }

  throw new Error([
    `private balance for ${params.owner.toString()} did not reach ${params.expectedBalance}`,
    `within ${params.timeoutMs}ms.`,
    lastBalance === undefined ? 'No successful balance reads.' : `Last observed balance: ${lastBalance}.`,
    lastError === undefined ? '' : `Last error: ${formatError(lastError)}`,
  ].join(' '));
}

async function deploy(params: {
  walletClient: ReturnType<typeof createWalletClient>;
  publicClient: ReturnType<typeof createPublicClient>;
  abi: readonly unknown[];
  bytecode: Hex;
  args: readonly unknown[];
}): Promise<Address> {
  const txHash = await params.walletClient.deployContract({
    abi: params.abi as any,
    bytecode: params.bytecode,
    args: params.args as any,
  } as any);
  const receipt = await params.publicClient.waitForTransactionReceipt({ hash: txHash });
  if (!receipt.contractAddress) {
    throw new Error(`deploy tx ${txHash} returned no contractAddress`);
  }
  return receipt.contractAddress;
}

function parseDepositEvent(logs: Log[], portalAddress: Address): {
  messageKey: Hex;
  messageLeafIndex: bigint;
} {
  const depositEventAbi = parseAbi([
    'event Deposit(bytes32 indexed recipientHash, uint256 amount, bytes32 key, uint256 index)',
  ]);
  for (const log of logs) {
    if (log.address.toLowerCase() !== portalAddress.toLowerCase()) continue;
    try {
      const decoded = decodeEventLog({ abi: depositEventAbi, data: log.data, topics: log.topics });
      if (decoded.eventName === 'Deposit') {
        return {
          messageKey: decoded.args.key as Hex,
          messageLeafIndex: decoded.args.index as bigint,
        };
      }
    } catch {
      // not the Deposit event
    }
  }
  throw new Error('Deposit event not found in tx receipt');
}

async function waitForNodeReady(
  node: ReturnType<typeof createAztecNodeClient>,
  opts: {
    logger: ReturnType<typeof createLogger>;
    url: string;
    timeoutMs: number;
    intervalMs: number;
    requestTimeoutMs: number;
  },
): Promise<{ l1ChainId: number; rollupVersion: number }> {
  const deadline = Date.now() + opts.timeoutMs;
  let lastError: unknown;
  let attempt = 0;

  while (Date.now() < deadline) {
    attempt += 1;
    try {
      logProgress(opts.logger, `node readiness probe ${attempt}: calling node.getNodeInfo()`);
      const info = await node.getNodeInfo();
      return { l1ChainId: info.l1ChainId, rollupVersion: info.rollupVersion };
    } catch (error) {
      lastError = error;
      logProgress(opts.logger, `node readiness probe ${attempt}: ${formatError(error)}`);
      await new Promise((resolve) => setTimeout(resolve, opts.intervalMs));
    }
  }

  throw new Error([
    `aztec node at ${opts.url} did not answer getNodeInfo() within ${opts.timeoutMs}ms.`,
    `Last error: ${formatError(lastError)}`,
  ].join(' '));
}

function formatError(error: unknown): string {
  if (error instanceof AggregateError) {
    const nested = error.errors.map(formatError).join(' | ');
    return nested ? `${error.message}: ${nested}` : error.message;
  }
  if (error instanceof Error) {
    const cause = 'cause' in error ? (error as Error & { cause?: unknown }).cause : undefined;
    if (cause !== undefined) {
      return `${error.message}; cause=${formatError(cause)}`;
    }
    return error.stack ?? error.message;
  }
  return String(error);
}

function logProgress(logger: ReturnType<typeof createLogger>, message: string): void {
  const line = `[e2e:tee ${new Date().toISOString()}] ${message}`;
  console.error(line);
  logger.info(message);
}

async function waitForTcpPort(
  url: string,
  opts: {
    logger: ReturnType<typeof createLogger>;
    timeoutMs: number;
    intervalMs: number;
    connectTimeoutMs: number;
  },
): Promise<void> {
  const target = new URL(url);
  const host = target.hostname;
  const port = Number(target.port || (target.protocol === 'https:' ? '443' : '80'));
  const deadline = Date.now() + opts.timeoutMs;
  let lastError: unknown;
  let attempt = 0;

  while (Date.now() < deadline) {
    attempt += 1;
    try {
      await connectTcp(host, port, opts.connectTimeoutMs);
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, opts.intervalMs));
    }
  }

  throw new Error(
    `nothing accepted TCP connections on ${host}:${port} within ${opts.timeoutMs}ms. Last error: ${formatError(lastError)}`,
  );
}

function connectTcp(host: string, port: number, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = new Socket();
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      callback();
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(resolve));
    socket.once('timeout', () => finish(() => reject(new Error(`connect timed out after ${timeoutMs}ms`))));
    socket.once('error', (error) => finish(() => reject(error)));
    socket.connect(port, host);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeTimedJsonRpcFetch(
  requestTimeoutMs: number,
  logger: ReturnType<typeof createLogger>,
) {
  return async (
    host: string,
    body: unknown,
    extraHeaders: Record<string, string> = {},
  ): Promise<{ response: unknown; headers: { get: (header: string) => string | null } }> => {
    const serializedBody = jsonStringify(body);
    let response: Response;
    try {
      response = await fetch(host, {
        method: 'POST',
        body: serializedBody,
        headers: { 'content-type': 'application/json', ...extraHeaders },
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
    } catch (error) {
      throw new Error(`request to ${host} failed after ${requestTimeoutMs}ms: ${formatError(error)}`);
    }

    const responseText = await response.text();
    let responseJson: unknown;
    try {
      responseJson = JSON.parse(responseText);
    } catch {
      throw new Error(`request to ${host} returned non-JSON response: ${responseText.slice(0, 240)}`);
    }
    if (!response.ok) {
      throw new Error(
        `request to ${host} returned HTTP ${response.status} ${response.statusText}: ${responseText.slice(0, 240)}`,
      );
    }
    return { response: responseJson, headers: response.headers };
  };
}
