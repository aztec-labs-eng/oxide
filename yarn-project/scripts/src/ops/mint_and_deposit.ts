import { loadContractArtifact, type NoirCompiledContract } from '@aztec/aztec.js/abi';
import { EthAddress } from '@aztec/aztec.js/addresses';
import { BatchCall, Contract } from '@aztec/aztec.js/contracts';
import { Fr } from '@aztec/aztec.js/fields';
import { TestERC20Abi } from '@aztec/l1-artifacts';
import { poseidon2Hash } from '@aztec/foundation/crypto/poseidon';
import { waitForL1ToL2MessageReady } from '@aztec/aztec.js/messaging';
import { Capsule } from '@aztec/stdlib/tx';
import { computeStealthRecipientHash } from '@oxide/tee/oxide/content_hash.js';
import {
  buildTokenOperation,
  collectTokenEffects,
} from '@oxide/tee/token_operations_collector.js';
import { TEEMetadata } from '@oxide/tee/types.js';

import { type Hex, decodeEventLog } from 'viem';

import TEEPortalArtifact from '../../../../l1-contracts/out/TEEPortal.sol/TEEPortal.json' with { type: 'json' };
import assertedTokenJson from '../../../../noir-projects/asserted_token_contract/target/asserted_token_contract-AssertedTokenContract.json' with { type: 'json' };

import {
  NOTE_SIGNATURE_CAPSULE_SLOT,
  buildSeedCapsule,
  buildTeeExitMessageHashesCapsule,
  buildTeeMetadataCapsule,
  buildTeeNotesCapsule,
  buildTeeRequiredNullifiersCapsule,
} from '../lib/capsules.js';
import * as env from '../lib/env.js';
import { getSyncedBlockHeader, setupContext } from '../lib/setup.js';
import { simulateWithRealAccount } from '../lib/simulate_real_account.js';

