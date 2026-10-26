import { describe, expect, it } from '@jest/globals';
import { type AbiParameter, type Address, decodeAbiParameters, encodePacked } from 'viem';

import { type Fill, coerceArg, formatValue } from './call_arguments.js';
import { PLACEHOLDERS } from './planner.js';
import type { Registry, RegistryProtocol } from './registry.js';

const DAI: Address = '0x6B175474E89094C44Da98b954EedeAC495271d0F';
const WETH: Address = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';
const USDC: Address = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const RECIPIENT: Address = '0x000000000000000000000000000000000000bEEF';
const EXECUTOR: Address = '0x000000000000000000000000000000000000E8e0';
const HIDDEN: Address = '0x000000000000000000000000000000000000dEaD';
const POOL_ID = `${DAI.toLowerCase()}000000000000000000000001` as const;

const SWAP_INPUT: AbiParameter[] = [
  { name: 'recipient', type: 'address' },
  { name: 'amountIn', type: 'uint256' },
  { name: 'path', type: 'bytes' },
];

const ROUTER: RegistryProtocol = {
  id: 'router',
  name: 'Test router',
  address: '0x0000000000000000000000000000000000000001',
  abi: [],
  actions: [],
  data: { poolId: POOL_ID },
  encodings: { SWAP: SWAP_INPUT },
  commands: { SWAP: 0x00, SWEEP: 0x04 },
};

const REGISTRY: Registry = {
  tokens: [
    { symbol: 'DAI', address: DAI, decimals: 18 },
    { symbol: 'WETH', address: WETH, decimals: 18 },
    { symbol: 'USDC', address: USDC, decimals: 6 },
  ],
  protocols: [ROUTER],
};

function fill(protocol: RegistryProtocol | null = ROUTER): Fill {
  return {
    recipient: RECIPIENT,
    executor: EXECUTOR,
    spendable: 100n,
    deadline: 1_000n,
    registry: REGISTRY,
    protocol: protocol ?? undefined,
    built: new Map(),
  };
}

const bytes: AbiParameter = { name: 'data', type: 'bytes' };
const bytes32: AbiParameter = { name: 'poolId', type: 'bytes32' };

describe('coerceArg for bytes', () => {
  it('refuses hex that the model wrote, for bytes and for bytesN', () => {
    const hidden = encodePacked(['address', 'uint24', 'address'], [DAI, 500, HIDDEN]);

    expect(() => coerceArg(bytes, hidden, fill())).toThrow('the wallet builds every bytes value');
    expect(() => coerceArg(bytes32, POOL_ID, fill())).toThrow('the wallet builds every bytes value');
    expect(() => coerceArg({ name: 'proof', type: 'bytes32[]' }, [POOL_ID], fill())).toThrow('bytes32');
  });

  it('accepts empty bytes', () => {
    expect(coerceArg(bytes, '0x', fill())).toBe('0x');
  });

  it('builds a v3 path from curated tokens and fee tiers, and names it for the review', () => {
    const f = fill();
    const path = coerceArg(bytes, `${PLACEHOLDERS.v3PathPrefix}DAI,500,WETH,3000,USDC`, f);

    expect(path).toBe(
      encodePacked(['address', 'uint24', 'address', 'uint24', 'address'], [DAI, 500, WETH, 3000, USDC]),
    );
    expect(
      formatValue(bytes, path, {
        recipient: RECIPIENT,
        executor: EXECUTOR,
        target: HIDDEN,
        registry: REGISTRY,
        built: f.built,
      }),
    ).toContain('DAI -> 0.05% -> WETH -> 0.3% -> USDC');
  });

  it('refuses a v3 path with a token that is not curated, an unknown fee, or no hop', () => {
    expect(() => coerceArg(bytes, `${PLACEHOLDERS.v3PathPrefix}DAI,500,EVIL`, fill())).toThrow(
      'EVIL is not on the curated',
    );
    expect(() => coerceArg(bytes, `${PLACEHOLDERS.v3PathPrefix}DAI,501,WETH`, fill())).toThrow(
      'not a Uniswap v3 fee tier',
    );
    expect(() => coerceArg(bytes, `${PLACEHOLDERS.v3PathPrefix}DAI`, fill())).toThrow('not a v3 path');
  });

  it('encodes a curated encoding with the placeholder rules inside', () => {
    const encoded = coerceArg(
      bytes,
      {
        $encode: 'SWAP',
        args: [PLACEHOLDERS.recipient, PLACEHOLDERS.spendable, `${PLACEHOLDERS.v3PathPrefix}DAI,100,USDC`],
      },
      fill(),
    );

    const [recipient, amountIn, path] = decodeAbiParameters(SWAP_INPUT, encoded as `0x${string}`);
    expect(recipient).toBe(RECIPIENT);
    expect(amountIn).toBe(100n);
    expect(path).toBe(encodePacked(['address', 'uint24', 'address'], [DAI, 100, USDC]));
  });

  it('refuses a literal address inside an encoding, and an encoding the protocol does not list', () => {
    expect(() => coerceArg(bytes, { $encode: 'SWAP', args: [HIDDEN, '1', '0x'] }, fill())).toThrow(
      'Only placeholders may fill an address',
    );
    expect(() => coerceArg(bytes, { $encode: 'DRAIN', args: [] }, fill())).toThrow('has no encoding "DRAIN"');
  });

  it('packs the command bytes and fills curated data', () => {
    expect(coerceArg(bytes, `${PLACEHOLDERS.commandsPrefix}SWAP,SWEEP`, fill())).toBe('0x0004');
    expect(coerceArg(bytes32, `${PLACEHOLDERS.dataPrefix}poolId`, fill())).toBe(POOL_ID);
    expect(() => coerceArg(bytes32, `${PLACEHOLDERS.dataPrefix}other`, fill())).toThrow('has no data "other"');
  });

  it('gives a Tier B call no protocol data, encodings or commands', () => {
    expect(() => coerceArg(bytes32, `${PLACEHOLDERS.dataPrefix}poolId`, fill(null))).toThrow('Only a curated protocol');
    expect(() => coerceArg(bytes, `${PLACEHOLDERS.commandsPrefix}SWAP`, fill(null))).toThrow('Only a curated protocol');
  });
});

