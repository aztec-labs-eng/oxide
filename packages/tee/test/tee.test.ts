import { describe, expect, it } from "vitest";
import { Buffer32 } from "@aztec/foundation/buffer";
import { Fr } from "@aztec/foundation/curves/bn254";
import { EthAddress } from "@aztec/foundation/eth-address";
import { Signature } from "@aztec/foundation/eth-signature";
import { recoverAddress } from "@aztec/foundation/crypto/secp256k1-signer";
import { AztecAddress } from "@aztec/stdlib/aztec-address";
import {
  computeL2ToL1MessageHash,
  computeSecretHash,
} from "@aztec/stdlib/hash";
import { L1Actor, L1ToL2Message, L2Actor } from "@aztec/stdlib/messaging";
import {
  buildDepositDigest,
  buildWithdrawalFinalDigest,
  buildWithdrawalInitDigest,
  computeUniqueFromSiloedNoteHash,
  CONSTANT_SECRET,
  computeRootFromSiblingPath,
  computeStealthRecipientHash,
  getClaimContentHash,
  getWithdrawContentHash,
  INBOX_TREE_HEIGHT,
  LocalSigner,
  MerkleTree,
  SIGNATURE_BYTES,
  TEE,
  type AfternoonInput,
  type AfternoonOutput,
  type BreakfastInput,
  type EveningInput,
  type L2TxEffect,
  type NotePreimage,
  type TeeConfig,
} from "../src/index.js";
import {
  InMemoryL1Client,
  InMemoryL2Client,
} from "../src/testing/index.js";
import type { L1Client, L1Snapshot } from "../src/index.js";

const fr = (n: number | bigint) => new Fr(BigInt(n));

const sampleConfig = (): TeeConfig => ({
  l2Bridge: AztecAddress.fromNumber(0xb41d6e),
  tokenAddress: EthAddress.fromNumber(0xa11ce),
  l1Portal: EthAddress.fromNumber(0xb0b),
  l1ChainId: 31337n,
  rollupVersion: 1n,
});

const sampleDepositDigestInput = () => ({
  l2BlockHash: fr(0x0a),
  requiredNullifiers: [fr(0x11), fr(0x12)],
  validNotes: [fr(0x21)],
  config: sampleConfig(),
});

const sampleWithdrawalInitDigestInput = () => ({
  l2BlockHash: fr(0x0a),
  requiredNullifiers: [fr(0x11)],
  validNotes: [fr(0x22)],
  validExits: [Buffer.alloc(32, 0x33)],
  config: sampleConfig(),
});

const sampleWithdrawalFinalDigestInput = () => ({
  withdrawalDigest: Buffer.alloc(32, 0x44),
  l1BlockNumber: 100n,
  l1BlockHash: Buffer.alloc(32, 0x55),
  messageHash: Buffer.alloc(32, 0x66),
  epochNumber: 7n,
  leafIndex: 13n,
  config: sampleConfig(),
});

const RECIPIENT = AztecAddress.fromNumber(0xa11ce);
const SHARED_SECRET = fr(0xcafe);
const DEPOSIT_AMOUNT = 100n;
const EXIT_L1_RECIPIENT = EthAddress.fromNumber(0xbeef);
const EXIT_AMOUNT = 60n;
const INBOX_LEAF_INDEX = 7n;
const OUTBOX_EPOCH = 7n;
const OUTBOX_LEAF_INDEX = 13n;
const OUTBOX_TREE_HEIGHT = 4;
const FINALIZED_BLOCK_NUMBER = 100n;
const FINALIZED_BLOCK_HASH = Buffer.alloc(32, 0x55);
const BREAKFAST_L2_BLOCK_HASH = fr(0x0a);
const AFTERNOON_L2_BLOCK_HASH = fr(0x0b);

const breakfastInputFor = (fixture: Fixture, overrides: Partial<BreakfastInput> = {}): BreakfastInput => ({
  recipient: RECIPIENT,
  amount: DEPOSIT_AMOUNT,
  sharedSecret: SHARED_SECRET,
  noteRandomness: fr(0xbeef),
  messageLeafIndex: INBOX_LEAF_INDEX,
  inboxSiblingPath: fixture.l1Client.getInboxSiblingPath(INBOX_LEAF_INDEX),
  ...overrides,
});

const sampleNote = (amount: bigint, randomness: Fr): NotePreimage => ({
  owner: RECIPIENT,
  amount,
  randomness,
});

const sampleAfternoonInput = (overrides: Partial<AfternoonInput> = {}): AfternoonInput => ({
  notesToExit: [sampleNote(100n, fr(0xbeef))],
  changeNote: sampleNote(40n, fr(0xd00d)),
  nskM: fr(0xdead),
  l1Recipient: EXIT_L1_RECIPIENT,
  exitAmount: EXIT_AMOUNT,
  ...overrides,
});

const TX_HASH = fr(0x7777);
const FIRST_NULLIFIER = fr(0xfade);
const CHANGE_NOTE_INDEX_IN_TX = 3;

