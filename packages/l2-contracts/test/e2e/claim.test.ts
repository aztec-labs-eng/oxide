// End-to-end test: L1<->L2 *bridge plumbing*. There is NO real TEE in this
// test. We instantiate a `LocalSigner`, register it on `TeeRegistry`, and
// sign a synthetic 32-byte `withdrawalDigest` (`Buffer.alloc(32, 1)`) solely
// to satisfy `Portal.withdraw`'s ECDSA + registry + replay guards. No
// breakfast / afternoon / evening runs here, no tx-effect / OxideBinding /
// outbox-message-hash reconstruction is tied to TEE-signed inputs - the
// signer is a registered puppet and the "attestation" is a hard-coded
// byte pattern.
//
// What this test actually exercises:
//   - L1 `Portal.deposit` -> inbox subtree -> L2 `OxideBridge.claim`
//     credits a private balance, and a second claim of the same message
//     is rejected by the L1->L2 message nullifier.
//   - L2 `OxideBridge.withdraw` writes an L2->L1 message, the sequencer
//     proves it into the outbox root, the PXE's membership witness
//     verifies, and `Portal.withdraw` accepts a registered signer's sig
//     over a well-formed final-digest preimage (covers ECDSA recovery,
//     `TeeRegistry.isRegisteredTee`, outbox inclusion, EIP-2935 L1
//     blockhash lookup, and the `$isWithdrawalSpent` replay guard).
//
// The real three-phase TEE flow (breakfast/afternoon/evening producing a
// meaningful `withdrawalDigest`) is covered by `tee.test.ts`. Keeping the
// two tests split prevents regressions in the Portal / outbox wiring from
// being masked by the TEE test's lax strictness toggles.
//
// Expects a sandbox already running at the default endpoints:
//   aztec node @ http://localhost:8080
//   anvil      @ http://127.0.0.1:8545
// Start one in a separate terminal via `scripts/sandbox.sh`. Each test run
// deploys fresh L1 and L2 contracts so state is isolated, but reuses the
// pre-funded initial test account as the L2 wallet (cuts the warm-up cost).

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
import {
  computeL2ToL1MembershipWitness,
  getL2ToL1MessageLeafId,
  type L2ToL1MembershipWitness,
} from '@aztec/stdlib/messaging';

import { buildWithdrawalFinalDigest, LocalSigner } from '@oxide/tee';

import { OxideBridgeContract } from '../../artifacts/OxideBridge.js';
import {
  computeStealthRecipientHash,
  computeWithdrawContentHash,
} from '../../scripts/lib/recipient_hash.js';

import mockErc20Json from '../../../l1-contracts/out/MockERC20.sol/MockERC20.json' with { type: 'json' };
import mockPredicateJson from '../../../l1-contracts/out/MockPredicate.sol/MockPredicate.json' with { type: 'json' };
import portalJson from '../../../l1-contracts/out/Portal.sol/Portal.json' with { type: 'json' };
import teeRegistryJson from '../../../l1-contracts/out/TeeRegistry.sol/TeeRegistry.json' with { type: 'json' };

const NODE_URL = process.env.AZTEC_NODE_URL ?? 'http://localhost:8080';
const L1_RPC_URL = process.env.L1_RPC_URL ?? 'http://127.0.0.1:8545';

// Default anvil account #0 - the same key `aztec start --sandbox` funds and
// uses for its own L1 deployments. Matches `foundry` chain used by the PXE.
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

// Caps disabled - we don't exercise them in this test, so the numbers here
// just need to be >= the deposit amount. Phase 1 has its own unit tests for
// rate limiting.
const RATE = 0n;
const GLOBAL_LIMIT = 10n ** 27n;
const TX_LIMIT = 10n ** 27n;

const DEPOSIT_AMOUNT = 1_000n;
const NODE_RPC_TIMEOUT_MS = 5_000;

