import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { readFileSync } from 'node:fs';
import type { Address, Hex, PublicClient } from 'viem';

import type { DesiredContext } from './context.js';
import { tupleImmutables } from './l1_resources.js';
import { TUPLE_NODES, type TupleInputs } from './l1_tuple.js';
import { DesiredEnvironmentSchema, type LabelToken, type ManagedLabel } from './spec.js';

const A = (n: number): Address => `0x${n.toString(16).padStart(40, '0')}`;
const ROLLUP = A(0x1234);
const ADOPTED_PORTAL = A(0xbeef);
const ADOPTED_TOKEN = A(0xcafe);
const OTHER_TOKEN = A(0xd0d0);
const CODE_HASH: Hex = `0x${'11'.repeat(32)}`;
const ENCLAVE_PCR0 = 'ab'.repeat(48);
const L2_TOKEN: Hex = `0x${'22'.repeat(32)}`;

let l2Inputs: { name: string; symbol: string; decimals: number } | undefined;
let l2Calls: { portal: string; symbol: string }[] = [];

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
  l2TokenResourceId: (version: string, token: string) => `labels/${version}/tokens/${token}/l2/token`,
  predictL2Tuple: (inputs: typeof l2Inputs & { portal: string }) => {
    l2Inputs = inputs;
    l2Calls.push({ portal: inputs!.portal, symbol: inputs!.symbol });
    return Promise.resolve({ inputs, token: { instance: {} }, broadcaster: { instance: {} } });
  },
}));

const { resolveLabel, tokenNetwork } = await import('./resolve.js');

const spec = DesiredEnvironmentSchema.parse(
  JSON.parse(readFileSync(new URL('./fixtures/staging.json', import.meta.url), 'utf8')),
);
const METADATA: Record<Address, { name: string; symbol: string; decimals: number }> = {
  [spec.l1.token.address as Address]: { name: 'Environment', symbol: 'ENV', decimals: 18 },
  [ADOPTED_TOKEN]: { name: 'Adopted', symbol: 'ADO', decimals: 6 },
  [OTHER_TOKEN]: { name: 'Other', symbol: 'OTH', decimals: 6 },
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
  l2Calls = [];
});

describe('a label that adopts a portal', () => {
  it('takes the portal token for every contract that names a token', async () => {
    const resolved = await label(adoptedPortal);
    expect(resolved.inputs.token).toBe(ADOPTED_TOKEN);
    const environment: TupleInputs = { ...resolved.inputs, token: spec.l1.token.address as Address };
    const network = tokenNetwork(resolved, resolved.primary);
    expect(
      moved(
        tupleImmutables(resolved.inputs, resolved.predicted, network, L2_TOKEN),
        tupleImmutables(environment, resolved.predicted, network, L2_TOKEN),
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
    expect(resolved.primary.decimals).toBe(6);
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
    expect(resolved.primary.decimals).toBe(18);
    expect(l2Inputs).toMatchObject({ name: 'Environment', symbol: 'ENV', decimals: 18 });
    expect(
      tupleImmutables(resolved.inputs, resolved.predicted, tokenNetwork(resolved, resolved.primary), L2_TOKEN).portal
        .UNDERLYING,
    ).toBe(spec.l1.token.address);
  });
});

describe('a label with a portal per token', () => {
  const tokens: Record<string, LabelToken> = {
    oth: { ...environmentToken, token: { address: OTHER_TOKEN } },
    dai: environmentToken,
  };

  it('predicts a tuple per token on the shared nodes of the label, the environment token primary', async () => {
    const resolved = await resolveLabel(context(), 'v10', { ...v10, tokens }, ENCLAVE_PCR0);
    expect(resolved.tokens.map(token => token.name)).toEqual(['oth', 'dai']);
    expect(resolved.primary.name).toBe('dai');
    expect(resolved.inputs).toBe(resolved.primary.inputs);
    expect(resolved.predicted).toBe(resolved.primary.predicted);
    const [oth, dai] = resolved.tokens;
    expect(oth.inputs.token).toBe(OTHER_TOKEN);
    expect(dai.inputs.token).toBe(spec.l1.token.address);
    expect(oth.predicted.addresses.portal).not.toBe(dai.predicted.addresses.portal);
    expect(oth.predicted.addresses.depositSubsidy).not.toBe(dai.predicted.addresses.depositSubsidy);
    for (const node of ['portalFactory', 'fpcFunder', 'operationExecutor', 'firstProverProofSubmitter'] as const) {
      expect(oth.predicted.addresses[node]).toBe(dai.predicted.addresses[node]);
    }
    expect(oth.inputs.fundingToken).toBe(spec.l1.token.address);
  });

  it('reads each token for its own decimals and commits each L2 token to its own portal', async () => {
    const resolved = await resolveLabel(context(), 'v10', { ...v10, tokens }, ENCLAVE_PCR0);
    const [oth, dai] = resolved.tokens;
    expect([oth.decimals, dai.decimals]).toEqual([6, 18]);
    expect(resolved.network).not.toHaveProperty('tokenDecimals');
    expect(l2Calls).toEqual([
      { portal: oth.predicted.addresses.portal.toLowerCase(), symbol: 'OTH' },
      { portal: dai.predicted.addresses.portal.toLowerCase(), symbol: 'ENV' },
    ]);
  });
});
