import { type NoirCompiledContract, loadContractArtifact } from '@aztec/aztec.js/abi';
import { Contract } from '@aztec/aztec.js/contracts';
import { waitForL1ToL2MessageReady } from '@aztec/aztec.js/messaging';
import { TestERC20Abi } from '@aztec/l1-artifacts';

import { TEEPortalContract } from '@oxide/l1-contracts/tee_portal.js';
import * as l1Ops from '@oxide/oxide-client/l1_operations.js';
import * as l2Ops from '@oxide/oxide-client/l2_operations.js';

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
  const portal = new TEEPortalContract(l1Client, portalAddr);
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

  console.log(`Depositing ${amount} on L1 to ${account.address}`);
  const {
    receipt: depositReceipt,
    txHash: depositTxHash,
    sharedSecret,
    event: depositEvent,
  } = await l1Ops.deposit(portal, { recipient: account.address, amount }, { waitForReceipt: true });
  console.log(`  deposit tx: ${depositTxHash} (block ${depositReceipt!.blockNumber})`);

  if (!depositEvent) {
    throw new Error('Could not locate Deposit event in L1 receipt.');
  }
  const { leafIndex: messageLeafIndex, messageKey } = depositEvent;
  console.log(`  Deposit event: leafIndex=${messageLeafIndex} messageKey=${messageKey.toString()}`);

  // ── Stage 2: wait for L1→L2 message to be consumable on L2 ───────────
  console.log('Waiting for L1→L2 message to become consumable...');
  await waitForL1ToL2MessageReady(ctx.node, messageKey, { timeoutSeconds: 30 * 60 });
  console.log('  ready.');

  // ── Stage 3: L2 claim ────────────────────────────────────────────────
  console.log('Claiming on L2 (sponsored fee, real proof)...');

  const { receipt } = await l2Ops.submit(
    { wallet: ctx.wallet, node: ctx.node, paymentMethod: ctx.paymentMethod },
    account.address,
    [
      {
        contract: l2Token,
        signer: teeSigner,
        operations: [
          {
            kind: 'claim',
            recipient: account.address,
            amount,
            sharedSecret,
            messageLeafIndex,
            messageKey,
          },
        ],
        // claim-only batch has no nullifications to resolve.
      },
    ],
  );
  console.log(`  claim tx: ${receipt.txHash.toString()} (block ${receipt.blockNumber})`);
  console.log(`Done. ${alias} now holds ${amount} on L2.`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
