import { Buffer32 } from '@aztec/foundation/buffer';

import type { AttestationData } from '@oxide/oxide-lib/attestation/attestation_data.js';

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  type JobRecord,
  L1RegistrationNonceConsumed,
  type RegistrarPorts,
  canResumeL1,
  registerHost,
} from './registrar.js';
import type { HostRelease } from './verification.js';

const now = 1_800_000_000_000;
const key = (n: number) => new Buffer32(Buffer.alloc(32, n));
const userData = { publicKeyX: key(1), publicKeyY: key(2), encPubKeyX: key(3), encPubKeyY: key(4) };
const attestation: AttestationData = { attestation: Buffer.of(1, 2, 3), userData };
const pcr0Hash = key(5);
const teeAddress = `0x${'ab'.repeat(20)}`;
const hostRelease = {
  measurements: {
    PCR0: '0'.repeat(96),
    PCR1: '0'.repeat(96),
    PCR2: '0'.repeat(96),
  },
} as HostRelease;
const input = { instanceId: 'i-abc123', releaseId: 'release-one', hostReleaseSha256: 'a'.repeat(64), hostRelease };

function fixture() {
  let clock = now;
  let attestationTimeMs = now - 1000;
  let stageDelayMs = 0;
  let preparationDelayMs = 0;
  let binding = false;
  let approved = false;
  let changedIdentity = false;
  let probeFails = false;
  let consumeCheckpoints = true;
  let interruptAfterSubmission = false;
  let interruptAfterL2Submission = false;
  let interruptBeforeL2Hash = false;
  const records = new Map<string, JobRecord>();
  const calls = { stage: 0, register: 0, consume: 0, probe: 0 };
  const l1 = { messageKey: '0x123', leafIndex: '7', transactionHash: '0xl1' };
  const ports: RegistrarPorts = {
    now: () => clock,
    verify: doc => ({ teeAddress, pcr0Hash, attestation: doc, attestationTimeMs }),
    host: {
      async fetchAttestation() {
        return changedIdentity ? { ...attestation, userData: { ...userData, encPubKeyX: key(9) } } : attestation;
      },
      async probeSealed() {
        calls.probe++;
        if (probeFails) throw new Error('sealed response failed');
      },
    },
    portal: {
      async assertTopology() {},
      async isPcr0Approved() {
        return true;
      },
      async getBinding() {
        return binding ? { pcr0Hash: pcr0Hash.toString(), keys: userData } : undefined;
      },
      async stageAttestation() {
        calls.stage++;
        clock += stageDelayMs;
      },
      async registerTee(_attestation, onSubmitted) {
        calls.register++;
        clock += preparationDelayMs;
        await onSubmitted(l1.transactionHash, '0xsigned');
        if (interruptAfterSubmission) {
          interruptAfterSubmission = false;
          throw new Error('worker interrupted after L1 submission');
        }
        binding = true;
        return l1;
      },
      async waitForSubmittedRegistration(_hash, _tee, signed) {
        assert.equal(signed, '0xsigned');
        binding = true;
        return l1;
      },
      async recoverRegistration() {
        return l1;
      },
    },
    token: {
      async assertTopology() {},
      async isSignerCheckpointed() {
        return approved;
      },
      async waitForMessage() {},
      async consumeSigner(_keys, _leafIndex, onSubmitted) {
        calls.consume++;
        if (interruptBeforeL2Hash) {
          interruptBeforeL2Hash = false;
          throw new Error('worker interrupted during L2 broadcast');
        }
        await onSubmitted('0xl2');
        if (interruptAfterL2Submission) {
          interruptAfterL2Submission = false;
          throw new Error('worker interrupted after L2 submission');
        }
        if (consumeCheckpoints) approved = true;
        return '0xl2';
      },
      async waitForSubmittedConsume() {
        if (consumeCheckpoints) approved = true;
      },
    },
    store: {
      async load(instanceId, tee) {
        return records.get(`${instanceId}/${tee}`);
      },
      async save(record) {
        records.set(`${record.instanceId}/${record.teeAddress}`, record);
      },
    },
  };
  return {
    ports,
    records,
    calls,
    setAge: (ageMs: number) => {
      attestationTimeMs = clock - ageMs;
    },
    advanceDuringStage: (delayMs: number) => {
      stageDelayMs = delayMs;
    },
    advanceDuringPreparation: (delayMs: number) => {
      preparationDelayMs = delayMs;
    },
    setChangedIdentity: () => {
      changedIdentity = true;
    },
    setProbeFailure: () => {
      probeFails = true;
    },
    setUncheckpointed: () => {
      consumeCheckpoints = false;
    },
    setBinding: () => {
      binding = true;
    },
    clearBinding: () => {
      binding = false;
    },
    setApproved: () => {
      approved = true;
    },
    interruptAfterL1Submission: () => {
      interruptAfterSubmission = true;
    },
    interruptAfterL2Send: () => {
      interruptAfterL2Submission = true;
    },
    interruptBeforeL2Hash: () => {
      interruptBeforeL2Hash = true;
    },
  };
}

