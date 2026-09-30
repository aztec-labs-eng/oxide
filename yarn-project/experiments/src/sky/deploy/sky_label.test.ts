/**
 * The label fragment is what an operator pastes into a managed label, so its shape is checked against the schema
 * the pipeline validates the label with.
 *
 * The pipeline does not publish `./deploy/desired/spec.js`, so `ManagedLabelSchema` itself cannot be imported and the
 * checks below restate its regexes: `Address` (lowercased 20-byte hex), `Field` (lowercased 32-byte hex, which is
 * `codeHash` on an existing contract), and the check name and value of an `existing` entry. Keep them in step with
 * `scripts/src/deploy/desired/spec.ts`.
 *
 * `sky_label.pipeline.test.ts` merges the fragment over the pipeline's own expectations, from `tupleImmutables` in
 * `scripts/src/deploy/desired/l1_resources.ts`, and compares the result with what the layer builds.
 */
import { describe, expect, it } from '@jest/globals';
import type { Address, Hex } from 'viem';

import { skyLabelBindingWrites, skyLabelFragment, skyLabelNotes } from './sky_label.js';
import { MAINNET_SKY_ADDRESSES, predictSkyLayer } from './sky_layer.js';
import type { SkyLayerEnvironment, SkyLayerInputs, SkyLayerMap, SkyLayerSnapshot } from './sky_layer.js';

/** The `Address` schema of `spec.ts`, after its lowercasing transform. */
const ADDRESS = /^0x[0-9a-f]{40}$/;
/** The `Field` schema of `spec.ts`: the `codeHash` of an existing contract. */
const FIELD = /^0x[0-9a-f]{64}$/;
/** `checks`: an identifier name, and a hex or decimal value. */
const CHECK_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CHECK_VALUE = /^(0x[0-9a-fA-F]+|[0-9]+)$/;

const DAI = MAINNET_SKY_ADDRESSES.dai;
const FPC_FUNDER = '0x2222222222222222222222222222222222222222' as Address;
const DAI_PORTAL = '0xd0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0' as Address;

const INPUTS: SkyLayerInputs = {
  chainId: 1n,
  dai: DAI,
  daiPortal: DAI_PORTAL,
  fpcFunder: FPC_FUNDER,
  rate: 500_000_000_000_000_000n,
  globalLimit: 45_000_000_000_000_000_000_000n,
  owner: '0x3333333333333333333333333333333333333333',
  registry: '0x4444444444444444444444444444444444444444',
  rollup: '0xb1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1',
  rollupVersion: 7n,
  certManager: '0x7777777777777777777777777777777777777777',
  nitroValidator: '0x8888888888888888888888888888888888888888',
  verifiers: {
    frozenNotes: '0xa1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1',
    frozenDeposit: '0xa2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2',
    unprocessedDeposit: '0xa3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3',
  },
  priceFeed: '0x6666666666666666666666666666666666666666',
  saltNamespace: 'staging/sky-1',
};

const ENVIRONMENT: SkyLayerEnvironment = {
  rollup: INPUTS.rollup,
  fpcFunder: { codeHash: `0x${'cd'.repeat(32)}` as Hex },
};

/** A snapshot with stand-in code hashes: the fragment's shape does not depend on what the chain answers. */
function layer(inputs: SkyLayerInputs = INPUTS): SkyLayerSnapshot {
  const prediction = predictSkyLayer(inputs);
  const codeHashes = Object.fromEntries(
    prediction.nodes.map((node, index) => [node, `0x${(index + 1).toString(16).padStart(64, 'e')}`]),
  ) as SkyLayerMap<Hex>;
  return { prediction, codeHashes, environment: ENVIRONMENT };
}