async function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function main() {
  const alias = process.argv[2];
  const amountStr = process.argv[3];
  if (!alias || !amountStr) {
    throw new Error('Usage: yarn workspace @oxide/scripts mint-and-deposit <alias> <amount>');
  }
  const amount = BigInt(amountStr);

  const ctx = await setupContext({ aliases: [alias], l1: true, tee: true });
  const account = ctx.accounts[alias];
  const teeSigner = ctx.teeSigner!;
  const l1Client = ctx.l1Client;
  const portalAddr = env.portalAddress();
  const tokenAddr = env.tokenAddress();
  const bridgeAddr = env.l2BridgeAddress();

  // Register the L2 bridge contract with PXE so we can simulate against it.
  const bridgeInstance = await ctx.node.getContract(bridgeAddr);
  if (!bridgeInstance) {
    throw new Error(`L2 bridge instance not registered at ${bridgeAddr.toString()}`);
  }
  const bridgeArtifact = loadContractArtifact(assertedTokenJson as NoirCompiledContract);
  await ctx.wallet.registerContract(bridgeInstance, bridgeArtifact);
  const bridge = Contract.at(bridgeAddr, bridgeArtifact, ctx.wallet);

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

  let messageKey: Fr | undefined;
  let messageLeafIndex: bigint | undefined;
  for (const log of depositReceipt.logs) {
    if (log.address.toLowerCase() !== portalAddr.toLowerCase()) continue;
    try {
      const decoded = decodeEventLog({ abi: TEEPortalArtifact.abi, data: log.data, topics: log.topics });
      if (decoded.eventName === 'Deposit') {
        const args = decoded.args as unknown as { index: bigint; key: Hex };
        messageLeafIndex = args.index;
        messageKey = Fr.fromHexString(args.key);
        break;
      }
    } catch {
      // not our event
    }
  }
  if (messageKey === undefined || messageLeafIndex === undefined) {
    throw new Error('Could not locate Deposit event in L1 receipt.');
  }
  console.log(`  Deposit event: leafIndex=${messageLeafIndex} messageKey=${messageKey.toString()}`);

  // ── Stage 2: wait for L1→L2 message to be consumable on L2 ───────────
  console.log('Waiting for L1→L2 message to become consumable...');
  await waitForL1ToL2MessageReady(ctx.node, messageKey, { timeoutSeconds: 30 * 60 });
  console.log('  ready.');

  // ── Stage 3: L2 claim ────────────────────────────────────────────────
  console.log('Claiming on L2 (sponsored fee, real proof)...');
  const seedCapsule = buildSeedCapsule(bridgeAddr);
  const claimPayload = await bridge.methods
    .claim(account.address, amount, sharedSecret, new Fr(messageLeafIndex))
    .with({ capsules: [seedCapsule] })
    .request({ fee: { paymentMethod: ctx.paymentMethod } });
  const simulation = await simulateWithRealAccount(ctx.wallet, claimPayload, {
    from: account.address,
    paymentMethod: ctx.paymentMethod,
  });

  const collected = collectTokenEffects(bridgeAddr, simulation.offchainEffects);
  const anchorBlockHeader = await getSyncedBlockHeader(ctx.wallet);
  const anchorBlockHash = await anchorBlockHeader.hash();
  const depositWitness = await ctx.node.getL1ToL2MessageMembershipWitness(anchorBlockHash, messageKey);
  if (!depositWitness) {
    throw new Error(`No L1→L2 membership witness for ${messageKey.toString()}.`);
  }
  const [witnessLeafIndex, siblingPath] = depositWitness;
  if (witnessLeafIndex !== messageLeafIndex) {
    throw new Error(`Witness leafIndex ${witnessLeafIndex} ≠ event leafIndex ${messageLeafIndex}.`);
  }

  const tokenOperation = await buildTokenOperation(ctx.node, anchorBlockHeader, collected, [], {
    deposits: [
      {
        recipient: account.address,
        amount,
        sharedSecret,
        messageLeafIndex,
        siblingPath: siblingPath.toTuple(),
      },
    ],
    exits: [],
  });

  const { signatures, requiredNullifiers, teeNotes, exitMessageHashes } = await teeSigner.signTokenOperation(
    tokenOperation,
    false,
  );

  const signatureCapsules = await Promise.all(
    tokenOperation.createdNotes.map(async (note, i) => {
      const slot = await poseidon2Hash([NOTE_SIGNATURE_CAPSULE_SLOT, note.randomness]);
      const sig = signatures[i];
      return new Capsule(bridgeAddr, slot, [sig.sLo, sig.sHi, sig.eLo, sig.eHi]);
    }),
  );

  const teeNotesCapsule = buildTeeNotesCapsule(bridgeAddr, teeNotes);
  const requiredNullifiersCapsule = buildTeeRequiredNullifiersCapsule(bridgeAddr, requiredNullifiers);
  const metadataCapsule = buildTeeMetadataCapsule(
    bridgeAddr,
    new TEEMetadata(teeSigner.publicKey.x, teeSigner.publicKey.y, await tokenOperation.anchorBlockHeader.hash()),
  );
  const exitMessageHashesCapsule = buildTeeExitMessageHashesCapsule(bridgeAddr, exitMessageHashes);

  const claimCall = bridge.methods
    .claim(account.address, amount, sharedSecret, new Fr(messageLeafIndex))
    .with({ capsules: [seedCapsule, ...signatureCapsules] });
  const publishDaCall = bridge.methods
    .publish_da()
    .with({ capsules: [teeNotesCapsule, requiredNullifiersCapsule, metadataCapsule, exitMessageHashesCapsule] });

  const { receipt } = await new BatchCall(ctx.wallet, [claimCall, publishDaCall]).send({
    from: account.address,
    fee: { paymentMethod: ctx.paymentMethod },
  });
  console.log(`  claim tx: ${receipt.txHash.toString()} (block ${receipt.blockNumber})`);
  console.log(`Done. ${alias} now holds ${amount} on L2.`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
