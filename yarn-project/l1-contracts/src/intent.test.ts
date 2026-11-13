import {
  L1OperationCondition,
  L1_OPERATION_BROADCAST_TIERS,
  encodeL1OperationCalldata,
} from '@oxide/oxide-lib/l1_operation_calldata.js';

import { describe, expect, test } from '@jest/globals';
import { type Hex, decodeAbiParameters, keccak256, parseAbiParameters } from 'viem';

import { encodeAddAuthKey, encodeExecuteBatch } from './account.js';
import type { UserRecordArg } from './account_metadata_registry.js';
import { packU128LimbsToBytes32 } from './entrypoint.js';
import {
  type BackupR1KeyArg,
  type RegistrationIntent,
  type RegistrationProofs,
  decodeRegistrationIntentData,
  decodeRegistrationProofs,
  decodeRegistrationRecord,
  encodeDepositIntentData,
  encodeLegacyRegistrationProofs,
  encodeRegistrationIntentData,
  encodeRegistrationProofs,
  encodeRegistrationRecord,
} from './intent.js';
import {
  R1_INSTALL_BATCH_CALL_GAS,
  R1_INSTALL_CALL_GAS_BASE,
  R1_INSTALL_CALL_GAS_PER_WORD,
  R1_INSTALL_GAS,
  R1_INSTALL_VERIFICATION_GAS,
  buildR1InstallUserOp,
  r1InstallCallGas,
} from './r1_install.js';
import { SipaIntent } from './sipa_factory.js';
import { buildSipaDeployAndSweepOperation } from './sipa_sweep_operation.js';

const [TIER_2K, TIER_4K] = L1_OPERATION_BROADCAST_TIERS;

const GOLDEN = '0x909dcc1bc05a41d954ef03d28d13fefbf78f9350338c8daf11d1fd02ecc08e29' as Hex;

const RECIPIENT_COMMITMENT = `0x${'ab'.repeat(32)}` as Hex;
const NAME_PORTAL_RECIPIENT = `0x${'ac'.repeat(32)}` as Hex;

const OWNER = '0x1111111111111111111111111111111111111111' as const;
const BENEFICIARY = '0x3333333333333333333333333333333333333333' as const;
const NAME_HASH = `0x${'11'.repeat(32)}` as Hex;
const RECOVERY_COMMITMENT = `0x00${'77'.repeat(31)}` as Hex;
const RECORD: UserRecordArg = {
  l2Address: `0x${'22'.repeat(32)}`,
  rollupVersion: 4n,
  publicKey: { x: 123n, y: 456n },
  resolverOperator: '0x2222222222222222222222222222222222222222',
};

const INTENT: RegistrationIntent = {
  owner: OWNER,
  nameHash: NAME_HASH,
  record: RECORD,
  fee: 1n,
  beneficiary: BENEFICIARY,
  recipientCommitment: RECIPIENT_COMMITMENT,
  namePortalRecipient: NAME_PORTAL_RECIPIENT,
};

const PROOFS: RegistrationProofs = {
  consentSig: `0x${'cd'.repeat(65)}`,
  bootstrap: '0x4444444444444444444444444444444444444444',
  domainAuth: { nonce: 7n, deadline: 111n, signature: `0x${'ef'.repeat(65)}` },
  signedTerms: { fee: 0n, minDeposit: 0n, nonce: 0n, deadline: 0n, signature: '0x' },
  r1Install: {
    qx: `0x${'aa'.repeat(32)}`,
    qy: `0x${'bb'.repeat(32)}`,
    metadata: '0x',
    signature: `0x${'dc'.repeat(65)}`,
  },
};

/** The worst-case registration proofs: the operator signed the terms, so every signature is present. */
const SIGNED_TERMS_PROOFS: RegistrationProofs = {
  ...PROOFS,
  signedTerms: { fee: 1n, minDeposit: 2n, nonce: 3n, deadline: 444n, signature: `0x${'ba'.repeat(65)}` },
};

/** The deploy-and-sweep bundle a broadcaster hands relayers for an undeployed SIPA of `intentData` and `proofs`. */
function sweepBundle(intentData: Hex, proofs: Hex): Buffer {
  const operation = buildSipaDeployAndSweepOperation({
    sipa: OWNER,
    sipaFactory: BENEFICIARY,
    intent: SipaIntent.Registration,
    deployArgs: {
      implementation: OWNER,
      intentHash: NAME_HASH,
      recoveryCommitment: RECOVERY_COMMITMENT,
      rollupVersion: 4n,
      resweepable: false,
      forwardingTable: BENEFICIARY,
    },
    sweepArgs: { token: OWNER, relayer: OWNER, intentData, proofs },
    depositSubsidy: BENEFICIARY,
    payoutToken: OWNER,
    condition: L1OperationCondition.immediate(),
  });
  return operation.calldata;
}