const eveningInputFor = (
  fixture: Fixture,
  afternoon: AfternoonOutput,
  overrides: Partial<EveningInput> = {},
): EveningInput => ({
  l1Recipient: EXIT_L1_RECIPIENT,
  exitAmount: EXIT_AMOUNT,
  withdrawalDigest: afternoon.withdrawalDigest,
  initiationTeeSig: afternoon.teeSig,
  requiredNullifiers: afternoon.requiredNullifiers,
  validNotes: afternoon.validNotes,
  validNoteIndicesInTx: afternoon.validNotes.map(() => CHANGE_NOTE_INDEX_IN_TX),
  firstNullifier: FIRST_NULLIFIER,
  initiationL2BlockHash: afternoon.l2BlockHash,
  txHash: TX_HASH,
  outboxEpochNumber: OUTBOX_EPOCH,
  outboxLeafIndex: OUTBOX_LEAF_INDEX,
  outboxSiblingPath: fixture.l1Client.getOutboxSiblingPath(OUTBOX_EPOCH, OUTBOX_LEAF_INDEX),
  ...overrides,
});

async function defaultTxEffect(
  afternoon: AfternoonOutput,
  blockHash?: Fr,
): Promise<L2TxEffect> {
  const uniques = await Promise.all(
    afternoon.validNotes.map((siloed) =>
      computeUniqueFromSiloedNoteHash(siloed, FIRST_NULLIFIER, CHANGE_NOTE_INDEX_IN_TX),
    ),
  );
  return {
    blockHash: blockHash ?? afternoon.l2BlockHash,
    nullifiers: [FIRST_NULLIFIER, ...afternoon.requiredNullifiers],
    notes: uniques,
    oxideBindings: [{ notesHash: afternoon.notesHash, exitsHash: afternoon.exitsHash }],
  };
}

async function registerWithdrawalTx(
  l2Client: InMemoryL2Client,
  afternoon: AfternoonOutput,
  txHash: Fr = TX_HASH,
  effect?: L2TxEffect,
): Promise<L2TxEffect> {
  const resolved = effect ?? (await defaultTxEffect(afternoon));
  l2Client.registerTxEffect(txHash, resolved);
  l2Client.registerAncestor(afternoon.l2BlockHash, resolved.blockHash);
  return resolved;
}

type Fixture = {
  tee: TEE;
  signer: LocalSigner;
  l1Client: InMemoryL1Client;
  l2Client: InMemoryL2Client;
  config: TeeConfig;
  depositMessageHash: Buffer;
  exitMessageHash: Buffer;
};

async function computeDepositMessageHash(config: TeeConfig, leafIndex: bigint): Promise<Buffer> {
  const recipientHash = computeStealthRecipientHash(
    SHARED_SECRET,
    RECIPIENT,
    config.l1Portal,
    config.l1ChainId,
  );
  const content = getClaimContentHash(recipientHash, DEPOSIT_AMOUNT);
  const secretHash = await computeSecretHash(CONSTANT_SECRET);
  const message = new L1ToL2Message(
    new L1Actor(config.l1Portal, Number(config.l1ChainId)),
    new L2Actor(config.l2Bridge, Number(config.rollupVersion)),
    content,
    secretHash,
    new Fr(leafIndex),
  );
  return message.hash().toBuffer();
}

function computeExitMessageHash(config: TeeConfig): Buffer {
  const exitContent = getWithdrawContentHash(EXIT_L1_RECIPIENT, EXIT_AMOUNT);
  return computeL2ToL1MessageHash({
    l2Sender: config.l2Bridge,
    l1Recipient: config.l1Portal,
    content: exitContent,
    rollupVersion: new Fr(config.rollupVersion),
    chainId: new Fr(config.l1ChainId),
  }).toBuffer();
}

async function buildFixture(): Promise<Fixture> {
  const config = sampleConfig();
  const messageHash = await computeDepositMessageHash(config, INBOX_LEAF_INDEX);
  const exitMessageHash = computeExitMessageHash(config);

  const l1Client = new InMemoryL1Client({
    number: FINALIZED_BLOCK_NUMBER,
    hash: FINALIZED_BLOCK_HASH,
  });
  l1Client.registerInboxCheckpoint(1n, [
    { messageHash, leafIndex: INBOX_LEAF_INDEX },
  ]);
  l1Client.registerOutboxEpoch(OUTBOX_EPOCH, OUTBOX_TREE_HEIGHT, [
    { messageHash: exitMessageHash, leafIndex: OUTBOX_LEAF_INDEX },
  ]);

  const l2Client = new InMemoryL2Client(BREAKFAST_L2_BLOCK_HASH);
  const signer = LocalSigner.random();
  l1Client.registerTee(signer.ethAddress.toBuffer());
  const tee = new TEE({ signer, l1Client, l2Client, config });

  return {
    tee,
    signer,
    l1Client,
    l2Client,
    config,
    depositMessageHash: messageHash,
    exitMessageHash,
  };
}

