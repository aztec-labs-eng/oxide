import { loadContractArtifact, type NoirCompiledContract } from '@aztec/aztec.js/abi';
import { BatchCall, Contract } from '@aztec/aztec.js/contracts';
import { poseidon2Hash } from '@aztec/foundation/crypto/poseidon';
import { Capsule } from '@aztec/stdlib/tx';
import {
  buildTokenOperation,
  collectTokenEffects,
} from '@oxide/tee/token_operations_collector.js';
import { TEEMetadata } from '@oxide/tee/types.js';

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
import { buildSpendMetadataFor } from '../lib/spend_metadata.js';

async function main() {
  const fromAlias = process.argv[2];
  const toAlias = process.argv[3];
  const amountStr = process.argv[4];
  if (!fromAlias || !toAlias || !amountStr) {
    throw new Error('Usage: yarn workspace @oxide/scripts ops:transfer <from-alias> <to-alias> <amount>');
  }
  const amount = BigInt(amountStr);

  const ctx = await setupContext({ aliases: [fromAlias, toAlias], tee: true });
  const from = ctx.accounts[fromAlias];
  const to = ctx.accounts[toAlias];
  const teeSigner = ctx.teeSigner!;
  const bridgeAddr = env.l2BridgeAddress();

  const bridgeInstance = await ctx.node.getContract(bridgeAddr);
  if (!bridgeInstance) {
    throw new Error(`L2 bridge instance not registered at ${bridgeAddr.toString()}`);
  }
  const bridgeArtifact = loadContractArtifact(assertedTokenJson as NoirCompiledContract);
  await ctx.wallet.registerContract(bridgeInstance, bridgeArtifact);
  const bridge = Contract.at(bridgeAddr, bridgeArtifact, ctx.wallet);

  console.log(`Transferring ${amount} from ${fromAlias} → ${toAlias}`);
  const seedCapsule = buildSeedCapsule(bridgeAddr);
  const transferPayload = await bridge.methods
    .transfer(from.address, to.address, amount)
    .with({ capsules: [seedCapsule] })
    .request({ fee: { paymentMethod: ctx.paymentMethod } });
  const simulation = await simulateWithRealAccount(ctx.wallet, transferPayload, {
    from: from.address,
    paymentMethod: ctx.paymentMethod,
  });

  const collected = collectTokenEffects(bridgeAddr, simulation.offchainEffects);
  const spendMetadata = await Promise.all(
    collected.nullifiedNotes.map(n => buildSpendMetadataFor(fromAlias, n.creationTxHash)),
  );

  const tokenOperation = await buildTokenOperation(
    ctx.node,
    await getSyncedBlockHeader(ctx.wallet),
    collected,
    spendMetadata,
  );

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

  const transferCall = bridge.methods
    .transfer(from.address, to.address, amount)
    .with({ capsules: [seedCapsule, ...signatureCapsules] });
  const publishDaCall = bridge.methods
    .publish_da()
    .with({ capsules: [teeNotesCapsule, requiredNullifiersCapsule, metadataCapsule, exitMessageHashesCapsule] });

  const { receipt } = await new BatchCall(ctx.wallet, [transferCall, publishDaCall]).send({
    from: from.address,
    fee: { paymentMethod: ctx.paymentMethod },
  });
  console.log(`  transfer tx: ${receipt.txHash.toString()} (block ${receipt.blockNumber})`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
