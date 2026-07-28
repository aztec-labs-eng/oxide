import {
  type Call,
  type PackedUserOperation,
  buildUserOp,
  encodeAddAuthKey,
  encodeExecuteBatch,
  encodeSetData,
  encodeUpdateUserL2Address,
  encodeUserSignup,
} from '@oxide/l1-contracts';

import { describe, expect, it } from '@jest/globals';
import { type Address, type Hex, encodeAbiParameters, encodeFunctionData, pad, parseAbiParameters } from 'viem';

import { HttpError } from '../../errors.js';
import { type SponsorshipPolicy, assertSponsorable } from './sponsorship_policy.js';

const SENDER: Address = '0x1111111111111111111111111111111111111111';
const REGISTRY: Address = '0x2222222222222222222222222222222222222222';
const OUTSIDER: Address = '0x3333333333333333333333333333333333333333';

const POLICY: SponsorshipPolicy = { accountRegistry: REGISTRY, maxCallsPerOp: 4 };

const R1_KEY = { qx: pad('0xaa', { size: 32 }), qy: pad('0xbb', { size: 32 }) };

function op(callData: Hex, sender: Address = SENDER): PackedUserOperation {
  return buildUserOp({ sender, nonce: 0n, callData });
}

function opWithBatch(calls: Call[], sender: Address = SENDER): PackedUserOperation {
  return op(encodeExecuteBatch(calls), sender);
}