describe("digest builders", () => {
  it("produce 32-byte digests and are deterministic", () => {
    const d1 = buildDepositDigest(sampleDepositDigestInput());
    const d2 = buildDepositDigest(sampleDepositDigestInput());
    expect(d1.length).toBe(32);
    expect(d1.equals(d2)).toBe(true);

    const w1 = buildWithdrawalInitDigest(sampleWithdrawalInitDigestInput());
    const w2 = buildWithdrawalInitDigest(sampleWithdrawalInitDigestInput());
    expect(w1.length).toBe(32);
    expect(w1.equals(w2)).toBe(true);

    const f1 = buildWithdrawalFinalDigest(sampleWithdrawalFinalDigestInput());
    const f2 = buildWithdrawalFinalDigest(sampleWithdrawalFinalDigestInput());
    expect(f1.length).toBe(32);
    expect(f1.equals(f2)).toBe(true);
  });

  it("change when any bound field changes", () => {
    const base = buildDepositDigest(sampleDepositDigestInput());
    const altBlock = buildDepositDigest({
      ...sampleDepositDigestInput(),
      l2BlockHash: fr(0x0b),
    });
    const altNullifier = buildDepositDigest({
      ...sampleDepositDigestInput(),
      requiredNullifiers: [fr(0x99)],
    });
    const altConfig = buildDepositDigest({
      ...sampleDepositDigestInput(),
      config: { ...sampleConfig(), l1ChainId: 1n },
    });
    expect(base.equals(altBlock)).toBe(false);
    expect(base.equals(altNullifier)).toBe(false);
    expect(base.equals(altConfig)).toBe(false);
  });

  it("deposit and withdrawal-init digests differ for the same shared fields", () => {
    const shared = sampleDepositDigestInput();
    const dep = buildDepositDigest(shared);
    const init = buildWithdrawalInitDigest({ ...shared, validExits: [] });
    expect(dep.equals(init)).toBe(false);
  });

  it("withdrawal-final rejects non-32-byte component hashes", () => {
    const bad = { ...sampleWithdrawalFinalDigestInput(), l1BlockHash: Buffer.alloc(31) };
    expect(() => buildWithdrawalFinalDigest(bad)).toThrow(/l1BlockHash/);
  });
});

describe("LocalSigner", () => {
  it("signs a 32-byte digest to 65 bytes (r || s || v)", () => {
    const signer = LocalSigner.random();
    const sig = signer.sign(Buffer.alloc(32, 7));
    expect(sig.length).toBe(SIGNATURE_BYTES);
    const v = sig[64];
    expect(v === 27 || v === 28).toBe(true);
  });

  it("rejects non-32-byte digests", () => {
    const signer = LocalSigner.random();
    expect(() => signer.sign(Buffer.alloc(31))).toThrow();
  });

  it("signature recovers to the signer's eth address", () => {
    const signer = new LocalSigner(Buffer32.random());
    const digest = Buffer.alloc(32, 9);
    const sig = signer.sign(digest);
    const r = Buffer32.fromBuffer(sig.subarray(0, 32));
    const s = Buffer32.fromBuffer(sig.subarray(32, 64));
    const v = sig[64];
    const recovered = recoverAddress(Buffer32.fromBuffer(digest), new Signature(r, s, v));
    expect(recovered.equals(signer.ethAddress)).toBe(true);
  });
});

describe("MerkleTree", () => {
  it("computes a root a sibling path recovers", () => {
    const leaves = [
      Buffer.alloc(32, 1),
      Buffer.alloc(32, 2),
      Buffer.alloc(32, 3),
      Buffer.alloc(32, 4),
    ];
    const tree = new MerkleTree(2, leaves);
    for (let i = 0n; i < 4n; i++) {
      const path = tree.siblingPath(i);
      const derived = computeRootFromSiblingPath(leaves[Number(i)], path, i);
      expect(derived.equals(tree.root)).toBe(true);
    }
  });

  it("detects wrong leaves with matching path", () => {
    const leaves = [Buffer.alloc(32, 1), Buffer.alloc(32, 2)];
    const tree = new MerkleTree(1, leaves);
    const path = tree.siblingPath(0n);
    const derived = computeRootFromSiblingPath(Buffer.alloc(32, 0xff), path, 0n);
    expect(derived.equals(tree.root)).toBe(false);
  });
});