test('registers once and reruns from chain state with a fresh sealed probe', async () => {
  const f = fixture();
  assert.equal((await registerHost(input, f.ports)).phase, 'admitted');
  assert.equal((await registerHost(input, f.ports)).phase, 'admitted');
  assert.deepEqual(f.calls, { stage: 1, register: 1, consume: 1, probe: 2 });
});

test('resumes a journaled L1 registration without submitting another', async () => {
  const f = fixture();
  f.interruptAfterL1Submission();
  await assert.rejects(registerHost(input, f.ports), /interrupted/);
  assert.equal(f.records.get(`${input.instanceId}/${teeAddress}`)?.pendingL1RegistrationHash, '0xl1');
  assert.equal(f.records.get(`${input.instanceId}/${teeAddress}`)?.pendingL1RawTransaction, '0xsigned');
  f.setAge(55 * 60 * 1000);
  assert.equal((await registerHost(input, f.ports)).phase, 'admitted');
  assert.equal(f.calls.register, 1);
});

test('uncertain L2 broadcast never triggers an uncontrolled second submission', async () => {
  const f = fixture();
  f.interruptBeforeL2Hash();
  await assert.rejects(registerHost(input, f.ports), /interrupted during L2/);
  assert.ok(f.records.get(`${input.instanceId}/${teeAddress}`)?.l2BroadcastIntentAt);
  await assert.rejects(registerHost(input, f.ports), /broadcast outcome is uncertain/);
  assert.equal(f.calls.consume, 1);
  f.setApproved(); // Chain readback resolves an eventually checkpointed send.
  assert.equal((await registerHost(input, f.ports)).phase, 'admitted');
  assert.equal(f.calls.consume, 1);
});

test('resumes a journaled L2 consume without submitting another', async () => {
  const f = fixture();
  f.interruptAfterL2Send();
  await assert.rejects(registerHost(input, f.ports), /interrupted after L2/);
  assert.equal(f.records.get(`${input.instanceId}/${teeAddress}`)?.pendingL2TransactionHash, '0xl2');
  assert.equal((await registerHost(input, f.ports)).phase, 'admitted');
  assert.equal(f.calls.consume, 1);
});

test('rejects an aged boot document before chain writes', async () => {
  const f = fixture();
  f.setAge(55 * 60 * 1000);
  await assert.rejects(registerHost(input, f.ports), /too old/);
  assert.equal(f.calls.stage, 0);
});

test('resumes an existing Portal binding after the safe L1 window', async () => {
  const f = fixture();
  f.setBinding();
  f.setAge(55 * 60 * 1000);
  assert.equal((await registerHost(input, f.ports)).phase, 'admitted');
  assert.equal(f.calls.stage, 0);
  assert.equal(f.calls.register, 0);
});

test('an L1 journal with missing chain binding cannot trigger a new send or false admission', async () => {
  const f = fixture();
  await registerHost(input, f.ports);
  f.clearBinding();
  f.setAge(55 * 60 * 1000);
  await assert.rejects(registerHost(input, f.ports), /no Portal binding at chain readback/);
  assert.equal(f.calls.register, 1);
  assert.equal(f.calls.stage, 1);
});

