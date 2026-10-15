import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { FunctionSelector } from '@aztec-labs/stdlib/abi';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { broadcastsSipa, discoveryWaitMs, relayerRefreshMs, reserveSmokeSipa } from '../names/names_smoke.js';

// The L1 operation the 007 relayer executed for the smoke deposit: a Multicall3 deploy-and-sweep of the SIPA below,
// taken from its OperationExecutor.execute call (Sepolia tx 0x4f1a8039…2970).
const operation = Buffer.from(
  '82ad56cb00000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000' +
    '0000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000040' +
    '00000000000000000000000000000000000000000000000000000000000001800000000000000000000000005795ad2425b4' +
    '14a10a37220b643ffd1a53224f04000000000000000000000000000000000000000000000000000000000000000100000000' +
    '0000000000000000000000000000000000000000000000000000006000000000000000000000000000000000000000000000' +
    '000000000000000000a45cc099b9000000000000000000000000d1c430d4adb3513ba3aeff6a843ff5af7e3efbfb40c82ada' +
    'db757a38f6c9d9d40d6c2b0b29941660c667898f9b95d3144566588000a74d240f182de7fedeadf1ac7e3982b0a651f6f0df' +
    '071ed863220a9991a1e8000000000000000000000000000000000000000000000000000000006c9467ce0000000000000000' +
    '0000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000' +
    '0000000000000000000000000000ef44f5c5454517061ef2a5a043342520313f096500000000000000000000000000000000' +
    '0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000600000' +
    '0000000000000000000000000000000000000000000000000000000000e497a3ca520000000000000000000000006b9ef1a0' +
    '89feeff90695ac7cf19be39f4b8a0334000000000000000000000000732b6cfd0c7e0092a9b1e05d27883b92b8994a7a0000' +
    '0000000000000000000000000000000000000000000000000000000000800000000000000000000000000000000000000000' +
    '0000000000000000000000c000000000000000000000000000000000000000000000000000000000000000202b9c2494d997' +
    '89c2aa9534bf3b83d29869618f6bc2820f2771bdd0ba3325f716000000000000000000000000000000000000000000000000' +
    '000000000000000000000000000000000000000000000000000000000000000000000000',
  'hex',
);
const sipa = '0xef44f5c5454517061ef2a5a043342520313f0965';
const multicall = '0xcA11bde05977b3631167028862bE2a173976CA11';
const broadcaster = AztecAddress.fromStringUnsafe(`0x${'07'.repeat(32)}`);

// The Broadcaster's l1_operation_event() arguments: target, payout token, byte length, condition, then the calldata
// as big-endian 31-byte chunks (oxide-lib encodeL1OperationCalldata).
function eventCall(
  selector: FunctionSelector,
  target: string,
  calldata: Buffer,
  contract = broadcaster,
  conditionRecipient = `0x${'0'.repeat(40)}`,
  conditionKind = 0n,
) {
  const chunks: Fr[] = [];
  for (let at = 0; at < calldata.length; at += 31) {
    chunks.push(
      Fr.fromBuffer(Buffer.concat([Buffer.alloc(1), calldata.subarray(at, at + 31), Buffer.alloc(31)]).subarray(0, 32)),
    );
  }
  const address = (value: string) => Fr.fromString(`0x${value.slice(2).padStart(64, '0')}`);
  return {
    request: { contractAddress: contract },
    calldata: [
      selector.toField(),
      address(target),
      address(`0x${'1'.repeat(40)}`),
      new Fr(BigInt(calldata.length)),
      new Fr(conditionKind),
      Fr.ZERO,
      address(conditionRecipient),
      ...chunks,
    ],
  };
}

function tx(...calls: ReturnType<typeof eventCall>[]) {
  return { getPublicCallRequestsWithCalldata: () => calls } as unknown as Parameters<typeof broadcastsSipa>[0];
}

test('a watcher broadcast is matched to its SIPA from the operation target or calldata', async () => {
  const selector = await FunctionSelector.fromSignature('l1_operation_event()');
  assert.equal(broadcastsSipa(tx(eventCall(selector, multicall, operation)), broadcaster, selector, sipa), true);
  assert.equal(
    broadcastsSipa(
      tx(eventCall(selector, sipa, Buffer.from('a9059cbb', 'hex'))),
      broadcaster,
      selector,
      sipa.toUpperCase().replace('0X', '0x'),
    ),
    true,
  );
  assert.equal(
    broadcastsSipa(tx(eventCall(selector, multicall, operation)), broadcaster, selector, `0x${'2'.repeat(40)}`),
    false,
  );
  const other = AztecAddress.fromStringUnsafe(`0x${'08'.repeat(32)}`);
  assert.equal(
    broadcastsSipa(tx(eventCall(selector, multicall, operation, other)), broadcaster, selector, sipa),
    false,
  );
  const otherSelector = await FunctionSelector.fromSignature('other_event()');
  assert.equal(broadcastsSipa(tx(eventCall(otherSelector, multicall, operation)), broadcaster, selector, sipa), false);
});

test('a subsidised watcher broadcast is matched to its balance condition recipient', async () => {
  const selector = await FunctionSelector.fromSignature('l1_operation_event()');
  const subsidy = '0x5cb4bf5ea6fe355c399ed85f5cb26170de7994be';
  const opaqueCalldata = Buffer.from('c90e33b5', 'hex');
  const balanceCall = eventCall(selector, subsidy, opaqueCalldata, broadcaster, sipa, 1n);
  assert.equal(broadcastsSipa(tx(balanceCall), broadcaster, selector, sipa), true);
  assert.equal(
    broadcastsSipa(tx(eventCall(selector, subsidy, opaqueCalldata, broadcaster, sipa)), broadcaster, selector, sipa),
    false,
  );
  assert.equal(
    broadcastsSipa(
      tx(eventCall(selector, subsidy, opaqueCalldata, broadcaster, `0x${'2'.repeat(40)}`, 1n)),
      broadcaster,
      selector,
      sipa,
    ),
    false,
  );
});

test('a smoke retry cannot fund the same SIPA after its deposit state is cleared', () => {
  const first = '0xE6e06b426A2Cf180FFA2301F9b59691AcDf3cac3';
  const fresh = '0xe205972d40F238a15dBE9524A8deCb7C2d568c47';
  const usedSipas = reserveSmokeSipa({}, first);
  assert.throws(
    () => reserveSmokeSipa({ usedSipas }, first.toLowerCase() as typeof first),
    /already funded or reserved/,
  );
  assert.deepEqual(reserveSmokeSipa({ usedSipas }, fresh), [first, fresh]);
  assert.throws(() => reserveSmokeSipa({ deposit: { sipa: first } }, first), /already funded or reserved/);
});

test('discovery wait applies only to a serving relayer absent from its verified snapshot', () => {
  const ref = { path: 'deployments/relayer/rly-a/revision.json', sha256: 'a'.repeat(64) };
  assert.equal(discoveryWaitMs(undefined, false), 0);
  assert.equal(discoveryWaitMs(ref, true), 0);
  assert.equal(discoveryWaitMs(ref, false), relayerRefreshMs);
});