describe("TEE.breakfast", () => {
  it("derives a single nullifier and a single unique note from primitive inputs", async () => {
    const fixture = await buildFixture();
    const out = await fixture.tee.breakfast(breakfastInputFor(fixture));
    expect(out.depositDigest.length).toBe(32);
    expect(out.teeSig.length).toBe(SIGNATURE_BYTES);
    expect(out.requiredNullifiers.length).toBe(1);
    expect(out.validNotes.length).toBe(1);
    expect(out.notesHash).toBeInstanceOf(Fr);
    expect(out.exitsHash).toBeInstanceOf(Fr);
    expect(out.l2BlockHash.equals(BREAKFAST_L2_BLOCK_HASH)).toBe(true);
  });

  it("is deterministic for equal inputs", async () => {
    const fixture = await buildFixture();
    const a = await fixture.tee.breakfast(breakfastInputFor(fixture));
    const b = await fixture.tee.breakfast(breakfastInputFor(fixture));
    expect(a.depositDigest.equals(b.depositDigest)).toBe(true);
    expect(a.validNotes[0].equals(b.validNotes[0])).toBe(true);
    expect(a.requiredNullifiers[0].equals(b.requiredNullifiers[0])).toBe(true);
  });

  it("note randomness changes the unique note hash", async () => {
    const fixture = await buildFixture();
    const base = await fixture.tee.breakfast(breakfastInputFor(fixture));
    const alt = await fixture.tee.breakfast(
      breakfastInputFor(fixture, { noteRandomness: fr(0xfeed) }),
    );
    expect(base.validNotes[0].equals(alt.validNotes[0])).toBe(false);
  });

  it("signature recovers to the TEE's eth address", async () => {
    const fixture = await buildFixture();
    const out = await fixture.tee.breakfast(breakfastInputFor(fixture));
    const r = Buffer32.fromBuffer(out.teeSig.subarray(0, 32));
    const s = Buffer32.fromBuffer(out.teeSig.subarray(32, 64));
    const v = out.teeSig[64];
    const recovered = recoverAddress(
      Buffer32.fromBuffer(out.depositDigest),
      new Signature(r, s, v),
    );
    expect(recovered.equals(fixture.tee.ethAddress)).toBe(true);
  });

  it("rejects an inbox sibling path of the wrong length", async () => {
    const fixture = await buildFixture();
    const shortPath = fixture.l1Client
      .getInboxSiblingPath(INBOX_LEAF_INDEX)
      .slice(0, INBOX_TREE_HEIGHT - 1);
    await expect(
      fixture.tee.breakfast(breakfastInputFor(fixture, { inboxSiblingPath: shortPath })),
    ).rejects.toThrow(/inbox sibling path length/);
  });

  it("throws when the inbox checkpoint for the provided leafIndex hasn't been sealed", async () => {
    const fixture = await buildFixture();
    const freshL1 = new InMemoryL1Client(fixture.l1Client.finalized);
    const freshTee = new TEE({
      signer: LocalSigner.random(),
      l1Client: freshL1,
      l2Client: new InMemoryL2Client(BREAKFAST_L2_BLOCK_HASH),
      config: fixture.config,
    });
    const unsealedPath = Array.from({ length: INBOX_TREE_HEIGHT }, () => Buffer.alloc(32));
    await expect(
      freshTee.breakfast(breakfastInputFor(fixture, { inboxSiblingPath: unsealedPath })),
    ).rejects.toThrow(/inbox checkpoint .* not sealed/);
  });

  it("rejects a sibling path that doesn't reconstruct the on-chain inbox root", async () => {
    const fixture = await buildFixture();
    const tamperedPath = fixture.l1Client
      .getInboxSiblingPath(INBOX_LEAF_INDEX)
      .map(() => Buffer.alloc(32, 0xff));
    await expect(
      fixture.tee.breakfast(breakfastInputFor(fixture, { inboxSiblingPath: tamperedPath })),
    ).rejects.toThrow(/inbox root mismatch/);
  });

  it("rejects a tampered inbox checkpoint whose leaf doesn't match the real message hash", async () => {
    const { tee, l2Client } = await buildFixture();
    const tampered = new InMemoryL1Client({
      number: FINALIZED_BLOCK_NUMBER,
      hash: FINALIZED_BLOCK_HASH,
    });
    tampered.registerInboxCheckpoint(1n, [
      { messageHash: Buffer.alloc(32, 0xff), leafIndex: INBOX_LEAF_INDEX },
    ]);
    const tamperedTee = new TEE({
      signer: LocalSigner.random(),
      l1Client: tampered,
      l2Client,
      config: tee.config,
    });
    // The sibling path the tampered L1 exposes is the one that hashes the FAKE
    // leaf to the tampered root; combining it with the real message hash the
    // TEE recomputes produces a different root.
    const tamperedPath = tampered.getInboxSiblingPath(INBOX_LEAF_INDEX);
    await expect(
      tamperedTee.breakfast({
        recipient: RECIPIENT,
        amount: DEPOSIT_AMOUNT,
        sharedSecret: SHARED_SECRET,
        noteRandomness: fr(0xbeef),
        messageLeafIndex: INBOX_LEAF_INDEX,
        inboxSiblingPath: tamperedPath,
      }),
    ).rejects.toThrow(/inbox root mismatch/);
  });

  it("refuses to sign when the claim message nullifier is already on L2", async () => {
    const fixture = await buildFixture();
    const first = await fixture.tee.breakfast(breakfastInputFor(fixture));
    fixture.l2Client.registerNullifier(first.requiredNullifiers[0]);
    await expect(
      fixture.tee.breakfast(breakfastInputFor(fixture)),
    ).rejects.toThrow(/already present on L2 - refusing to sign a replayed deposit/);
  });

  it("uses the finalized L1 snapshot for inbox-root verification", async () => {
    const fixture = await buildFixture();
    const finalizedSnapshot: L1Snapshot = {
      number: FINALIZED_BLOCK_NUMBER,
      hash: FINALIZED_BLOCK_HASH,
      getInboxRoot: (checkpointNumber) =>
        fixture.l1Client.getInboxRoot(checkpointNumber),
      getOutboxRoot: async () => {
        throw new Error("unexpected outbox root read in breakfast");
      },
      isRegisteredTee: async () => true,
    };
    const rawL1Client = {
      freezeFinalized: async () => finalizedSnapshot,
      isWithdrawalSpent: async () => false,
      getInboxRoot: async () => {
        throw new Error("breakfast must not use a non-finalized inbox root read");
      },
    };
    const tee = new TEE({
      signer: LocalSigner.random(),
      l1Client: rawL1Client as L1Client,
      l2Client: fixture.l2Client,
      config: fixture.config,
    });

    await expect(tee.breakfast(breakfastInputFor(fixture))).resolves.toMatchObject({
      l2BlockHash: BREAKFAST_L2_BLOCK_HASH,
    });
  });
});