describe('the Sky label fragment', () => {
  const snapshot = layer();
  const fragment = skyLabelFragment(snapshot);
  const a = snapshot.prediction.addresses;
  const route = snapshot.prediction.route;

  it('carries nothing but the `existing` block of a managed label', () => {
    expect(Object.keys(fragment)).toEqual(['existing']);
  });

  it('binds exactly the four contracts of the design', () => {
    expect(Object.keys(fragment.existing)).toEqual([
      'portal',
      'plainWithdrawalExecutor',
      'withdrawalSubsidy',
      'fpcFunder',
    ]);
  });

  it('satisfies the existing-contract schema of the desired environment', () => {
    for (const contract of Object.values(fragment.existing)) {
      expect(Object.keys(contract).every(key => ['address', 'checks', 'codeHash'].includes(key))).toBe(true);
      expect(contract.address).toMatch(ADDRESS);
      expect(BigInt(contract.address)).not.toBe(0n);
      expect(contract.codeHash).toMatch(FIELD);
      for (const [name, value] of Object.entries(contract.checks ?? {})) {
        expect(name).toMatch(CHECK_NAME);
        expect(value).toMatch(CHECK_VALUE);
        expect(value).toBe(value.toLowerCase());
      }
    }
  });

  it('binds the sUSDS portal with no check, so the pipeline checks it against the label', () => {
    expect(fragment.existing.portal).toEqual({
      address: a.sUsdsPortal.toLowerCase(),
      codeHash: snapshot.codeHashes.sUsdsPortal,
    });
  });

  it('binds the Sky executor as the plain executor and overrides only its payout token', () => {
    expect(fragment.existing.plainWithdrawalExecutor).toEqual({
      address: a.skyWithdrawalExecutor.toLowerCase(),
      codeHash: snapshot.codeHashes.skyWithdrawalExecutor,
      checks: { ASSET: DAI.toLowerCase() },
    });
  });

  it('binds the withdrawal subsidy and overrides only its token', () => {
    expect(fragment.existing.withdrawalSubsidy).toEqual({
      address: a.withdrawalSubsidy.toLowerCase(),
      codeHash: snapshot.codeHashes.withdrawalSubsidy,
      checks: { TOKEN: DAI.toLowerCase() },
    });
  });

  it("binds the DAI deployment's FPC funder on mainnet with no check", () => {
    expect(fragment.existing.fpcFunder).toEqual({ address: FPC_FUNDER, codeHash: ENVIRONMENT.fpcFunder.codeHash });
  });

  it('overrides only the getters whose value differs from what the pipeline expects for an sUSDS label', () => {
    const labelToken = route.sUsds.toLowerCase();
    const overrides = Object.fromEntries(
      Object.entries(fragment.existing).map(([node, contract]) => [node, contract.checks ?? {}]),
    );
    expect(overrides).toEqual({
      portal: {},
      plainWithdrawalExecutor: { ASSET: DAI.toLowerCase() },
      withdrawalSubsidy: { TOKEN: DAI.toLowerCase() },
      fpcFunder: {},
    });
    expect(Object.values(overrides).flatMap(Object.values)).not.toContain(labelToken);
  });

  it('lists the withdrawal subsidy bindings in the names the pipeline gives them', () => {
    expect(skyLabelBindingWrites()).toEqual([
      'withdrawalSubsidy.setFlowPricing(Withdrawal)',
      'withdrawalSubsidy.setFlowPricing(FrozenNotesRefund)',
      'withdrawalSubsidy.setFlowPricing(FrozenDepositRefund)',
      'withdrawalSubsidy.setFlowPricing(UnprocessedDepositRefund)',
    ]);
    const owner = '0x9999999999999999999999999999999999999999';
    expect(skyLabelBindingWrites(owner).at(-1)).toBe(`withdrawalSubsidy.owner = ${owner}`);
  });

  it('tells the operator what no fragment can say', () => {
    const notes = skyLabelNotes(snapshot).join('\n');
    expect(notes).toContain('claimFpc');
    expect(notes).toContain('`fpcFundingCut` to 0');
    expect(notes).toContain('`caps` to `{ "rate": "500000000000000000", "globalLimit": "45000000000000000000000" }`');
    expect(notes).toContain('`rollupVersion` to "7"');
    expect(notes).toContain('`bindingWrites`');
    expect(notes).toContain('withdrawalSubsidy.setFlowPricing(UnprocessedDepositRefund)');
    expect(notes).toContain('`withdrawalSubsidy.owner = <postDeployOwner>`');
  });

  it('overrides the testnet FPC funder token off mainnet, where the layer builds the route itself', () => {
    const mock = layer({ ...INPUTS, chainId: 11155111n, dai: '0xd1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1' });
    const existing = skyLabelFragment(mock).existing;
    const dai = mock.prediction.inputs.dai.toLowerCase();
    expect(existing.portal.checks).toBeUndefined();
    expect(existing.plainWithdrawalExecutor.checks).toEqual({ ASSET: dai });
    expect(existing.withdrawalSubsidy.checks).toEqual({ TOKEN: dai });
    expect(existing.fpcFunder.checks).toEqual({ TESTNET_TOKEN: dai });
  });
});