describe('L1 deposit -> L2 claim', () => {
  const logger = createLogger('e2e:claim');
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

  it('credits a private balance after the Portal.deposit message is consumed', async () => {
    const { l1ChainId, rollupVersion } = await node.getNodeInfo();
    logProgress(logger, `node l1ChainId=${l1ChainId} rollupVersion=${rollupVersion}`);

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
    logProgress(logger, 'deploying L1 contracts (MockERC20, MockPredicate, Portal)');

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

    logProgress(
      logger,
      `deployed erc20=${erc20Address} predicate=${predicateAddress} teeRegistry=${teeRegistryAddress} portal=${portalAddress}`,
    );

    // STUB "TEE" - NOT a real TEE. This is a plain secp256k1 keypair we
    // register on `TeeRegistry` purely so that `Portal.withdraw`'s ECDSA
    // recovery + registry check can pass. No breakfast/afternoon/evening
    // attestation runs here; the signer will just blind-sign whatever
    // final-digest preimage we hand it below. The real three-phase TEE is
    // exercised in `tee.test.ts`.
    const stubTeeSigner = LocalSigner.random();
    await publicClient.waitForTransactionReceipt({
      hash: await walletClient.writeContract({
        address: teeRegistryAddress,
        abi: teeRegistryAbi,
        functionName: 'addTee',
        args: [stubTeeSigner.ethAddress.toString() as Address],
      }),
    });

    // ---- L2 wallet + bridge deploy ----
    const [accountData] = await getInitialTestAccountsData();
    const wallet = await EmbeddedWallet.create(node, { ephemeral: true });
    logProgress(logger, `registering predeployed sandbox account=${accountData.address.toString()}`);
    let primary;
    try {
      primary = await wallet.createSchnorrAccount(
        accountData.secret,
        accountData.salt,
        accountData.signingKey,
      );
    } catch (error) {
      logProgress(logger, `createSchnorrAccount failed: ${formatError(error)}`);
      throw error;
    }
    const recipient = primary.address;
    logProgress(logger, `using l2 recipient=${recipient.toString()}`);

    const portalEth = EthAddress.fromString(portalAddress);
    const deployResult = await OxideBridgeContract
      .deploy(wallet, recipient, portalEth)
      .send({ from: recipient });
    const bridge = deployResult.contract;
    logProgress(logger, `deployed bridge=${bridge.address.toString()}`);

    // ---- Initialize Portal with the L2 bridge ----
    const bridgeBytes32 = bridge.address.toField().toBuffer();
    const initHash = await walletClient.writeContract({
      address: portalAddress,
      abi: portalAbi,
      functionName: 'initialize',
      args: [`0x${bridgeBytes32.toString('hex')}`],
    });
    await publicClient.waitForTransactionReceipt({ hash: initHash });

    // Sanity check: the Portal exposes its stored l2Bridge, so fail loudly
    // if the address we just wrote did not round-trip.
    const storedBridge = (await publicClient.readContract({
      address: portalAddress,
      abi: portalAbi,
      functionName: '$l2Bridge',
    })) as Hex;
    expect(storedBridge.toLowerCase()).toBe(`0x${bridgeBytes32.toString('hex')}`.toLowerCase());

    // ---- Mint + approve ----
    const mintHash = await walletClient.writeContract({
      address: erc20Address,
      abi: mockErc20Abi,
      functionName: 'mint',
      args: [account.address, DEPOSIT_AMOUNT],
    });
    await publicClient.waitForTransactionReceipt({ hash: mintHash });

    const approveHash = await walletClient.writeContract({
      address: erc20Address,
      abi: mockErc20Abi,
      functionName: 'approve',
      args: [portalAddress, DEPOSIT_AMOUNT],
    });
    await publicClient.waitForTransactionReceipt({ hash: approveHash });

    // ---- deposit on L1 ----
    const sharedSecret = Fr.random();
    const recipientHash = computeStealthRecipientHash(
      sharedSecret,
      recipient,
      portalEth,
      BigInt(l1ChainId),
    );
    const recipientHashHex = `0x${recipientHash.toBuffer().toString('hex')}` as Hex;

    logProgress(logger, `depositing ${DEPOSIT_AMOUNT} with recipientHash=${recipientHashHex}`);
    const depositHash = await walletClient.writeContract({
      address: portalAddress,
      abi: portalAbi,
      functionName: 'deposit',
      args: [recipientHashHex, DEPOSIT_AMOUNT, '0x'],
    });
    const depositReceipt = await publicClient.waitForTransactionReceipt({ hash: depositHash });

    const { messageLeafIndex, messageKey } = parseDepositEvent(depositReceipt.logs, portalAddress);
    logProgress(logger, `deposit emitted key=${messageKey} leafIndex=${messageLeafIndex}`);
    await mine2Blocks({
      node,
      wallet,
      from: recipient,
      portal: portalEth,
      logger,
    });

    // ---- claim on L2 ----
    logProgress(logger, `claiming on L2 with leafIndex=${messageLeafIndex}`);
    await bridge.methods
      .claim(recipient, DEPOSIT_AMOUNT, sharedSecret, new Fr(messageLeafIndex), Fr.ZERO, Fr.ZERO)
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

    // Replay guard: re-submitting the same claim must fail. `consume_l1_to_l2_message`
    // emits a nullifier keyed on (contract, message_hash, secret); a second call produces
    // the same nullifier and the kernel rejects it. The balance must still read
    // DEPOSIT_AMOUNT, not 2x.
    logProgress(logger, 'attempting replay of the same claim - expecting revert');
    let replayError: unknown;
    try {
      await bridge.methods
        .claim(recipient, DEPOSIT_AMOUNT, sharedSecret, new Fr(messageLeafIndex), Fr.ZERO, Fr.ZERO)
        .send({ from: recipient });
    } catch (error) {
      replayError = error;
      logProgress(logger, `replay rejected as expected: ${formatError(error)}`);
    }
    expect(replayError, 'replay claim should have reverted').toBeDefined();

    const balanceAfterReplay = (
      await bridge.methods.balance_of_private(recipient).simulate({ from: recipient })
    ).result as bigint;
    expect(balanceAfterReplay).toBe(DEPOSIT_AMOUNT);

    // ---- withdraw on L2 ----
    // The portal already holds `DEPOSIT_AMOUNT` from the earlier `Portal.deposit` call,
    // so no extra funding step is needed here. After `Portal.withdraw` we assert the
    // portal balance drops back to zero - keeping the test honest about conservation
    // of value across the full deposit -> claim -> withdraw -> L1 claim chain.
    logProgress(logger, `withdrawing ${DEPOSIT_AMOUNT} to l1Recipient=${account.address}`);
    const portalBalanceBeforeWithdraw = (await publicClient.readContract({
      address: erc20Address,
      abi: mockErc20Abi,
      functionName: 'balanceOf',
      args: [portalAddress],
    })) as bigint;
    expect(portalBalanceBeforeWithdraw).toBe(DEPOSIT_AMOUNT);

    const l1RecipientEth = EthAddress.fromString(account.address);
    const l1RecipientBalanceBefore = (await publicClient.readContract({
      address: erc20Address,
      abi: mockErc20Abi,
      functionName: 'balanceOf',
      args: [account.address],
    })) as bigint;

    const withdrawSend = await bridge.methods
      .withdraw(recipient, l1RecipientEth, DEPOSIT_AMOUNT, Fr.ZERO, Fr.ZERO)
      .send({ from: recipient });

    const balanceAfterWithdraw = (
      await bridge.methods.balance_of_private(recipient).simulate({ from: recipient })
    ).result as bigint;
    expect(balanceAfterWithdraw).toBe(0n);

    const expectedContent = computeWithdrawContentHash(l1RecipientEth, DEPOSIT_AMOUNT);
    const expectedMessageHash = computeL2ToL1MessageHash({
      l2Sender: bridge.address,
      l1Recipient: portalEth,
      content: expectedContent,
      rollupVersion: new Fr(BigInt(rollupVersion)),
      chainId: new Fr(BigInt(l1ChainId)),
    });

    const txEffect = await node.getTxEffect(withdrawSend.receipt.txHash);
    if (!txEffect) {
      throw new Error(`no tx effect found for withdraw tx ${withdrawSend.receipt.txHash.toString()}`);
    }
    const emittedMessages = txEffect.data.l2ToL1Msgs.map((msg) => msg.toString());
    logProgress(
      logger,
      `withdraw emitted ${emittedMessages.length} l2ToL1Msgs: [${emittedMessages.join(', ')}]`,
    );
    expect(emittedMessages).toContain(expectedMessageHash.toString());

    // Push the epoch forward so the proof (and outbox insertion) doesn't wait
    // for the natural ~72s block cadence. Without this the test idles for a
    // full block interval before the epoch that contains the withdraw tx can
    // close and be proven.
    await mine2Blocks({
      node,
      wallet,
      from: recipient,
      portal: portalEth,
      logger,
    });

    // ---- claim on L1 ----
    // Waits for the epoch that contains the withdraw tx to be proven so that
    // `computeL2ToL1MembershipWitness` can resolve the sibling path + epoch number.
    // Before proof submission the call returns `undefined`, so we poll until a
    // witness is available.
    const witness = await waitForMembershipWitness({
      node,
      message: expectedMessageHash,
      txHash: withdrawSend.receipt.txHash,
      logger,
      timeoutMs: 240_000,
      intervalMs: 2_000,
    });
    const epochNumber = BigInt(witness.epochNumber);
    const leafIndex = witness.leafIndex;
    const siblingPath = witness.siblingPath.toFields().map((field) => field.toString() as Hex);
    const leafId = getL2ToL1MessageLeafId({ leafIndex, siblingPath: witness.siblingPath });
    logProgress(
      logger,
      `witness epoch=${epochNumber} leafIndex=${leafIndex} pathLen=${siblingPath.length} leafId=${leafId}`,
    );

    await waitForOutboxRoot({
      publicClient,
      outbox: outboxAddr,
      epoch: epochNumber,
      logger,
      timeoutMs: 240_000,
      intervalMs: 2_000,
    });

    const consumedBefore = (await publicClient.readContract({
      address: outboxAddr,
      abi: outboxAbi,
      functionName: 'hasMessageBeenConsumedAtEpoch',
      args: [epochNumber, leafId],
    })) as boolean;
    expect(consumedBefore).toBe(false);

    // STUB ATTESTATION. `withdrawalDigest` is a hard-coded byte pattern
    // (`Buffer.alloc(32, 1)`), NOT a real afternoon init digest. Portal
    // only treats it as an opaque 32-byte replay key + commitment inside
    // the final preimage, so a constant works for exercising the on-L1
    // guards. `l1BlockNumber` has to be recent enough that the EIP-2935
    // history contract still holds its hash; the current anvil tip minus
    // one satisfies that and sidesteps any edge case at block=0.
    const stubL1BlockNumber = (await publicClient.getBlockNumber()) - 1n;
    const stubL1Block = await publicClient.getBlock({ blockNumber: stubL1BlockNumber });
    const stubWithdrawalDigest = Buffer.alloc(32, 1);
    const stubFinalDigest = buildWithdrawalFinalDigest({
      withdrawalDigest: stubWithdrawalDigest,
      l1BlockNumber: stubL1BlockNumber,
      l1BlockHash: Buffer.from(stubL1Block.hash.slice(2), 'hex'),
      messageHash: expectedMessageHash.toBuffer(),
      epochNumber,
      leafIndex,
      config: {
        l2Bridge: bridge.address,
        tokenAddress: EthAddress.fromString(erc20Address),
        l1Portal: portalEth,
        l1ChainId: BigInt(l1ChainId),
        rollupVersion: BigInt(rollupVersion),
      },
    });
    // Blind-sign the stub preimage. A real TEE would only sign after
    // running evening's tx-effect/outbox/registry checks - none of which
    // happen here.
    const stubTeeSignature = stubTeeSigner.sign(stubFinalDigest);

    const withdrawL1Hash = await walletClient.writeContract({
      address: portalAddress,
      abi: portalAbi,
      functionName: 'withdraw',
      args: [
        account.address,
        DEPOSIT_AMOUNT,
        epochNumber,
        leafIndex,
        siblingPath,
        stubL1BlockNumber,
        `0x${stubWithdrawalDigest.toString('hex')}` as Hex,
        `0x${stubTeeSignature.toString('hex')}` as Hex,
      ],
    });
    await publicClient.waitForTransactionReceipt({ hash: withdrawL1Hash });

    const l1RecipientBalanceAfter = (await publicClient.readContract({
      address: erc20Address,
      abi: mockErc20Abi,
      functionName: 'balanceOf',
      args: [account.address],
    })) as bigint;
    expect(l1RecipientBalanceAfter - l1RecipientBalanceBefore).toBe(DEPOSIT_AMOUNT);

    // Value conservation: the deposit escrowed `DEPOSIT_AMOUNT` into the portal and the
    // withdraw moved exactly that out. The portal must be empty - otherwise the withdraw
    // path drained the wrong inventory or the deposit never funded the portal.
    const portalBalanceAfterWithdraw = (await publicClient.readContract({
      address: erc20Address,
      abi: mockErc20Abi,
      functionName: 'balanceOf',
      args: [portalAddress],
    })) as bigint;
    expect(portalBalanceAfterWithdraw).toBe(0n);

    const consumedAfter = (await publicClient.readContract({
      address: outboxAddr,
      abi: outboxAbi,
      functionName: 'hasMessageBeenConsumedAtEpoch',
      args: [epochNumber, leafId],
    })) as boolean;
    expect(consumedAfter).toBe(true);
  }, 600_000);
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
  // The node can produce a membership witness for an epoch before the rollup has
  // inserted that epoch's root on L1. Without this wait, `Portal.withdraw` reverts
  // with `Outbox__NothingToConsumeAtEpoch(epoch)`.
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
  const afterFirstBlock = await params.node.getBlockNumber();
  logProgress(params.logger, `mined block 1 currentBlock=${afterFirstBlock}`);

  await OxideBridgeContract.deploy(params.wallet, params.from, params.portal).send({
    from: params.from,
    contractAddressSalt: Fr.random(),
  });
  const afterSecondBlock = await params.node.getBlockNumber();
  logProgress(params.logger, `mined block 2 currentBlock=${afterSecondBlock}`);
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
  // The event signature is stable across Phase 1 / 2 - see Portal.sol.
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
      // Not the Deposit event; keep scanning.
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
      logProgress(
        opts.logger,
        `node readiness probe ${attempt}: calling node.getNodeInfo() with ${opts.requestTimeoutMs}ms timeout`,
      );
      const info = await node.getNodeInfo();
      logProgress(
        opts.logger,
        `node readiness probe ${attempt}: success l1ChainId=${info.l1ChainId} rollupVersion=${info.rollupVersion}`,
      );
      return { l1ChainId: info.l1ChainId, rollupVersion: info.rollupVersion };
    } catch (error) {
      lastError = error;
      logProgress(opts.logger, `node readiness probe ${attempt}: ${formatError(error)}`);
      await new Promise((resolve) => setTimeout(resolve, opts.intervalMs));
    }
  }

  throw new Error([
    `aztec node at ${opts.url} did not answer getNodeInfo() within ${opts.timeoutMs}ms.`,
    'Start the local network in a separate terminal via ./scripts/sandbox.sh and',
    `verify something is listening on ${new URL(opts.url).host} before running this test.`,
    `Per-request timeout was ${opts.requestTimeoutMs}ms.`,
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
  const line = `[e2e:claim ${new Date().toISOString()}] ${message}`;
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
      logProgress(opts.logger, `tcp probe ${attempt}: connecting to ${host}:${port}`);
      await connectTcp(host, port, opts.connectTimeoutMs);
      logProgress(opts.logger, `tcp probe ${attempt}: connected to ${host}:${port}`);
      return;
    } catch (error) {
      lastError = error;
      logProgress(opts.logger, `tcp probe ${attempt}: ${formatError(error)}`);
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
    const requestSummary = summarizeRpcRequest(body, serializedBody.length);
    if (requestSummary) {
      logProgress(logger, requestSummary);
    }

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
      throw new Error(`request to ${host} returned non-JSON response: ${truncate(responseText, 240)}`);
    }

    const responseSummary = summarizeRpcResponse(body, responseJson);
    if (responseSummary) {
      logProgress(logger, responseSummary);
    }

    if (!response.ok) {
      throw new Error(
        `request to ${host} returned HTTP ${response.status} ${response.statusText}: ${truncate(responseText, 240)}`,
      );
    }

    return { response: responseJson, headers: response.headers };
  };
}

