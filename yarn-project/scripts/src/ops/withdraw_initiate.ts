import { loadContractArtifact, type NoirCompiledContract } from '@aztec/aztec.js/abi';
import { EthAddress } from '@aztec/aztec.js/addresses';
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
  const l1RecipientStr = process.argv[3];
  const amountStr = process.argv[4];
  if (!fromAlias || !l1RecipientStr || !amountStr) {
    throw new Error('Usage: yarn workspace @oxide/scripts ops:withdraw-initiate <from-alias> <l1-recipient> <amount>');
  }
  const l1Recipient = EthAddress.fromString(l1RecipientStr);
  const amount = BigInt(amountStr);

  const ctx = await setupContext({ aliases: [fromAlias], tee: true });
  const from = ctx.accounts[fromAlias];
  const teeSigner = ctx.teeSigner!;
  const tokenAddr = env.l2TokenAddress();

  const tokenInstance = await ctx.node.getContract(tokenAddr);
  if (!tokenInstance) {
    throw new Error(`L2 token instance not registered at ${tokenAddr.toString()}`);
  }
  const tokenArtifact = loadContractArtifact(assertedTokenJson as NoirCompiledContract);
  await ctx.wallet.registerContract(tokenInstance, tokenArtifact);
  const token = Contract.at(tokenAddr, tokenArtifact, ctx.wallet);

  console.log(`Initiating withdraw of ${amount} from ${fromAlias} → L1 ${l1Recipient.toString()}`);

  const resetCall = token.methods.reset_note_index();

  const seedCapsule = buildSeedCapsule(tokenAddr);
  const withdrawSimCall = token.methods
    .withdraw(from.address, l1Recipient, amount)
    .with({ capsules: [seedCapsule] });
  const simPayload = await new BatchCall(ctx.wallet, [resetCall, withdrawSimCall]).request({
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

  const tokenOperation = await buildTokenOperation(ctx.node, anchorBlockHeader, collected, spendMetadata, {
    deposits: [],
    exits: [{ l1Recipient, amount }],
  });

  const initiation = await teeSigner.signTokenOperation(tokenOperation, false);

  const signatureCapsules = await Promise.all(
    tokenOperation.createdNotes.map(async (note, i) => {
      const slot = await poseidon2Hash([NOTE_SIGNATURE_CAPSULE_SLOT, note.randomness]);
      const sig = initiation.signatures[i];
      return new Capsule(tokenAddr, slot, [sig.sLo, sig.sHi, sig.eLo, sig.eHi]);
    }),
  );
  const teeNotesCapsule = buildTeeNotesCapsule(tokenAddr, initiation.teeNotes);
  const requiredNullifiersCapsule = buildTeeRequiredNullifiersCapsule(tokenAddr, initiation.requiredNullifiers);
  const metadataCapsule = buildTeeMetadataCapsule(
    tokenAddr,
    new TEEMetadata(teeSigner.publicKey.x, teeSigner.publicKey.y, await tokenOperation.anchorBlockHeader.hash()),
  );
  const exitMessageHashesCapsule = buildTeeExitMessageHashesCapsule(tokenAddr, initiation.exitMessageHashes);

  const strictModeCapsule = buildStrictModeCapsule(tokenAddr);
  const withdrawCall = token.methods
    .withdraw(from.address, l1Recipient, amount)
    .with({ capsules: [seedCapsule, strictModeCapsule, ...signatureCapsules] });
  const publishDaCall = token.methods
    .publish_da()
    .with({ capsules: [teeNotesCapsule, requiredNullifiersCapsule, metadataCapsule, exitMessageHashesCapsule] });

  const { receipt } = await new BatchCall(ctx.wallet, [resetCall, withdrawCall, publishDaCall]).send({
    from: from.address,
    fee: { paymentMethod: ctx.paymentMethod },
  });
  console.log(`  burn tx: ${receipt.txHash.toString()} (block ${receipt.blockNumber})`);

  const blob = Buffer.from(
    JSON.stringify({
      burnTxHash: receipt.txHash.toString(),
      l1Recipient: l1Recipient.toString(),
      amount: amount.toString(),
      anchorBlockHash: (await tokenOperation.anchorBlockHeader.hash()).toString(),
      exitSignature: {
        sLo: initiation.exitSignatures[0].sLo.toString(),
        sHi: initiation.exitSignatures[0].sHi.toString(),
        eLo: initiation.exitSignatures[0].eLo.toString(),
        eHi: initiation.exitSignatures[0].eHi.toString(),
      },
    }),
  ).toString('base64');

  console.log('');
  console.log('Once the burn epoch is proven on L1 (testnet: minutes to hours), finalize with:');
  console.log('');
  console.log(`  yarn workspace @oxide/scripts ops:withdraw-finalize ${fromAlias} ${blob}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
