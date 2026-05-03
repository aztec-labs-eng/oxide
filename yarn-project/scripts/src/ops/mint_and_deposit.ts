import { type NoirCompiledContract, loadContractArtifact } from '@aztec/aztec.js/abi';
import { EthAddress } from '@aztec/aztec.js/addresses';
import { Contract } from '@aztec/aztec.js/contracts';
import { Fr } from '@aztec/aztec.js/fields';
import { waitForL1ToL2MessageReady } from '@aztec/aztec.js/messaging';
import { TestERC20Abi } from '@aztec/l1-artifacts';

import * as ops from '@oxide/oxide-client/operations.js';
import { computeStealthRecipientHash } from '@oxide/tee/oxide/content_hash.js';

import { type Abi, type Hex, parseEventLogs } from 'viem';

import TEEPortalArtifact from '../../../../l1-contracts/out/TEEPortal.sol/TEEPortal.json' with { type: 'json' };
import assertedTokenJson from '../../../../noir-projects/asserted_token_contract/target/asserted_token_contract-AssertedTokenContract.json' with { type: 'json' };
import * as env from '../lib/env.js';
import { setupContext } from '../lib/setup.js';

async function main() {
  const alias = process.argv[2];
  const amountStr = process.argv[3];
  if (!alias || !amountStr) {
    throw new Error('Usage: yarn workspace @oxide/scripts ops:mint-and-deposit <alias> <amount>');
  }
  const amount = BigInt(amountStr);

  const ctx = await setupContext({ aliases: [alias], l1: true, tee: true });
  const account = ctx.accounts[alias];
  const teeSigner = ctx.teeSigner!;
  const l1Client = ctx.l1Client;
  const portalAddr = env.portalAddress();
  const tokenAddr = env.tokenAddress();
  const l2TokenAddress = env.l2TokenAddress();

  // Register the L2 token contract with PXE so we can simulate against it.
  const l2TokenInstance = await ctx.node.getContract(l2TokenAddress);
  if (!l2TokenInstance) {
    throw new Error(`L2 token instance not registered at ${l2TokenAddress.toString()}`);
  }
  const l2TokenArtifact = loadContractArtifact(assertedTokenJson as NoirCompiledContract);
  await ctx.wallet.registerContract(l2TokenInstance, l2TokenArtifact);
  const l2Token = Contract.at(l2TokenAddress, l2TokenArtifact, ctx.wallet);

  // ── Stage 1: L1 mint + approve + deposit ─────────────────────────────
  console.log(`Minting ${amount} TST to ${l1Client.account.address}`);
  await l1Client.waitForTransactionReceipt({
    hash: await l1Client.writeContract({
      address: tokenAddr,
      abi: TestERC20Abi,
      functionName: 'mint',
      args: [l1Client.account.address, amount],
    }),
  });

  console.log(`Approving portal ${portalAddr}`);
  await l1Client.waitForTransactionReceipt({
    hash: await l1Client.writeContract({
      address: tokenAddr,
      abi: TestERC20Abi,
      functionName: 'approve',
      args: [portalAddr, amount],
    }),
  });

  const sharedSecret = Fr.random();
  const recipientHash = await computeStealthRecipientHash(
    sharedSecret,
    account.address,
    EthAddress.fromString(portalAddr),
    BigInt(ctx.info.l1ChainId),
  );

  console.log(`Depositing ${amount} on L1 to recipient hash ${recipientHash.toString()}`);
  const depositTxHash = await l1Client.writeContract({
    address: portalAddr,
    abi: TEEPortalArtifact.abi,
    functionName: 'deposit',
    args: [`0x${recipientHash.toBuffer().toString('hex')}` as Hex, amount, '0x'],
  });
  const depositReceipt = await l1Client.waitForTransactionReceipt({ hash: depositTxHash });
  console.log(`  deposit tx: ${depositTxHash} (block ${depositReceipt.blockNumber})`);

  const depositEvent = parseEventLogs({
    abi: TEEPortalArtifact.abi as Abi,
    logs: depositReceipt.logs,
    eventName: 'Deposit',
  }).find(e => e.address.toLowerCase() === portalAddr.toLowerCase());
  if (!depositEvent) {
    throw new Error('Could not locate Deposit event in L1 receipt.');
  }
  const { index: messageLeafIndex, key: messageKeyHex } = depositEvent.args as unknown as {
    index: bigint;
    key: Hex;
  };
  const messageKey = Fr.fromHexString(messageKeyHex);
  console.log(`  Deposit event: leafIndex=${messageLeafIndex} messageKey=${messageKey.toString()}`);

  // ── Stage 2: wait for L1→L2 message to be consumable on L2 ───────────
  console.log('Waiting for L1→L2 message to become consumable...');
  await waitForL1ToL2MessageReady(ctx.node, messageKey, { timeoutSeconds: 30 * 60 });
  console.log('  ready.');

  // ── Stage 3: L2 claim ────────────────────────────────────────────────
  console.log('Claiming on L2 (sponsored fee, real proof)...');

  const { receipt } = await ops.deposit(
    { wallet: ctx.wallet, node: ctx.node, signer: teeSigner, contract: l2Token, paymentMethod: ctx.paymentMethod },
    account.address,
    amount,
    sharedSecret,
    messageLeafIndex,
    messageKey,
  );
  console.log(`  claim tx: ${receipt.txHash.toString()} (block ${receipt.blockNumber})`);
  console.log(`Done. ${alias} now holds ${amount} on L2.`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