function truncate(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }
  return `${value.slice(0, maxLength)}...`;
}

function summarizeRpcRequest(body: unknown, serializedLength: number): string | undefined {
  const requests = getJsonRpcMessages(body);
  const sendTx = requests.find((request) => request.method === 'node_sendTx');
  if (!sendTx) {
    return undefined;
  }
  const [tx] = Array.isArray(sendTx.params) ? sendTx.params : [];
  return [
    `rpc node_sendTx request bytes=${serializedLength}`,
    summarizeTxParam(tx),
  ].join(' ');
}

function summarizeRpcResponse(body: unknown, response: unknown): string | undefined {
  const requests = getJsonRpcMessages(body);
  if (!requests.some((request) => request.method === 'node_sendTx')) {
    return undefined;
  }

  const responses = getJsonRpcMessages(response);
  const errorResponse = responses.find((item) => isRecord(item.error));
  if (!errorResponse || !isRecord(errorResponse.error)) {
    return 'rpc node_sendTx response ok';
  }

  const message = typeof errorResponse.error.message === 'string'
    ? errorResponse.error.message
    : truncate(jsonStringify(errorResponse.error), 240);
  const data = errorResponse.error.data === undefined
    ? undefined
    : truncate(jsonStringify(errorResponse.error.data), 240);
  return data
    ? `rpc node_sendTx response error message=${message} data=${data}`
    : `rpc node_sendTx response error message=${message}`;
}