describe("TEE.afternoon", () => {
  it("emits nullifiers per spent note, a change-note hash, and the exit message", async () => {
    const { tee, l2Client } = await buildFixture();
    l2Client.blockHash = AFTERNOON_L2_BLOCK_HASH;
    const input = sampleAfternoonInput();
    const out = await tee.afternoon(input);
    expect(out.withdrawalDigest.length).toBe(32);
    expect(out.teeSig.length).toBe(SIGNATURE_BYTES);
    expect(out.requiredNullifiers.length).toBe(input.notesToExit.length);
    expect(out.validNotes.length).toBe(1);
    expect(out.l2BlockHash.equals(AFTERNOON_L2_BLOCK_HASH)).toBe(true);
  });

  it("throws when value conservation is violated", async () => {
    const { tee } = await buildFixture();
    await expect(
      tee.afternoon(sampleAfternoonInput({ exitAmount: 61n })),
    ).rejects.toThrow(/value conservation/);
  });

  it("skips the change note when changeNote is null", async () => {
    const { tee } = await buildFixture();
    const out = await tee.afternoon(
      sampleAfternoonInput({ changeNote: null, exitAmount: 100n }),
    );
    expect(out.validNotes.length).toBe(0);
  });

  it("rejects a change note when no notes are being spent", async () => {
    const { tee } = await buildFixture();
    await expect(
      tee.afternoon(
        sampleAfternoonInput({
          notesToExit: [],
          exitAmount: 0n,
          changeNote: sampleNote(0n, fr(0xd00d)),
        }),
      ),
    ).rejects.toThrow(/cannot emit a change note without spending at least one note/);
  });

  it("signature recovers to the TEE's eth address", async () => {
    const { tee } = await buildFixture();
    const out = await tee.afternoon(sampleAfternoonInput());
    const r = Buffer32.fromBuffer(out.teeSig.subarray(0, 32));
    const s = Buffer32.fromBuffer(out.teeSig.subarray(32, 64));
    const v = out.teeSig[64];
    const recovered = recoverAddress(
      Buffer32.fromBuffer(out.withdrawalDigest),
      new Signature(r, s, v),
    );
    expect(recovered.equals(tee.ethAddress)).toBe(true);
  });
});

