import { loadProject } from 'etherplan';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { keccak256, toHex } from 'viem';

import { readSeedDocument } from '../bridge/parse_bridge_seed.js';
import { verifiedPortalBinding } from '../bridge/portal_binding.js';
import { bridgeVariables, verifiedBridgeVariables } from '../bridge/prepare_bridge_inputs.js';
import { bridgeFactorySeedFile, parseBridgeFactorySeedDocument } from '../bridge_factory/parse_bridge_factory_seed.js';
import { bridgeFactoryVariables } from '../bridge_factory/prepare_bridge_factory_inputs.js';
import { predictBridgeFactory } from '../deployment/prepare_root_bindings.js';
import {
  requireRootPredictions,
  rootResources,
  verifiedPortalFactoryRecord,
} from '../deployment/prepare_root_inputs.js';
import { ethpvars, root } from '../lib/commands.js';
import { environmentChain } from '../lib/environment.js';
import { pcr0Hash } from '../lib/release_schema.js';

type Json = Record<string, unknown>;

// The v6-prod deployment dep-v6 as its bridges file lists it when Oxide stopped publishing apps. Its root predates the
// split, so the addresses below are the live contracts that the slim root must keep.
const prod = (
  JSON.parse(readFileSync(path.join(root, 'deployer/src/test/fixtures/v6-prod-bridges-releases.json'), 'utf8')) as {
    deployments: Json[];
  }
).deployments.find(item => item.deploymentId === 'dep-v6')!;
const bridges = prod.bridges as Json[];
const environment = 'v6-prod';
const factoryId = 'bfc-v6';
// The L2 of rollup version 2070860440 that the mainnet Aztec Registry gives.
const l2 = {
  rollupVersion: String(prod.rollupVersion),
  rollup: '0xE37A2663Cc9c119BA41572C40fAb0bbb23a5402f',
  inbox: '0x603B06cEcC1d537Aad83f1d46651e32014c5B6aD',
  outbox: '0xFD2a12658A82d7156DA56c7A8d49A69fC966c8D1',
};

// The root variables that the slim preparation gives for dep-v6, from the checked-in seeds and its predicted Portals.
function prodVariables(): Json {
  return {
    ...bridgeFactoryVariables({
      environment,
      id: factoryId,
      seed: parseBridgeFactorySeedDocument(JSON.parse(readFileSync(bridgeFactorySeedFile(environment, factoryId), 'utf8')))
        .deployment,
      chain: environmentChain(environment),
      l2,
      owner: String(prod.portalOwner),
      pcr0Hash: pcr0Hash(String(prod.pcr0)),
    }),
    bridges: Object.fromEntries(
      bridges.map(bridge => [
        bridge.key,
        bridgeVariables(environment, String(bridge.bridgeId), readSeedDocument(environment, bridge.bridgeId, factoryId), {
          portal: String(bridge.portal),
          portalCodeHash: String(bridge.portalCodeHash),
          l2Token: String(bridge.l2Token),
        }),
      ]),
    ),
  };
}

function withVarFile<T>(use: (file: string) => Promise<T>): Promise<T> {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'oxide-root-reuse-'));
  const file = path.join(directory, 'root.ethpvars');
  writeFileSync(file, ethpvars(prodVariables()));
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
    const keys = bridges.map(bridge => String(bridge.key)).sort();
    assert.deepEqual(
      spec.modules!.instances.map(item => JSON.stringify(item.path)).sort(),
      [
        JSON.stringify(['bridgeFactory']),
        ...keys.flatMap(key => [JSON.stringify(['bridge', { key }]), JSON.stringify(['portal', { key }])]),
      ].sort(),
    );
    for (const bridge of bridges) {
      const key = String(bridge.key);
      const instance = spec.modules!.instances.find(item => item.path[0] === 'bridge' && (item.path[1] as { key: string }).key === key)!;
      assert.deepEqual(instance.resources, {
        contract: {
          firstProverProofSubmitter: `contract:${resourceId('bridge', key, 'firstProverProofSubmitter')}`,
          proverSubsidy: `contract:${resourceId('bridge', key, 'proverSubsidy')}`,
        },
        external: { underlying: `external:${resourceId('bridge', key, 'underlying')}` },
        call: { setProverSubsidy: `call:${resourceId('bridge', key, 'setProverSubsidy')}` },
      });
      const mixer = `oxide/${environment}/${String(bridge.bridgeId)}`;
      const contract = (name: string) => spec.contracts.find(item => item.id === resourceId('bridge', key, name))!;
      for (const name of ['proverSubsidy', 'firstProverProofSubmitter']) {
        assert.deepEqual(contract(name).saltDerivation, { mixer }, `${key} ${name}`);
        assert.equal(contract(name).salt, keccak256(toHex(mixer)), `${key} ${name}`);
      }
      assert.equal(contract('proverSubsidy').args?.[0], prod.portalOwner);
      assert.deepEqual(contract('firstProverProofSubmitter').args, [l2.rollup]);
    }
  });
});

const artifacts = path.join(root, 'dist/l1_contracts/artifacts');

