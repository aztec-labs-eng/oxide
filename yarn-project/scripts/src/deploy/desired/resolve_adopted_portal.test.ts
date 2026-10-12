import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { readFileSync } from 'node:fs';
import type { Address, Hex, PublicClient } from 'viem';

import type { DesiredContext } from './context.js';
import { tupleImmutables } from './l1_resources.js';
import { TUPLE_NODES, type TupleInputs } from './l1_tuple.js';
import { DesiredEnvironmentSchema, type ManagedLabel } from './spec.js';

const A = (n: number): Address => `0x${n.toString(16).padStart(40, '0')}`;
const ROLLUP = A(0x1234);
const ADOPTED_PORTAL = A(0xbeef);
const ADOPTED_TOKEN = A(0xcafe);
const CODE_HASH: Hex = `0x${'11'.repeat(32)}`;
const ENCLAVE_PCR0 = 'ab'.repeat(48);
const L2_TOKEN: Hex = `0x${'22'.repeat(32)}`;

let l2Inputs: { name: string; symbol: string; decimals: number } | undefined;

jest.unstable_mockModule('@oxide/oxide-lib/aztec_node_client.js', () => ({
  createNodeClient: () => ({
    getNodeInfo: () =>
      Promise.resolve({
        l1ChainId: 11155111,
        rollupVersion: '1821665230',
        l1ContractAddresses: { registryAddress: spec.l1.aztecRegistry.address, rollupAddress: ROLLUP },
      }),
  }),
}));
jest.unstable_mockModule('./claim_fpc.js', () => ({
  deriveClaimFpcAddress: () => Promise.resolve(`0x${'ab'.repeat(32)}`),
}));
jest.unstable_mockModule('./l2_tuple.js', () => ({
  l2TokenResourceId: (version: string) => `labels/${version}/l2/token`,
  predictL2Tuple: (inputs: typeof l2Inputs) => {
    l2Inputs = inputs;
    return Promise.resolve({ inputs, token: { instance: {} }, broadcaster: { instance: {} } });
  },
}));

const { resolveLabel } = await import('./resolve.js');

const spec = DesiredEnvironmentSchema.parse(
  JSON.parse(readFileSync(new URL('./fixtures/staging.json', import.meta.url), 'utf8')),
);
const METADATA: Record<Address, { name: string; symbol: string; decimals: number }> = {
  [spec.l1.token.address as Address]: { name: 'Environment', symbol: 'ENV', decimals: 18 },
  [ADOPTED_TOKEN]: { name: 'Adopted', symbol: 'ADO', decimals: 6 },
};

let portalCode: Hex;

function context(): DesiredContext {
  const client = {
    getCode: ({ address }: { address: Address }) =>
      Promise.resolve(address.toLowerCase() === ADOPTED_PORTAL ? portalCode : ('0xfe' as Hex)),
    readContract: ({ address, functionName }: { address: Address; functionName: string }) => {
      switch (functionName) {
        case 'getRollup':
          return Promise.resolve(ROLLUP);
        case 'UNDERLYING':
          return Promise.resolve(ADOPTED_TOKEN);
        case 'name':
        case 'symbol':
        case 'decimals':
          return Promise.resolve(METADATA[address.toLowerCase() as Address][functionName]);
        default:
          return Promise.resolve(A(0x9999));
      }
    },
  } as unknown as PublicClient;
  return {
    spec,
    client,
    contracts: { nameRegistry: { address: A(0x7777) }, sipaFactory: { address: A(0x8888) } },
    secret: () => Promise.resolve({ identity: {}, value: () => `0x${'00'.repeat(31)}01` }),
  } as unknown as DesiredContext;
}

const v10 = spec.labels.v10 as ManagedLabel;
const [, environmentToken] = Object.entries(v10.tokens)[0];

/** The label with `existing`, declaring `token` as its one token: the adopted portal's token by default. */
const label = (
  existing?: ManagedLabel['existing'],
  token: Address = existing ? ADOPTED_TOKEN : (environmentToken.token.address as Address),
) =>
  resolveLabel(
    context(),
    'v10',
    { ...v10, tokens: { ado: { ...environmentToken, token: { address: token } } }, ...(existing ? { existing } : {}) },
    ENCLAVE_PCR0,
  );

const adoptedPortal = { portal: { address: ADOPTED_PORTAL, codeHash: CODE_HASH } } as ManagedLabel['existing'];

const moved = (a: Record<string, Record<string, string>>, b: Record<string, Record<string, string>>) =>
  TUPLE_NODES.flatMap(node =>
    Object.keys({ ...a[node], ...b[node] })
      .filter(key => a[node][key] !== b[node][key])
      .map(key => `${node}.${key}`),
  ).sort();

beforeEach(() => {
  portalCode = '0xfe';
  l2Inputs = undefined;
});

describe('a label that adopts a portal', () => {
  it('takes the portal token for every contract that names a token', async () => {
    const resolved = await label(adoptedPortal);
    expect(resolved.inputs.token).toBe(ADOPTED_TOKEN);
    const environment: TupleInputs = { ...resolved.inputs, token: spec.l1.token.address as Address };
    expect(
      moved(
        tupleImmutables(resolved.inputs, resolved.predicted, resolved.network, L2_TOKEN),
        tupleImmutables(environment, resolved.predicted, resolved.network, L2_TOKEN),
      ),
    ).toEqual([
      'depositSubsidy.TOKEN',
      'plainWithdrawalExecutor.ASSET',
      'portal.UNDERLYING',
      'proverSubsidy.TOKEN',
      'withdrawalSubsidy.TOKEN',
    ]);
  });

  it('reads the L2 token metadata and the tuple decimals off the portal token', async () => {
    const resolved = await label(adoptedPortal);
    expect(l2Inputs).toMatchObject({ name: 'Adopted', symbol: 'ADO', decimals: 6 });
    expect(resolved.network.tokenDecimals).toBe(6);
  });

  it('keeps the environment token as the FPC funder input', async () => {
    const resolved = await label(adoptedPortal);
    expect(resolved.inputs.fundingToken).toBe(spec.l1.token.address);
  });

  it('refuses an existing portal whose underlying is not the declared token', async () => {
    await expect(label(adoptedPortal, spec.l1.token.address as Address)).rejects.toThrow(
      `Label v10: the existing portal ${ADOPTED_PORTAL} holds ${ADOPTED_TOKEN}, not the declared token ${spec.l1.token.address}.`,
    );
  });

  it('names an existing portal that holds no code', async () => {
    portalCode = '0x';
    await expect(label(adoptedPortal)).rejects.toThrow(
      `Label v10: the existing portal ${ADOPTED_PORTAL} holds no code.`,
    );
  });
});

describe('a label without an adopted portal', () => {
  it('keeps the environment token everywhere', async () => {
    const resolved = await label();
    expect(resolved.inputs.token).toBe(spec.l1.token.address);
    expect(resolved.network.tokenDecimals).toBe(18);
    expect(l2Inputs).toMatchObject({ name: 'Environment', symbol: 'ENV', decimals: 18 });
    expect(tupleImmutables(resolved.inputs, resolved.predicted, resolved.network, L2_TOKEN).portal.UNDERLYING).toBe(
      spec.l1.token.address,
    );
  });
});