describe("TEE.evening", () => {
  it("signs the final digest and surfaces outbox inclusion + finalized L1 block", async () => {
    const fixture = await buildFixture();
    const { tee, l2Client } = fixture;
    const afternoon = await tee.afternoon(sampleAfternoonInput());
    await registerWithdrawalTx(l2Client, afternoon);
    const out = await tee.evening(eveningInputFor(fixture, afternoon));
    expect(out.signature.length).toBe(SIGNATURE_BYTES);
    expect(out.finalDigest.length).toBe(32);
    expect(out.l1BlockNumber).toBe(FINALIZED_BLOCK_NUMBER);
    expect(out.epochNumber).toBe(OUTBOX_EPOCH);
    expect(out.leafIndex).toBe(OUTBOX_LEAF_INDEX);
  });

  it("signature recovers to the TEE's eth address", async () => {
    const fixture = await buildFixture();
    const { tee, l2Client } = fixture;
    const afternoon = await tee.afternoon(sampleAfternoonInput());
    await registerWithdrawalTx(l2Client, afternoon);
    const out = await tee.evening(eveningInputFor(fixture, afternoon));
    const r = Buffer32.fromBuffer(out.signature.subarray(0, 32));
    const s = Buffer32.fromBuffer(out.signature.subarray(32, 64));
    const v = out.signature[64];
    const recovered = recoverAddress(
      Buffer32.fromBuffer(out.finalDigest),
      new Signature(r, s, v),
    );
    expect(recovered.equals(tee.ethAddress)).toBe(true);
  });

  it("supports a tx that landed on a later L2 block than the initiation", async () => {
    const fixture = await buildFixture();
    const { tee, l2Client } = fixture;
    const afternoon = await tee.afternoon(sampleAfternoonInput());
    const laterBlock = fr(0x0c);
    await registerWithdrawalTx(
      l2Client,
      afternoon,
      TX_HASH,
      await defaultTxEffect(afternoon, laterBlock),
    );
    const out = await tee.evening(eveningInputFor(fixture, afternoon));
    expect(out.signature.length).toBe(SIGNATURE_BYTES);
  });

  it("throws when the L2 tx effect is not registered", async () => {
    const fixture = await buildFixture();
    const { tee } = fixture;
    const afternoon = await tee.afternoon(sampleAfternoonInput());
    await expect(tee.evening(eveningInputFor(fixture, afternoon))).rejects.toThrow(
      /tx effect not registered/,
    );
  });

  it("throws when the initiation L2 block is not an ancestor of the tx block", async () => {
    const fixture = await buildFixture();
    const { tee, l2Client } = fixture;
    const afternoon = await tee.afternoon(sampleAfternoonInput());
    l2Client.registerTxEffect(TX_HASH, await defaultTxEffect(afternoon, fr(0x0c)));
    // Intentionally do NOT register ancestry.
    await expect(tee.evening(eveningInputFor(fixture, afternoon))).rejects.toThrow(
      /not an ancestor/,
    );
  });

  it("throws when the firstNullifier hint does not match the tx's first nullifier", async () => {
    const fixture = await buildFixture();
    const { tee, l2Client } = fixture;
    const afternoon = await tee.afternoon(sampleAfternoonInput());
    const effect = await defaultTxEffect(afternoon);
    await registerWithdrawalTx(l2Client, afternoon, TX_HASH, {
      ...effect,
      nullifiers: [...afternoon.requiredNullifiers],
    });
    await expect(tee.evening(eveningInputFor(fixture, afternoon))).rejects.toThrow(
      /firstNullifier hint .* does not match/,
    );
  });

  it("throws when the tx effect has no nullifiers", async () => {
    const fixture = await buildFixture();
    const { tee, l2Client } = fixture;
    const afternoon = await tee.afternoon(sampleAfternoonInput());
    const effect = await defaultTxEffect(afternoon);
    await registerWithdrawalTx(l2Client, afternoon, TX_HASH, {
      ...effect,
      nullifiers: [],
    });
    await expect(tee.evening(eveningInputFor(fixture, afternoon))).rejects.toThrow(
      /has no nullifiers/,
    );
  });

  it("throws when a required nullifier is missing from the tx effect", async () => {
    const fixture = await buildFixture();
    const { tee, l2Client } = fixture;
    const afternoon = await tee.afternoon(sampleAfternoonInput());
    const effect = await defaultTxEffect(afternoon);
    await registerWithdrawalTx(l2Client, afternoon, TX_HASH, {
      ...effect,
      nullifiers: [FIRST_NULLIFIER],
    });
    await expect(tee.evening(eveningInputFor(fixture, afternoon))).rejects.toThrow(
      /required nullifier .* missing/,
    );
  });

  it("throws when the derived unique note is missing from the tx effect", async () => {
    const fixture = await buildFixture();
    const { tee, l2Client } = fixture;
    const afternoon = await tee.afternoon(sampleAfternoonInput());
    const effect = await defaultTxEffect(afternoon);
    await registerWithdrawalTx(l2Client, afternoon, TX_HASH, {
      ...effect,
      notes: [],
    });
    await expect(tee.evening(eveningInputFor(fixture, afternoon))).rejects.toThrow(
      /derived unique .* missing/,
    );
  });

  it("throws when the caller's in-tx index hint produces a unique the tx did not emit", async () => {
    const fixture = await buildFixture();
    const { tee, l2Client } = fixture;
    const afternoon = await tee.afternoon(sampleAfternoonInput());
    await registerWithdrawalTx(l2Client, afternoon);
    await expect(
      tee.evening(
        eveningInputFor(fixture, afternoon, {
          validNoteIndicesInTx: afternoon.validNotes.map(() => CHANGE_NOTE_INDEX_IN_TX + 1),
        }),
      ),
    ).rejects.toThrow(/derived unique .* missing/);
  });

  it("throws when the caller swaps the tx's first nullifier for another tx nullifier", async () => {
    const fixture = await buildFixture();
    const { tee, l2Client } = fixture;
    const afternoon = await tee.afternoon(sampleAfternoonInput());
    const effect = await defaultTxEffect(afternoon);
    // The required nullifier is in the tx but sits at position 1+, not 0.
    // Passing it as `firstNullifier` must be rejected by the exact-slot
    // check so the caller cannot steer the unique derivation.
    const realFirst = effect.nullifiers[0]!;
    const laterNullifier = afternoon.requiredNullifiers[0]!;
    expect(laterNullifier.equals(realFirst)).toBe(false);
    await registerWithdrawalTx(l2Client, afternoon, TX_HASH, effect);
    await expect(
      tee.evening(
        eveningInputFor(fixture, afternoon, { firstNullifier: laterNullifier }),
      ),
    ).rejects.toThrow(/firstNullifier hint .* does not match/);
  });

  it("throws when validNoteIndicesInTx and validNotes lengths disagree", async () => {
    const fixture = await buildFixture();
    const { tee, l2Client } = fixture;
    const afternoon = await tee.afternoon(sampleAfternoonInput());
    await registerWithdrawalTx(l2Client, afternoon);
    await expect(
      tee.evening(
        eveningInputFor(fixture, afternoon, { validNoteIndicesInTx: [] }),
      ),
    ).rejects.toThrow(/validNoteIndicesInTx length/);
  });

  it("throws when the tx has no OxideBinding log", async () => {
    const fixture = await buildFixture();
    const { tee, l2Client } = fixture;
    const afternoon = await tee.afternoon(sampleAfternoonInput());
    const effect = await defaultTxEffect(afternoon);
    await registerWithdrawalTx(l2Client, afternoon, TX_HASH, {
      ...effect,
      oxideBindings: [],
    });
    await expect(tee.evening(eveningInputFor(fixture, afternoon))).rejects.toThrow(
      /exactly 1 OxideBinding/,
    );
  });

  it("throws when the tx has more than one OxideBinding log", async () => {
    const fixture = await buildFixture();
    const { tee, l2Client } = fixture;
    const afternoon = await tee.afternoon(sampleAfternoonInput());
    const base = await defaultTxEffect(afternoon);
    await registerWithdrawalTx(l2Client, afternoon, TX_HASH, {
      ...base,
      oxideBindings: [
        { notesHash: afternoon.notesHash, exitsHash: afternoon.exitsHash },
        { notesHash: afternoon.notesHash, exitsHash: afternoon.exitsHash },
      ],
    });
    await expect(tee.evening(eveningInputFor(fixture, afternoon))).rejects.toThrow(
      /exactly 1 OxideBinding/,
    );
  });

  it("throws when the OxideBinding notesHash disagrees with afternoon", async () => {
    const fixture = await buildFixture();
    const { tee, l2Client } = fixture;
    const afternoon = await tee.afternoon(sampleAfternoonInput());
    const effect = await defaultTxEffect(afternoon);
    await registerWithdrawalTx(l2Client, afternoon, TX_HASH, {
      ...effect,
      oxideBindings: [{ notesHash: fr(0xdead), exitsHash: afternoon.exitsHash }],
    });
    await expect(tee.evening(eveningInputFor(fixture, afternoon))).rejects.toThrow(
      /notesHash mismatch/,
    );
  });

  it("throws when the OxideBinding exitsHash disagrees with afternoon", async () => {
    const fixture = await buildFixture();
    const { tee, l2Client } = fixture;
    const afternoon = await tee.afternoon(sampleAfternoonInput());
    const effect = await defaultTxEffect(afternoon);
    await registerWithdrawalTx(l2Client, afternoon, TX_HASH, {
      ...effect,
      oxideBindings: [{ notesHash: afternoon.notesHash, exitsHash: fr(0xbad) }],
    });
    await expect(tee.evening(eveningInputFor(fixture, afternoon))).rejects.toThrow(
      /exitsHash mismatch/,
    );
  });

  it("rejects a caller-supplied withdrawalDigest that doesn't match the other inputs", async () => {
    const fixture = await buildFixture();
    const { tee, l2Client } = fixture;
    const afternoon = await tee.afternoon(sampleAfternoonInput());
    await registerWithdrawalTx(l2Client, afternoon);
    const tamperedDigest = Buffer.from(afternoon.withdrawalDigest);
    tamperedDigest[0] ^= 0xff;
    await expect(
      tee.evening(eveningInputFor(fixture, afternoon, { withdrawalDigest: tamperedDigest })),
    ).rejects.toThrow(/withdrawalDigest mismatch/);
  });

  it("rejects a withdrawalDigest whose exit message disagrees with `(l1Recipient, exitAmount)`", async () => {
    const fixture = await buildFixture();
    const { tee, l2Client, config } = fixture;
    const afternoon = await tee.afternoon(sampleAfternoonInput());
    await registerWithdrawalTx(l2Client, afternoon);
    // Build a digest over a different exit message than the one evening
    // will recompute from `(l1Recipient, exitAmount)` - the recomputed
    // `validExits` won't match the one afternoon baked in, so the
    // digests disagree.
    const wrongExit = Buffer.alloc(32, 0xab);
    const wrongDigest = buildWithdrawalInitDigest({
      l2BlockHash: afternoon.l2BlockHash,
      requiredNullifiers: afternoon.requiredNullifiers,
      validNotes: afternoon.validNotes,
      validExits: [wrongExit],
      config,
    });
    await expect(
      tee.evening(eveningInputFor(fixture, afternoon, { withdrawalDigest: wrongDigest })),
    ).rejects.toThrow(/withdrawalDigest mismatch/);
  });

  it("rejects an initiation signature over a different digest", async () => {
    const fixture = await buildFixture();
    const { tee, l2Client, signer } = fixture;
    const afternoon = await tee.afternoon(sampleAfternoonInput());
    await registerWithdrawalTx(l2Client, afternoon);
    const wrongSig = signer.sign(Buffer.alloc(32, 0xcd));
    await expect(
      tee.evening(eveningInputFor(fixture, afternoon, { initiationTeeSig: wrongSig })),
    ).rejects.toThrow(/not registered at L1 block/);
  });

  it("rejects a signer that is not in the registry at the finalized block", async () => {
    const fixture = await buildFixture();
    const { tee, l2Client, l1Client, signer } = fixture;
    const afternoon = await tee.afternoon(sampleAfternoonInput());
    await registerWithdrawalTx(l2Client, afternoon);
    l1Client.revokeTee(signer.ethAddress.toBuffer());
    await expect(tee.evening(eveningInputFor(fixture, afternoon))).rejects.toThrow(
      /not registered at L1 block/,
    );
  });

  it("refuses to sign when the Portal already spent the withdrawal digest", async () => {
    const fixture = await buildFixture();
    const { tee, l2Client, l1Client } = fixture;
    const afternoon = await tee.afternoon(sampleAfternoonInput());
    await registerWithdrawalTx(l2Client, afternoon);
    l1Client.registerSpentWithdrawal(afternoon.withdrawalDigest);
    await expect(tee.evening(eveningInputFor(fixture, afternoon))).rejects.toThrow(
      /already spent on Portal/,
    );
  });

  it("rejects a syntactically malformed initiation signature", async () => {
    const fixture = await buildFixture();
    const { tee, l2Client } = fixture;
    const afternoon = await tee.afternoon(sampleAfternoonInput());
    await registerWithdrawalTx(l2Client, afternoon);
    const shortSig = Buffer.alloc(SIGNATURE_BYTES - 1);
    await expect(
      tee.evening(eveningInputFor(fixture, afternoon, { initiationTeeSig: shortSig })),
    ).rejects.toThrow(/signature must be/);
  });

  it("throws when the outbox epoch isn't sealed", async () => {
    const fixture = await buildFixture();
    const { tee, l1Client, l2Client, signer } = fixture;
    const afternoon = await tee.afternoon(sampleAfternoonInput());
    await registerWithdrawalTx(l2Client, afternoon);
    const freshL1 = new InMemoryL1Client(l1Client.finalized);
    freshL1.registerTee(signer.ethAddress.toBuffer());
    const freshTee = new TEE({
      signer,
      l1Client: freshL1,
      l2Client,
      config: tee.config,
    });
    await expect(
      freshTee.evening(
        eveningInputFor(fixture, afternoon, {
          outboxSiblingPath: Array.from({ length: OUTBOX_TREE_HEIGHT }, () => Buffer.alloc(32)),
        }),
      ),
    ).rejects.toThrow(/outbox epoch .* not sealed/);
  });

  it("rejects a tampered outbox path that doesn't reconstruct the on-chain root", async () => {
    const fixture = await buildFixture();
    const { tee, l2Client } = fixture;
    const afternoon = await tee.afternoon(sampleAfternoonInput());
    await registerWithdrawalTx(l2Client, afternoon);
    await expect(
      tee.evening(
        eveningInputFor(fixture, afternoon, {
          outboxSiblingPath: Array.from({ length: OUTBOX_TREE_HEIGHT }, () => Buffer.alloc(32)),
        }),
      ),
    ).rejects.toThrow(/outbox root mismatch/);
  });

  it("rejects a wrong-leafIndex outbox witness even when the path is from the same tree", async () => {
    const fixture = await buildFixture();
    const { tee, l1Client, l2Client } = fixture;
    const afternoon = await tee.afternoon(sampleAfternoonInput());
    await registerWithdrawalTx(l2Client, afternoon);
    // Fetch a path for a different leaf in the same epoch; using it at the
    // wrong `leafIndex` must fail to reconstruct the root.
    const otherLeafIndex = OUTBOX_LEAF_INDEX + 1n;
    const otherPath = l1Client.getOutboxSiblingPath(OUTBOX_EPOCH, otherLeafIndex);
    await expect(
      tee.evening(
        eveningInputFor(fixture, afternoon, {
          outboxLeafIndex: otherLeafIndex,
          outboxSiblingPath: otherPath,
        }),
      ),
    ).rejects.toThrow(/outbox root mismatch/);
  });

  it("rejects an empty outbox sibling path", async () => {
    const fixture = await buildFixture();
    const { tee, l2Client } = fixture;
    const afternoon = await tee.afternoon(sampleAfternoonInput());
    await registerWithdrawalTx(l2Client, afternoon);
    await expect(
      tee.evening(
        eveningInputFor(fixture, afternoon, { outboxSiblingPath: [] }),
      ),
    ).rejects.toThrow(/outboxSiblingPath must be non-empty/);
  });
});
