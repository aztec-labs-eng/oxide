import { loadContractArtifact, type NoirCompiledContract } from '@aztec/aztec.js/abi';
import { BatchCall, Contract, extractOffchainOutput, toSimulateOptions } from '@aztec/aztec.js/contracts';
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
  buildStrictModeCapsule,
  buildTeeExitMessageHashesCapsule,
  buildTeeMetadataCapsule,
  buildTeeNotesCapsule,
  buildTeeRequiredNullifiersCapsule,
} from '../lib/capsules.js';
import * as env from '../lib/env.js';
import { setupContext } from '../lib/setup.js';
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
  const tokenAddr = env.l2TokenAddress();

  const tokenInstance = await ctx.node.getContract(tokenAddr);
  if (!tokenInstance) {
    throw new Error(`L2 token instance not registered at ${tokenAddr.toString()}`);
  }
  const tokenArtifact = loadContractArtifact(assertedTokenJson as NoirCompiledContract);
  await ctx.wallet.registerContract(tokenInstance, tokenArtifact);
  const token = Contract.at(tokenAddr, tokenArtifact, ctx.wallet);

  console.log(`Transferring ${amount} from ${fromAlias} → ${toAlias}`);

  const resetCall = token.methods.reset_note_index();

  const seedCapsule = buildSeedCapsule(tokenAddr);
  const transferSimCall = token.methods
    .transfer(from.address, to.address, amount)
    .with({ capsules: [seedCapsule] });
  const simPayload = await new BatchCall(ctx.wallet, [resetCall, transferSimCall]).request({
    fee: { paymentMethod: ctx.paymentMethod },
  });
  const simResult = await ctx.wallet.simulateTx(
    simPayload,
    toSimulateOptions({ from: from.address, fee: { paymentMethod: ctx.paymentMethod } }),
  );
  const anchorBlockHeader = simResult.publicInputs.constants.anchorBlockHeader;
  const { offchainEffects } = extractOffchainOutput(
    simResult.offchainEffects,
    anchorBlockHeader.globalVariables.timestamp,
  );

  const collected = collectTokenEffects(tokenAddr, offchainEffects);
  const spendMetadata = await Promise.all(
    collected.nullifiedNotes.map(n => buildSpendMetadataFor(fromAlias, n.creationTxHash)),
  );

  const tokenOperation = await buildTokenOperation(ctx.node, anchorBlockHeader, collected, spendMetadata);

  const { signatures, requiredNullifiers, teeNotes, exitMessageHashes } = await teeSigner.signTokenOperation(
    tokenOperation,
    false,
  );

  const signatureCapsules = await Promise.all(
    tokenOperation.createdNotes.map(async (note, i) => {
      const slot = await poseidon2Hash([NOTE_SIGNATURE_CAPSULE_SLOT, note.randomness]);
      const sig = signatures[i];
      return new Capsule(tokenAddr, slot, [sig.sLo, sig.sHi, sig.eLo, sig.eHi]);
    }),
  );
  const teeNotesCapsule = buildTeeNotesCapsule(tokenAddr, teeNotes);
  const requiredNullifiersCapsule = buildTeeRequiredNullifiersCapsule(tokenAddr, requiredNullifiers);
  const metadataCapsule = buildTeeMetadataCapsule(
    tokenAddr,
    new TEEMetadata(teeSigner.publicKey.x, teeSigner.publicKey.y, await tokenOperation.anchorBlockHeader.hash()),
  );
  const exitMessageHashesCapsule = buildTeeExitMessageHashesCapsule(tokenAddr, exitMessageHashes);

  const strictModeCapsule = buildStrictModeCapsule(tokenAddr);
  const transferCall = token.methods
    .transfer(from.address, to.address, amount)
    .with({ capsules: [seedCapsule, strictModeCapsule, ...signatureCapsules] });
  const publishDaCall = token.methods
    .publish_da()
    .with({ capsules: [teeNotesCapsule, requiredNullifiersCapsule, metadataCapsule, exitMessageHashesCapsule] });

  const { receipt } = await new BatchCall(ctx.wallet, [resetCall, transferCall, publishDaCall]).send({
    from: from.address,
    fee: { paymentMethod: ctx.paymentMethod },
  });
  console.log(`  transfer tx: ${receipt.txHash.toString()} (block ${receipt.blockNumber})`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