describe('intent codec', () => {
  test('deposit intentData is the abi-encoded 32-byte commitment', () => {
    // abi.encode(bytes32) is the word itself, so DepositSIPA's `abi.decode(intentData, (bytes32))` recovers it.
    expect(encodeDepositIntentData(RECIPIENT_COMMITMENT)).toBe(RECIPIENT_COMMITMENT);
  });

  test('registration record round-trips', () => {
    const recordData = encodeRegistrationRecord(OWNER, NAME_HASH, RECORD);
    expect(decodeRegistrationRecord(recordData)).toEqual({ owner: OWNER, nameHash: NAME_HASH, record: RECORD });
  });

  test('registration intent round-trips', () => {
    const intentData = encodeRegistrationIntentData(INTENT);
    expect(decodeRegistrationIntentData(intentData)).toEqual(INTENT);
  });

  // The payment is committed next to the record: the SIPA base pays exactly these values, so a different fee or a
  // different funder is a different SIPA address the payer never funded, and no controller can re-price the one
  // they did.
  test('the fee and the beneficiary change the intent bytes the SIPA address commits to', () => {
    const base = encodeRegistrationIntentData(INTENT);
    expect(encodeRegistrationIntentData({ ...INTENT, fee: 2n })).not.toBe(base);
    const other = '0x4444444444444444444444444444444444444444' as const;
    expect(encodeRegistrationIntentData({ ...INTENT, beneficiary: other })).not.toBe(base);
    expect(decodeRegistrationIntentData(encodeRegistrationIntentData({ ...INTENT, beneficiary: other }))).toEqual({
      ...INTENT,
      beneficiary: other,
    });
  });

  test('registration proofs round-trip', () => {
    const proofs = encodeRegistrationProofs(PROOFS);
    expect(decodeRegistrationProofs(proofs)).toEqual(PROOFS);
  });

  // Registration is the largest intent, and its worst case is operator-signed terms — the terms signature is present
  // only then, and it is what pushes the bundle closest to the cap. The broadcaster's calldata tiers are fixed-size,
  // so a bundle that outgrows the 2k tier rides the 4k one and a bundle that outgrows that the 16 KiB one, which
  // multiplies the broadcaster's proving work. The registration bundle carries the r1 install next to the record and
  // its signatures, all in one deposit subsidy call, which fits the 2k tier.
  test('a registration bundle and a deposit bundle take the 2k tier', () => {
    const registration = sweepBundle(
      encodeRegistrationIntentData(INTENT),
      encodeRegistrationProofs(SIGNED_TERMS_PROOFS),
    );
    expect(encodeL1OperationCalldata(registration).tier).toBe(TIER_2K);
    const deposit = sweepBundle(encodeDepositIntentData(RECIPIENT_COMMITMENT), '0x');
    expect(encodeL1OperationCalldata(deposit).tier).toBe(TIER_2K);
  });

  // Pinned so a codec change that inflates the bundle shows up here rather than as a costlier broadcast.
  test('the largest registration bundle measures 1828 bytes, 59 of the 2k tier 67 fields', () => {
    const registration = sweepBundle(
      encodeRegistrationIntentData(INTENT),
      encodeRegistrationProofs(SIGNED_TERMS_PROOFS),
    );
    expect(registration.length).toBe(1828);
    expect(Math.ceil(registration.length / 31)).toBe(59);
    expect(TIER_2K.fields).toBe(67);
  });

  test('the r1 install call gas counts metadata in whole words plus the length word', () => {
    expect(r1InstallCallGas('0x')).toBe(R1_INSTALL_CALL_GAS_BASE);
    expect(r1InstallCallGas(`0x${'00'.repeat(31)}`)).toBe(R1_INSTALL_CALL_GAS_BASE + R1_INSTALL_CALL_GAS_PER_WORD);
    expect(r1InstallCallGas(`0x${'00'.repeat(32)}`)).toBe(R1_INSTALL_CALL_GAS_BASE + 2n * R1_INSTALL_CALL_GAS_PER_WORD);
    expect(r1InstallCallGas(`0x${'00'.repeat(33)}`)).toBe(R1_INSTALL_CALL_GAS_BASE + 3n * R1_INSTALL_CALL_GAS_PER_WORD);
  });

  test('the r1 install op carries the limits of the controller that sweeps it', () => {
    const earlier = { verification: 50_000n, callBase: 85_000n, callPerWord: 30_000n };
    const metadata = `0x${'00'.repeat(33)}` as const;
    const key = { qx: `0x${'11'.repeat(32)}`, qy: `0x${'22'.repeat(32)}` } as const;
    const owner = '0x0000000000000000000000000000000000000001';
    expect(r1InstallCallGas(metadata, earlier)).toBe(85_000n + 3n * 30_000n);
    expect(buildR1InstallUserOp(owner, 0n, key, metadata, earlier).accountGasLimits).toBe(
      packU128LimbsToBytes32(50_000n, 175_000n),
    );
    expect(buildR1InstallUserOp(owner, 0n, key, metadata).accountGasLimits).toBe(
      packU128LimbsToBytes32(R1_INSTALL_VERIFICATION_GAS, r1InstallCallGas(metadata)),
    );
  });
});