describe('assertSponsorable', () => {
  describe('accepts the operations the client actually sends', () => {
    it('installs an r1 key on the sender itself', () => {
      const calls = [{ target: SENDER, value: 0n, data: encodeAddAuthKey(R1_KEY, '0x') }];
      expect(() => assertSponsorable(opWithBatch(calls), POLICY)).not.toThrow();
    });

    it('signs the user up on the registry', () => {
      const user = {
        userAddress: SENDER,
        nameHash: pad('0xcc', { size: 32 }),
        l2Address: pad('0xdd', { size: 32 }),
        rollupVersion: 1n,
        stealthPublicKey: { x: pad('0xee', { size: 32 }), y: pad('0xff', { size: 32 }) },
        resolver: OUTSIDER,
      };
      const domainAuth = { nonce: 1n, deadline: 2n, signature: pad('0x01', { size: 65 }) };
      const calls = [{ target: REGISTRY, value: 0n, data: encodeUserSignup(user as never, domainAuth as never) }];
      expect(() => assertSponsorable(opWithBatch(calls), POLICY)).not.toThrow();
    });

    it('updates the L2 address on the registry', () => {
      const data = encodeUpdateUserL2Address(pad('0xab', { size: 32 }), 7n);
      expect(() => assertSponsorable(opWithBatch([{ target: REGISTRY, value: 0n, data }]), POLICY)).not.toThrow();
    });

    it('accepts a multi-call batch within the limit', () => {
      const calls: Call[] = [
        { target: SENDER, value: 0n, data: encodeAddAuthKey(R1_KEY, '0x') },
        { target: SENDER, value: 0n, data: encodeSetData(pad('0x01', { size: 32 }), '0xdead') },
      ];
      expect(() => assertSponsorable(opWithBatch(calls), POLICY)).not.toThrow();
    });

    it('matches targets irrespective of address casing', () => {
      const calls = [
        {
          target: REGISTRY.toUpperCase().replace('0X', '0x') as Address,
          value: 0n,
          data: encodeUpdateUserL2Address(pad('0xab', { size: 32 }), 7n),
        },
      ];
      expect(() => assertSponsorable(opWithBatch(calls), POLICY)).not.toThrow();
    });
  });

  describe('rejects anything else', () => {
    it('rejects a call to an unrelated target', () => {
      const calls = [{ target: OUTSIDER, value: 0n, data: encodeUpdateUserL2Address(pad('0xab', { size: 32 }), 7n) }];
      expect(() => assertSponsorable(opWithBatch(calls), POLICY)).toThrow(/targets 0x3333/);
    });

    it('rejects value-bearing calls', () => {
      const calls = [{ target: SENDER, value: 1n, data: encodeAddAuthKey(R1_KEY, '0x') }];
      expect(() => assertSponsorable(opWithBatch(calls), POLICY)).toThrow(/moves 1 wei/);
    });

    it('rejects a registry selector aimed at the account', () => {
      const data = encodeUpdateUserL2Address(pad('0xab', { size: 32 }), 7n);
      expect(() => assertSponsorable(opWithBatch([{ target: SENDER, value: 0n, data }]), POLICY)).toThrow(
        /not allowed on the account/,
      );
    });

    it('rejects an account selector aimed at the registry', () => {
      const calls = [{ target: REGISTRY, value: 0n, data: encodeAddAuthKey(R1_KEY, '0x') }];
      expect(() => assertSponsorable(opWithBatch(calls), POLICY)).toThrow(/not allowed on the registry/);
    });

    it('rejects a resolver-scoped registry write', () => {
      const data = encodeFunctionData({
        abi: [{ type: 'function', name: 'updateResolverURL', inputs: [{ type: 'string' }], outputs: [] }],
        args: ['https://evil.example'],
      });
      expect(() => assertSponsorable(opWithBatch([{ target: REGISTRY, value: 0n, data }]), POLICY)).toThrow(
        /not allowed on the registry/,
      );
    });

    it('rejects a nested execute that would smuggle a batch past the target checks', () => {
      const inner = encodeExecuteBatch([{ target: OUTSIDER, value: 0n, data: '0xdeadbeef' }]);
      expect(() => assertSponsorable(opWithBatch([{ target: SENDER, value: 0n, data: inner }]), POLICY)).toThrow(
        /not allowed on the account/,
      );
    });

    it('rejects callData that is not an execute call', () => {
      expect(() => assertSponsorable(op(encodeAddAuthKey(R1_KEY, '0x')), POLICY)).toThrow(/not sponsorable/);
    });

    it('rejects an unsupported ERC-7821 mode', () => {
      const executionData = encodeAbiParameters(parseAbiParameters('(address target,uint256 value,bytes data)[]'), [
        [{ target: SENDER, value: 0n, data: encodeAddAuthKey(R1_KEY, '0x') }],
      ]);
      const callData = encodeFunctionData({
        abi: [
          {
            type: 'function',
            name: 'execute',
            inputs: [{ type: 'bytes32' }, { type: 'bytes' }],
            outputs: [],
            stateMutability: 'payable',
          },
        ],
        args: [pad('0x03', { size: 32, dir: 'right' }), executionData],
      });
      expect(() => assertSponsorable(op(callData), POLICY)).toThrow(/unsupported ERC-7821 mode/);
    });

    it('rejects an empty batch', () => {
      expect(() => assertSponsorable(opWithBatch([]), POLICY)).toThrow(/empty batch/);
    });

    it('rejects a batch over the call limit', () => {
      const call = { target: SENDER, value: 0n, data: encodeAddAuthKey(R1_KEY, '0x') };
      expect(() => assertSponsorable(opWithBatch(Array(5).fill(call)), POLICY)).toThrow(/exceeds the 4-call limit/);
    });

    it('rejects a call with no selector', () => {
      expect(() => assertSponsorable(opWithBatch([{ target: SENDER, value: 0n, data: '0x' }]), POLICY)).toThrow(
        /carries no selector/,
      );
    });

    it('rejects with a 403', () => {
      const calls = [{ target: OUTSIDER, value: 0n, data: '0xdeadbeef' as Hex }];
      expect(() => assertSponsorable(opWithBatch(calls), POLICY)).toThrow(HttpError);
      try {
        assertSponsorable(opWithBatch(calls), POLICY);
      } catch (err) {
        expect((err as HttpError).status).toBe(403);
      }
    });
  });
});