test(
  'the slim root predicts the live v6-prod address of every contract that stays',
  { skip: existsSync(path.join(artifacts, 'ProverSubsidy.sol/ProverSubsidy.json')) ? false : 'needs dist/l1_contracts' },
  async () => {
    await withVarFile(async file => {
      const { spec, resources } = await rootResources(file);
      const address = (module: string, key: string | undefined, name: string) => {
        const instance = spec.modules!.instances.find(
          item => item.path[0] === module && (key === undefined || (item.path[1] as { key: string }).key === key),
        )!;
        const id = instance.resources.contract![name]!;
        return resources.find(item => item.id === id)!.address.toLowerCase();
      };
      const first = bridges[0]!;
      const factory: Record<string, unknown> = {
        teeRegistry: prod.teeRegistry,
        portalFactory: prod.portalFactory,
        certManager: prod.certManager,
        nitroValidator: prod.nitroValidator,
        frozenNotesVerifier: first.frozenNotesRefundVerifier,
        frozenDepositsVerifier: first.frozenDepositsRefundVerifier,
        unprocessedDepositVerifier: first.unprocessedDepositRefundVerifier,
      };
      for (const [name, expected] of Object.entries(factory))
        assert.equal(address('bridgeFactory', undefined, name), String(expected).toLowerCase(), name);
      for (const bridge of bridges) {
        const key = String(bridge.key);
        for (const name of ['proverSubsidy', 'firstProverProofSubmitter'])
          assert.equal(address('bridge', key, name), String(bridge[name]).toLowerCase(), `${key} ${name}`);
      }
    });
  },
);

test(
  'the verified bridges share the VerifiedPortalFactory of the bridge factory, and their Portal predictions hold',
  {
    skip: existsSync(path.join(artifacts, 'VerifiedPortalFactory.sol/VerifiedPortalFactory.json'))
      ? false
      : 'needs dist/l1_contracts',
  },
  async () => {
    const document = readSeedDocument('v6-staging', 'brg-vtst-v6b', factoryId);
    const { bridges: _plain, ...common } = prodVariables();
    const directory = mkdtempSync(path.join(os.tmpdir(), 'oxide-verified-root-'));
    try {
      const predicted = await predictBridgeFactory(
        common as Parameters<typeof predictBridgeFactory>[0],
        directory,
        true,
      );
      const portalFactory = predicted.verifiedPortalFactory!;
      // The salt comes from the mixer of the bridge factory, as the salt of its PortalFactory does.
      assert.equal(portalFactory.salt, keccak256(toHex(`oxide/${environment}/${factoryId}`)));
      const binding = (depositAuth: string) => ({
        ...verifiedPortalBinding(
          { ...predicted.addresses, portalFactory: portalFactory.address },
          document.deployment,
          depositAuth,
        ),
        portalCodeHash: `0x${'1'.repeat(64)}`,
        depositAuth,
      });
      // Two verified bridges on one underlying token: each DepositAuth gives its own Portal.
      const bound = {
        vtst: { id: 'brg-vtst-v6b', ...binding(`0x${'d'.repeat(64)}`) },
        vtwo: { id: 'brg-vtwo-v6b', ...binding(`0x${'e'.repeat(64)}`) },
      };
      const file = path.join(directory, 'root.ethpvars');
      writeFileSync(
        file,
        ethpvars({
          ...common,
          bridges: {},
          verifiedBridges: Object.fromEntries(
            Object.entries(bound).map(([key, { id, ...value }]) => [
              key,
              verifiedBridgeVariables(environment, id, document, { ...value, l2Token: `0x${'7'.repeat(64)}` }),
            ]),
          ),
          verifiedPortalFactory: verifiedPortalFactoryRecord(true),
        }),
      );
      const { spec, resources } = await rootResources(file);
      assert.deepEqual(
        spec.modules!.instances.map(item => JSON.stringify(item.path)).sort(),
        [
          ['bridgeFactory'],
          ['verifiedBridge', { key: 'vtst' }],
          ['verifiedBridge', { key: 'vtwo' }],
          ['verifiedPortal', { key: 'vtst' }],
          ['verifiedPortal', { key: 'vtwo' }],
          ['verifiedPortalFactory', { key: 'shared' }],
        ]
          .map(item => JSON.stringify(item))
          .sort(),
      );
      const bindings = (portals: Record<string, ReturnType<typeof binding>>) => ({
        bridgeFactory: predicted.bridgeFactory,
        bridges: Object.fromEntries(
          Object.entries(portals).map(([key, value]) => [
            key,
            {
              portal: value.portal,
              portalInitcodeHash: value.initcodeHash,
              portalCodeHash: value.portalCodeHash,
              verification: { portalFactory },
            },
          ]),
        ),
      });
      requireRootPredictions(spec, resources, bindings(bound), common as never);
      // A Portal for another DepositAuth has another address, so the call of the root does not create it.
      assert.throws(
        () =>
          requireRootPredictions(
            spec,
            resources,
            bindings({ ...bound, vtst: binding(`0x${'f'.repeat(64)}`) }),
            common as never,
          ),
        /Portal vtst differs from its prediction/,
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);