const BACKUP: BackupR1KeyArg = { qx: `0x${'33'.repeat(32)}`, qy: `0x${'44'.repeat(32)}`, metadata: '0x0102' };

describe('registration backups', () => {
  test('proofs with a backup round-trip and lead with the six-member head', () => {
    const proofs = encodeRegistrationProofs({ ...PROOFS, backups: [BACKUP] });
    expect(BigInt(proofs.slice(0, 66))).toBe(6n * 32n);
    expect(decodeRegistrationProofs(proofs)).toEqual({ ...PROOFS, backups: [BACKUP] });
  });

  test('empty backups encode the five-member proofs of before', () => {
    expect(encodeRegistrationProofs({ ...PROOFS, backups: [] })).toBe(encodeRegistrationProofs(PROOFS));
    expect(BigInt(encodeRegistrationProofs(PROOFS).slice(0, 66))).toBe(5n * 32n);
  });

  // A backup adds about 256 bytes. With 32-byte credential ids on both keys it still fits the 2k tier on the immutable
  // schedule, but signed terms push it into the 4k one.
  test('a registration bundle with a backup takes the 2k tier without terms and the 4k tier with them', () => {
    const credentialId = `0x${'ab'.repeat(32)}` as Hex;
    const withBackup = (proofs: RegistrationProofs) =>
      sweepBundle(
        encodeRegistrationIntentData(INTENT),
        encodeRegistrationProofs({
          ...proofs,
          r1Install: { ...proofs.r1Install, metadata: credentialId },
          backups: [{ ...BACKUP, metadata: credentialId }],
        }),
      );
    expect(encodeL1OperationCalldata(withBackup(PROOFS)).tier).toBe(TIER_2K);
    expect(encodeL1OperationCalldata(withBackup(SIGNED_TERMS_PROOFS)).tier).toBe(TIER_4K);
  });

  test('the install op with a backup batches both keys and adds their gas', () => {
    const owner = '0x0000000000000000000000000000000000000001';
    const key = { qx: `0x${'11'.repeat(32)}`, qy: `0x${'22'.repeat(32)}` } as const;
    const op = buildR1InstallUserOp(owner, 0n, key, '0x', R1_INSTALL_GAS, [BACKUP]);
    expect(op.callData).toBe(
      encodeExecuteBatch([
        { target: owner, value: 0n, data: encodeAddAuthKey(key, '0x') },
        { target: owner, value: 0n, data: encodeAddAuthKey(BACKUP, BACKUP.metadata) },
      ]),
    );
    expect(op.accountGasLimits).toBe(
      packU128LimbsToBytes32(
        R1_INSTALL_VERIFICATION_GAS,
        r1InstallCallGas('0x') + r1InstallCallGas(BACKUP.metadata) + R1_INSTALL_BATCH_CALL_GAS,
      ),
    );
    expect(buildR1InstallUserOp(owner, 0n, key, '0x').callData).toBe(encodeAddAuthKey(key, '0x'));
  });

  // Pinned against `RegisterBackupsTest.test_batchCallDataMatchesTheTypeScriptGoldenValue`.
  test('the batch install calldata matches the controller golden value', () => {
    const owner = '0x0000000000000000000000000000000000000001';
    const key = { qx: `0x${'11'.repeat(32)}`, qy: `0x${'22'.repeat(32)}` } as const;
    expect(keccak256(buildR1InstallUserOp(owner, 0n, key, '0x', R1_INSTALL_GAS, [BACKUP]).callData)).toBe(GOLDEN);
  });

  test('a controller that predates backups cannot build a batch', () => {
    const earlier = { verification: 1n, callBase: 1n, callPerWord: 1n };
    const owner = '0x0000000000000000000000000000000000000001';
    expect(() => buildR1InstallUserOp(owner, 0n, BACKUP, '0x', earlier, [BACKUP])).toThrow(/predates backup keys/);
  });
});

test('legacy registration retains its four-field proof encoding', () => {
  const encoded = encodeLegacyRegistrationProofs(PROOFS);
  const decoded = decodeAbiParameters(
    parseAbiParameters(
      'bytes, (uint256 nonce,uint256 deadline,bytes signature), (uint256 fee,uint256 minDeposit,uint256 nonce,uint256 deadline,bytes signature), (bytes32 qx,bytes32 qy,bytes metadata,bytes signature)',
    ),
    encoded,
  );
  expect(decoded).toEqual([PROOFS.consentSig, PROOFS.domainAuth, PROOFS.signedTerms, PROOFS.r1Install]);
  expect(encoded).not.toEqual(encodeRegistrationProofs(PROOFS));
});
