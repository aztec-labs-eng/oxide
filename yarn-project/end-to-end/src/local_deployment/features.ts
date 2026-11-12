import path from 'node:path';
import type { Address, Hex } from 'viem';

import { L1_RPC, ROOT } from './config.js';
import { applyEtherplan, deployerModule } from './etherplan.js';
import type { LocalSeeds } from './seeds.js';

type Bridge = {
  bridgeId: string;
  portal: Address;
  token: Address;
  plainWithdrawalExecutor: Address;
  fpcFunder: Address;
};
type Pin = { address: Address; created: { getter: string; address: Address }[] };
type Pins = Record<string, Pin>;
type Spec = { contracts: { creationProofMode?: string }[] };

/** Bind feature seeds to this fork's bridges and reuse the deployer's constructor pin checks. */
export async function deployFeatures(
  seeds: LocalSeeds,
  bridges: Record<string, Bridge>,
  context: { owner: Address; rollupVersion: string; rollup: Address; operationExecutor: Address },
  codeHash: (address: Address) => Promise<Hex>,
  configure: (subsidy: Address, values: string[]) => Promise<void>,
) {
  const { compileSpec } = await deployerModule<{
    compileSpec(directory: string, workspace: string, args: string[]): Spec;
  }>('feature/etherplan_spec.js');
  const { computeFeaturePins, pinVariables, requireFeaturePlanMatchesPins } = await deployerModule<{
    computeFeaturePins(spec: Spec, fork: string): Promise<Pins>;
    pinVariables(pins: Pins): Record<string, string>;
    requireFeaturePlanMatchesPins(plan: Record<string, unknown>, pins: Pins): void;
  }>('feature/feature_pins.js');
  const { declaredVariables, createdContractName, parseMigrationSubsidyConfig } = await deployerModule<{
    declaredVariables(directory: string): Set<string>;
    createdContractName(contract: string, getter: string): string;
    parseMigrationSubsidyConfig(variables: Record<string, string | number | boolean>): Record<string, string>;
  }>('feature/feature_seed.js');
  const features: Record<
    string,
    {
      project: string;
      bridges: Record<string, string>;
      contracts: Record<string, Address>;
      variables: Record<string, string | number | boolean>;
    }
  > = {};
  for (const [id, seed] of Object.entries(seeds.features)) {
    console.log(`Deploying feature ${id} (${seed.project})`);
    const variables: Record<string, string | number | boolean> = {
      ...seed.variables,
      owner: context.owner,
      rollupVersion: context.rollupVersion,
      rollup: context.rollup,
    };
    if ('operationExecutorCodeHash' in seed.variables) {
      variables.operationExecutorCodeHash = await codeHash(context.operationExecutor);
    }
    for (const [role, key] of Object.entries(seed.bridges)) {
      const bridge = bridges[key];
      Object.assign(variables, {
        [`${role}Portal`]: bridge.portal,
        [`${role}PortalCodeHash`]: await codeHash(bridge.portal),
        [`${role}Underlying`]: bridge.token,
        [`${role}PlainWithdrawalExecutor`]: bridge.plainWithdrawalExecutor,
        [`${role}FpcFunder`]: bridge.fpcFunder,
      });
    }
    const project = `features/${seed.project}`;
    const declared = declaredVariables(path.join(ROOT, 'etherplan', project));
    const migration = seed.project === 'migration' ? parseMigrationSubsidyConfig(seed.variables) : {};
    const unknown = Object.keys(seed.variables).filter(key => !declared.has(key) && !(key in migration));
    if (unknown.length) {
      throw new Error(`Feature ${id} has undeclared variables: ${unknown.join(', ')}`);
    }
    let pins: Pins = {};
    const contracts = await applyEtherplan(
      project,
      id,
      Object.fromEntries(Object.entries(variables).filter(([key]) => declared.has(key))),
      [],
      {
        prepare: async (directory, file) => {
          const spec = compileSpec(directory, 'local', ['--var-file', file]);
          if (spec.contracts.some(contract => contract.creationProofMode === 'pinned-runtime')) {
            pins = await computeFeaturePins(spec, L1_RPC);
          }
          return pinVariables(pins);
        },
        checkPlan: plan => requireFeaturePlanMatchesPins(plan, pins),
      },
    );
    for (const [contract, pin] of Object.entries(pins)) {
      for (const child of pin.created) {
        contracts[createdContractName(contract, child.getter)] = child.address;
      }
    }
    if (seed.project === 'migration') {
      await configure(contracts.migrationExecutorSubsidy, Object.values(migration));
    }
    features[id] = {
      project: seed.project,
      bridges: Object.fromEntries(Object.entries(seed.bridges).map(([role, key]) => [role, bridges[key].bridgeId])),
      contracts,
      variables: {
        ...seed.variables,
        ...('operationExecutorCodeHash' in variables
          ? { operationExecutorCodeHash: variables.operationExecutorCodeHash }
          : {}),
      },
    };
  }
  return features;
}