test('an expiry during certificate staging prevents a new L1 registration', async () => {
  const f = fixture();
  f.setAge(49 * 60 * 1000);
  f.advanceDuringStage(2 * 60 * 1000);
  await assert.rejects(registerHost(input, f.ports), { name: 'RegistrationWindowExpired' });
  assert.equal(f.calls.stage, 1);
  assert.equal(f.calls.register, 0);
});

test('an expiry while preparing an L1 transaction prevents its broadcast journal', async () => {
  const f = fixture();
  f.setAge(49 * 60 * 1000);
  f.advanceDuringPreparation(2 * 60 * 1000);
  await assert.rejects(registerHost(input, f.ports), { name: 'RegistrationWindowExpired' });
  assert.equal(f.records.get(`${input.instanceId}/${teeAddress}`)?.pendingL1RegistrationHash, undefined);
});

test('requires checkpointed L2 approval', async () => {
  const f = fixture();
  f.setUncheckpointed();
  await assert.rejects(registerHost(input, f.ports), /not checkpointed/);
  assert.equal(f.records.get(`${input.instanceId}/${teeAddress}`)?.phase, 'l1-registered');
});

test('a changed enclave identity prevents admission', async () => {
  const f = fixture();
  let fetches = 0;
  f.ports.host.fetchAttestation = async () => {
    fetches++;
    return fetches === 1 ? attestation : { ...attestation, userData: { ...userData, encPubKeyX: key(9) } };
  };
  await assert.rejects(registerHost(input, f.ports), /changed enclave identity/);
  assert.equal(f.calls.probe, 0);
});

test('a failed sealed response prevents admission', async () => {
  const f = fixture();
  f.setProbeFailure();
  await assert.rejects(registerHost(input, f.ports), /sealed response failed/);
  assert.equal(f.records.get(`${input.instanceId}/${teeAddress}`)?.phase, 'l2-checkpointed');
});

test('holds the L1 sender lease around the L1 sends only, with the attestation deadline', async () => {
  const f = fixture();
  const events: string[] = [];
  const stage = f.ports.portal.stageAttestation.bind(f.ports.portal);
  const consume = f.ports.token.consumeSigner.bind(f.ports.token);
  f.ports.portal.stageAttestation = async doc => {
    events.push('stage');
    await stage(doc);
  };
  f.ports.token.consumeSigner = async (...args) => {
    events.push('consume');
    return await consume(...args);
  };
  let deadline: number | undefined;
  f.ports.l1Lock = {
    async acquire(deadlineMs) {
      deadline = deadlineMs;
      events.push('acquire');
    },
    async release() {
      events.push('release');
    },
  };
  assert.equal((await registerHost(input, f.ports)).phase, 'admitted');
  assert.deepEqual(events, ['acquire', 'stage', 'release', 'consume']);
  assert.equal(deadline, now - 1000 + 50 * 60_000);
});

test('releases the L1 sender lease when an L1 send fails, and resumes the journal without a deadline', async () => {
  const f = fixture();
  const events: (string | number | undefined)[] = [];
  f.ports.l1Lock = {
    async acquire(deadlineMs) {
      events.push('acquire', deadlineMs);
    },
    async release() {
      events.push('release');
    },
  };
  f.interruptAfterL1Submission();
  await assert.rejects(registerHost(input, f.ports), /interrupted/);
  assert.equal((await registerHost(input, f.ports)).phase, 'admitted');
  assert.deepEqual(events, ['acquire', now - 1000 + 50 * 60_000, 'release', 'acquire', undefined, 'release']);
});

test('takes no L1 sender lease when the Portal binding already exists', async () => {
  const f = fixture();
  f.setBinding();
  let acquired = 0;
  f.ports.l1Lock = {
    async acquire() {
      acquired++;
    },
    async release() {},
  };
  assert.equal((await registerHost(input, f.ports)).phase, 'admitted');
  assert.equal(acquired, 0);
});