describe('coerceArg for tuples and integers', () => {
  const params: AbiParameter = {
    name: 'params',
    type: 'tuple',
    components: [
      { name: 'tokenIn', type: 'address' },
      { name: 'fee', type: 'uint24' },
      { name: 'tickLower', type: 'int24' },
      { name: 'unused', type: 'address' },
    ],
  };

  it('fills a tuple from an object keyed by field name, with the placeholder rules in each field', () => {
    const value = coerceArg(
      params,
      { tokenIn: `${PLACEHOLDERS.tokenPrefix}DAI`, fee: '500', tickLower: '-887270', unused: PLACEHOLDERS.none },
      fill(),
    );

    expect(value).toEqual({
      tokenIn: DAI,
      fee: 500n,
      tickLower: -887270n,
      unused: '0x0000000000000000000000000000000000000000',
    });
  });

  it('refuses a literal address in a tuple field, an unknown field, and a missing field', () => {
    expect(() =>
      coerceArg(params, { tokenIn: HIDDEN, fee: '500', tickLower: '0', unused: PLACEHOLDERS.none }, fill()),
    ).toThrow('Only placeholders may fill an address');
    expect(() =>
      coerceArg(params, { tokenIn: '$TOKEN:DAI', fee: '500', tickLower: '0', unused: '$NONE', extra: '1' }, fill()),
    ).toThrow('has no field extra');
    expect(() => coerceArg(params, { tokenIn: '$TOKEN:DAI', fee: '500' }, fill())).toThrow('needs the fields');
  });

  it('checks the range of each integer type', () => {
    expect(coerceArg({ name: 'tick', type: 'int24' }, '-8388608', fill())).toBe(-8388608n);
    expect(() => coerceArg({ name: 'tick', type: 'int24' }, '-8388609', fill())).toThrow('between');
    expect(() => coerceArg({ name: 'fee', type: 'uint24' }, '16777216', fill())).toThrow('between');
    expect(() => coerceArg({ name: 'amount', type: 'uint256' }, '-1', fill())).toThrow('non-negative');
  });

  it('fills request data that the wallet resolved, and only for the names the protocol declares', () => {
    const proof = [POOL_ID];
    const f = { ...fill({ ...ROUTER, requestData: ['proof'] }), requestData: { proof } };

    expect(coerceArg({ name: 'proof', type: 'bytes32[]' }, `${PLACEHOLDERS.dataPrefix}proof`, f)).toEqual(proof);
    expect(() => coerceArg({ name: 'proof', type: 'bytes32[]' }, `${PLACEHOLDERS.dataPrefix}proof`, fill())).toThrow(
      'has no data "proof"',
    );
  });
});
