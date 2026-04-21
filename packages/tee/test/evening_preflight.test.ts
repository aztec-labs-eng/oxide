import { describe, expect, it } from "vitest";

import { Fr } from "@aztec/foundation/curves/bn254";
import { EthAddress } from "@aztec/foundation/eth-address";
import { AztecAddress } from "@aztec/stdlib/aztec-address";
import { computeL2ToL1MessageHash } from "@aztec/stdlib/hash";

import {
  buildWithdrawalInitDigest,
  computeUniqueFromSiloedNoteHash,
  getWithdrawContentHash,
  hashBufferList,
  hashFrList,
  LocalSigner,
  TEE,
  type TeeConfig,
} from "../src/index.js";
import {
  InMemoryL1Client,
  InMemoryL2Client,
} from "../src/testing/index.js";

const fr = (value: number | bigint) => new Fr(BigInt(value));

describe("TEE.evening withdrawal-spent preflight", () => {
  it("refuses to sign when the Portal already spent the withdrawal digest", async () => {
    const config: TeeConfig = {
      l2Bridge: AztecAddress.fromNumber(0xb41d6e),
      tokenAddress: EthAddress.fromNumber(0xa11ce),
      l1Portal: EthAddress.fromNumber(0xb0b),
      l1ChainId: 31337n,
      rollupVersion: 1n,
    };
    const signer = LocalSigner.random();
    const l1Client = new InMemoryL1Client({
      number: 100n,
      hash: Buffer.alloc(32, 0x55),
    });
    const l2Client = new InMemoryL2Client(fr(0x0a));
    const tee = new TEE({ signer, l1Client, l2Client, config });
    l1Client.registerTee(signer.ethAddress.toBuffer());

    const l1Recipient = EthAddress.fromNumber(0xbeef);
    const exitAmount = 60n;
    const outboxEpochNumber = 7n;
    const outboxLeafIndex = 13n;
    const firstNullifier = fr(0xfade);
    const requiredNullifiers = [fr(0x1111)];
    const validNotes = [fr(0x2222)];
    const validNoteIndicesInTx = [3];
    const txHash = fr(0x7777);
    const exitContent = getWithdrawContentHash(l1Recipient, exitAmount);
    const messageHash = computeL2ToL1MessageHash({
      l2Sender: config.l2Bridge,
      l1Recipient: config.l1Portal,
      content: exitContent,
      rollupVersion: new Fr(config.rollupVersion),
      chainId: new Fr(config.l1ChainId),
    }).toBuffer();

    l1Client.registerOutboxEpoch(outboxEpochNumber, 4, [
      { messageHash, leafIndex: outboxLeafIndex },
    ]);
    const withdrawalDigest = buildWithdrawalInitDigest({
      l2BlockHash: l2Client.blockHash,
      requiredNullifiers,
      validNotes,
      validExits: [messageHash],
      config,
    });
    const uniqueNote = await computeUniqueFromSiloedNoteHash(
      validNotes[0]!,
      firstNullifier,
      validNoteIndicesInTx[0]!,
    );
    l2Client.registerTxEffect(txHash, {
      blockHash: l2Client.blockHash,
      nullifiers: [firstNullifier, ...requiredNullifiers],
      notes: [uniqueNote],
      oxideBindings: [
        {
          notesHash: hashFrList(validNotes),
          exitsHash: hashBufferList([messageHash]),
        },
      ],
    });
    l1Client.registerSpentWithdrawal(withdrawalDigest);

    await expect(
      tee.evening({
        l1Recipient,
        exitAmount,
        withdrawalDigest,
        initiationTeeSig: signer.sign(withdrawalDigest),
        requiredNullifiers,
        validNotes,
        validNoteIndicesInTx,
        firstNullifier,
        initiationL2BlockHash: l2Client.blockHash,
        txHash,
        outboxEpochNumber,
        outboxLeafIndex,
        outboxSiblingPath: l1Client.getOutboxSiblingPath(
          outboxEpochNumber,
          outboxLeafIndex,
        ),
      }),
    ).rejects.toThrow(/already spent on Portal/);
  });
});