test('retries with a fresh registration only after the journaled nonce is proven consumed', async () => {
  const f = fixture();
  f.interruptAfterL1Submission();
  await assert.rejects(registerHost(input, f.ports), /interrupted/);
  const events: string[] = [];
  f.ports.l1Lock = {
    async acquire() {
      events.push('acquire');
    },
    async release() {
      events.push('release');
    },
  };
  f.ports.portal.waitForSubmittedRegistration = async hash => {
    throw new L1RegistrationNonceConsumed(hash);
  };
  const save = f.ports.store.save;
  f.ports.store.save = async record => {
    if (!record.pendingL1RegistrationHash && !record.l1) events.push('clear');
    await save(record);
  };
  const register = f.ports.portal.registerTee;
  f.ports.portal.registerTee = async (...args) => {
    events.push('register');
    return register(...args);
  };
  assert.equal((await registerHost(input, f.ports)).phase, 'admitted');
  assert.deepEqual(events, ['acquire', 'clear', 'register', 'release']);
  assert.equal(f.calls.register, 2);
});

test('clears a consumed journal before expiry so the coordinator can abandon the launch', async () => {
  const f = fixture();
  f.interruptAfterL1Submission();
  await assert.rejects(registerHost(input, f.ports), /interrupted/);
  f.setAge(55 * 60_000);
  f.ports.portal.waitForSubmittedRegistration = async hash => {
    throw new L1RegistrationNonceConsumed(hash);
  };
  let releases = 0;
  f.ports.l1Lock = {
    async acquire() {},
    async release() {
      releases++;
    },
  };
  await assert.rejects(registerHost(input, f.ports), { name: 'RegistrationWindowExpired' });
  const record = f.records.get(`${input.instanceId}/${teeAddress}`)!;
  assert.equal(record.pendingL1RegistrationHash, undefined);
  assert.equal(record.pendingL1RawTransaction, undefined);
  assert.equal(canResumeL1(record, undefined, f.ports.verify(attestation, hostRelease), input), false);
  assert.equal(f.calls.register, 1);
  assert.equal(releases, 1);
});

test('recovers a matching replacement binding before clearing a consumed journal or signing again', async () => {
  const f = fixture();
  f.interruptAfterL1Submission();
  await assert.rejects(registerHost(input, f.ports), /interrupted/);
  f.setAge(55 * 60_000);
  f.ports.portal.waitForSubmittedRegistration = async hash => {
    f.setBinding();
    throw new L1RegistrationNonceConsumed(hash);
  };
  assert.equal((await registerHost(input, f.ports)).phase, 'admitted');
  assert.equal(f.calls.register, 1);
  assert.equal(f.calls.stage, 1);
});

test('an uncertain recovery error retains the exact journal and releases the lease without a fresh send', async () => {
  const f = fixture();
  f.interruptAfterL1Submission();
  await assert.rejects(registerHost(input, f.ports), /interrupted/);
  f.ports.portal.waitForSubmittedRegistration = async () => {
    throw new Error('RPC unavailable');
  };
  let releases = 0;
  f.ports.l1Lock = {
    async acquire() {},
    async release() {
      releases++;
    },
  };
  await assert.rejects(registerHost(input, f.ports), /RPC unavailable/);
  const record = f.records.get(`${input.instanceId}/${teeAddress}`)!;
  assert.equal(record.pendingL1RegistrationHash, '0xl1');
  assert.equal(record.pendingL1RawTransaction, '0xsigned');
  assert.equal(f.calls.register, 1);
  assert.equal(releases, 1);
});

test('a failed durable journal clear prevents a fresh registration', async () => {
  const f = fixture();
  f.interruptAfterL1Submission();
  await assert.rejects(registerHost(input, f.ports), /interrupted/);
  f.ports.portal.waitForSubmittedRegistration = async hash => {
    throw new L1RegistrationNonceConsumed(hash);
  };
  const save = f.ports.store.save;
  f.ports.store.save = async record => {
    if (!record.pendingL1RegistrationHash) throw new Error('journal write failed');
    await save(record);
  };
  await assert.rejects(registerHost(input, f.ports), /journal write failed/);
  assert.equal(f.calls.register, 1);
  assert.equal(f.records.get(`${input.instanceId}/${teeAddress}`)?.pendingL1RegistrationHash, '0xl1');
});
