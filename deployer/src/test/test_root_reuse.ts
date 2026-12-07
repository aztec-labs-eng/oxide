import { loadProject, transactionFor } from 'etherplan';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { encodeFunctionData, keccak256, toHex } from 'viem';

import type { BridgeSeedDocument } from '../bridge/parse_bridge_seed.js';
import { portalTerms, portalVariables, predictPortal } from '../bridge/portal_binding.js';
import { bridgeFactoryVariables } from '../bridge_factory/prepare_bridge_factory_inputs.js';
import { predictBridgeFactory } from '../deployment/prepare_root_bindings.js';
import { requireRootPredictions, rootResources } from '../deployment/prepare_root_inputs.js';
import { ethpvars, root } from '../lib/commands.js';
import { pcr0Hash } from '../lib/release_schema.js';
import { chain, hex, hostPcr0, l2 as testL2, seed } from './fixtures.js';

type Json = Record<string, unknown>;

const environment = 'dev';
const factoryId = 'bfc-v1';
const l2 = { ...testL2, inbox: hex('3', 40), outbox: hex('4', 40) };
// The bridges of the root, each on its own underlying token, with its Portal and its L2 token.
const bridges = ['a', 'b'].map(digit => ({
  key: `dai${digit}`,
  bridgeId: `brg-dai${digit}-v1`,
  portal: hex(digit, 40),
  l2Token: hex(digit, 64),
  document: {
    deployment: { ...seed, underlyingAddress: hex(digit, 40) },
    token: { name: 'Oxide Dev', symbol: 'OXIDE', decimals: 18 },
  } as BridgeSeedDocument,
}));

// The root variables of the bridge factory and of `bridges`, with Portals that name no DepositAuth.
function rootVariables(): Json {
  return {
    ...bridgeFactoryVariables({
      environment,
      id: factoryId,
      seed: { rollupVersion: l2.rollupVersion },
      chain,
      l2,
      owner: hex('8', 40),
      pcr0Hash: pcr0Hash(hostPcr0),
    }),
    bridges: Object.fromEntries(
      bridges.map(bridge => [
        bridge.key,
        portalVariables(
          environment,
          bridge.bridgeId,
          bridge.document,
          { portal: bridge.portal, portalCodeHash: hex('1', 64), l2Token: bridge.l2Token },
          undefined,
        ),
      ]),
    ),
  };
}

function withVarFile<T>(use: (file: string) => Promise<T>): Promise<T> {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'oxide-root-reuse-'));
  const file = path.join(directory, 'root.ethpvars');
  writeFileSync(file, ethpvars(rootVariables()));
  return use(file).finally(() => rmSync(directory, { recursive: true, force: true }));
}

// The logical ID that Etherplan gives a resource of a keyed module instance.
const resourceId = (module: string, key: string, name: string) =>
  `module2_${module.length}_${module}_k${key.length}_${key}_${name}`;

test('the slim root keeps the module calls, keys, logical IDs, salts and inputs of the contracts that stay', async () => {
  await withVarFile(async file => {
    const { spec } = await loadProject(path.join(root, 'etherplan/deployment/main.ethp'), {
      workspace: 'default',
      varFiles: [file],
    });
    const keys = bridges.map(bridge => bridge.key).sort();
    assert.deepEqual(
      spec.modules!.instances.map(item => JSON.stringify(item.path)).sort(),
      [
        JSON.stringify(['bridgeFactory']),
        ...keys.flatMap(key => [JSON.stringify(['bridge', { key }]), JSON.stringify(['portal', { key }])]),
      ].sort(),
    );
    for (const bridge of bridges) {
      const { key } = bridge;
      const instance = spec.modules!.instances.find(item => item.path[0] === 'bridge' && (item.path[1] as { key: string }).key === key)!;
      assert.deepEqual(instance.resources, {
        contract: { firstProverProofSubmitter: `contract:${resourceId('bridge', key, 'firstProverProofSubmitter')}` },
        external: { underlying: `external:${resourceId('bridge', key, 'underlying')}` },
        call: {},
      });
      const mixer = `oxide/${environment}/${bridge.bridgeId}`;
      const contract = (name: string) => spec.contracts.find(item => item.id === resourceId('bridge', key, name))!;
      const submitter = contract('firstProverProofSubmitter');
      assert.deepEqual(submitter.saltDerivation, { mixer }, key);
      assert.equal(submitter.salt, keccak256(toHex(mixer)), key);
      assert.deepEqual(submitter.args, [l2.rollup]);
    }
  });
});

const artifacts = path.join(root, 'dist/l1_contracts/artifacts');

test(
  "the deployPortal call of the root creates the Portal that the DepositAuth of each bridge's variables predicts",
  { skip: existsSync(path.join(artifacts, 'OxidePortal.sol/OxidePortal.json')) ? false : 'needs dist/l1_contracts' },
  async () => {
    const { document } = bridges[0]!;
    const { bridges: _bridges, ...common } = rootVariables();
    const directory = mkdtempSync(path.join(os.tmpdir(), 'oxide-deposit-auth-root-'));
    try {
      const predicted = await predictBridgeFactory(common as Parameters<typeof predictBridgeFactory>[0], directory);
      const binding = (factoryDepositAuth: string | undefined) => ({
        ...predictPortal(
          predicted.addresses,
          portalTerms(document.deployment, predicted.addresses.portalFactory, factoryDepositAuth),
        ),
        portalCodeHash: `0x${'1'.repeat(64)}`,
        factoryDepositAuth,
      });
      // Two bridges on one underlying token: one names a DepositAuth, and one names none.
      const bound = { auth: binding(`0x${'d'.repeat(64)}`), none: binding(undefined) };
      const file = path.join(directory, 'root.ethpvars');
      writeFileSync(
        file,
        ethpvars({
          ...common,
          bridges: Object.fromEntries(
            Object.entries(bound).map(([key, value]) => [
              key,
              portalVariables(
                environment,
                `brg-${key}-v1`,
                document,
                { ...value, l2Token: `0x${'7'.repeat(64)}` },
                value.factoryDepositAuth,
              ),
            ]),
          ),
        }),
      );
      const { spec, resources } = await rootResources(file);
      const bindings = (portals: Record<string, ReturnType<typeof binding>>) => ({
        bridgeFactory: predicted.bridgeFactory,
        bridges: Object.fromEntries(
          Object.entries(portals).map(([key, value]) => [
            key,
            { portal: value.portal, portalInitcodeHash: value.initcodeHash, portalCodeHash: value.portalCodeHash },
          ]),
        ),
      });
      requireRootPredictions(spec, resources, bindings(bound), common as never);
      // The call's own ABI encodes the deployPortal of the PortalFactory.
      const factoryAbi = JSON.parse(readFileSync(path.join(artifacts, 'PortalFactory.sol/PortalFactory.json'), 'utf8')).abi;
      const calls = resources.flatMap(item => (item.kind === 'call' && item.method === 'deployPortal' ? [item] : []));
      assert.equal(calls.length, 2);
      for (const call of calls)
        assert.equal(
          transactionFor(call).data,
          encodeFunctionData({ abi: factoryAbi, functionName: 'deployPortal', args: call.args as never }),
        );
      // A Portal for another DepositAuth has another address, so the call of the root does not create it.
      assert.throws(
        () =>
          requireRootPredictions(
            spec,
            resources,
            bindings({ ...bound, none: binding(`0x${'f'.repeat(64)}`) }),
            common as never,
          ),
        /Portal none differs from its prediction/,
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);