function summarizeTxParam(tx: unknown): string {
  if (!isRecord(tx)) {
    return `tx=${summarizeValue(tx)}`;
  }

  return [
    `txKeys=${Object.keys(tx).join(',')}`,
    `data=${summarizeValue(tx.data)}`,
    `chonkProof=${summarizeValue(tx.chonkProof)}`,
    `contractClassLogFields=${summarizeCollection(tx.contractClassLogFields)}`,
    `publicFunctionCalldata=${summarizeCollection(tx.publicFunctionCalldata)}`,
  ].join(' ');
}

function summarizeCollection(value: unknown): string {
  if (Array.isArray(value)) {
    return `array(len=${value.length})`;
  }
  return summarizeValue(value);
}

function summarizeValue(value: unknown): string {
  if (typeof value === 'string') {
    return `string(len=${value.length},prefix=${truncate(value, 16)})`;
  }
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  if (Buffer.isBuffer(value)) {
    return `Buffer(bytes=${value.length})`;
  }
  if (Array.isArray(value)) {
    return `array(len=${value.length})`;
  }
  if (isBufferJson(value)) {
    return `BufferJson(bytes=${value.data.length})`;
  }
  if (isRecord(value)) {
    return `object(keys=${Object.keys(value).join(',')})`;
  }
  return String(value);
}

function getJsonRpcMessages(value: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(value)) {
    return value.filter(isRecord);
  }
  return isRecord(value) ? [value] : [];
}

function isBufferJson(value: unknown): value is { type: 'Buffer'; data: number[] } {
  return isRecord(value)
    && value.type === 'Buffer'
    && Array.isArray(value.data)
    && value.data.every((item) => typeof item === 'number');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
