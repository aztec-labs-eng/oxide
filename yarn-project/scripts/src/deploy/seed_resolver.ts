import { type Env, parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import { profileFor } from '@oxide/deploy-lib/env_profile.js';
import { ResolverState } from '@oxide/deploy-lib/resolver_state.js';

import { getAddress } from 'viem';

export interface ResolverSeedState {
  getAztecNodeUrl(): Promise<string | undefined>;
  getEnsDomain(): Promise<string | undefined>;
  getEnsRegistry(): Promise<string | undefined>;
  getEnsVersion(): Promise<string | undefined>;
  writeAztecNodeUrl(url: string): Promise<void>;
  writeEnsConfig(domain: string, registry: string, version: string): Promise<void>;
}

export interface ResolverSeedArgs {
  env: Env;
  aztecNodeUrl?: string;
  ensDomain?: string;
  ensRegistry?: string;
  ensVersion?: string;
  force: boolean;
  plan: boolean;
}

export interface ResolverSeedValues {
  aztecNodeUrl: string;
  ens?: { domain: string; registry: string; version: 'v1' | 'v2' };
}

export interface ResolverSeedPlan {
  values: ResolverSeedValues;
  writeAztecNode: boolean;
  writeEns: boolean;
}

function envValue(name: string): string | undefined {
  return process.env[name]?.trim() || undefined;
}

export function parseResolverSeedArgs(argv: readonly string[]): ResolverSeedArgs {
  return {
    env: parseEnvFlag(argv),
    aztecNodeUrl: parseStringFlag(argv, 'aztec-node-url') ?? envValue('AZTEC_NODE_URL'),
    ensDomain: parseStringFlag(argv, 'ens-domain') ?? envValue('ENS_DOMAIN'),
    ensRegistry: parseStringFlag(argv, 'ens-registry') ?? envValue('ENS_REGISTRY'),
    ensVersion: parseStringFlag(argv, 'ens-version') ?? envValue('ENS_VERSION'),
    force: argv.includes('--force'),
    plan: argv.includes('--plan'),
  };
}

export function resolverSeedPlan(
  args: ResolverSeedArgs,
  existing: {
    aztecNodeUrl?: string;
    ensDomain?: string;
    ensRegistry?: string;
    ensVersion?: string;
  },
): ResolverSeedPlan {
  const doesEns = profileFor(args.env).doesEns;
  const node = args.aztecNodeUrl?.trim() || existing.aztecNodeUrl?.trim();
  if (!node) {
    throw new Error(`--aztec-node-url is required the first time '${args.env}' is seeded.`);
  }
  if (!/^https?:\/\/\S+$/.test(node)) {
    throw new Error('--aztec-node-url must be an http(s) URL with no whitespace.');
  }
  if (existing.aztecNodeUrl !== undefined && existing.aztecNodeUrl !== node && !args.force) {
    throw new Error('aztec-node-url differs from the recorded secret value; pass --force to change seeded state.');
  }

  const hasDomainFlag = args.ensDomain !== undefined;
  const hasRegistryFlag = args.ensRegistry !== undefined;
  if (hasDomainFlag !== hasRegistryFlag) {
    throw new Error('--ens-domain and --ens-registry must be supplied together.');
  }

  if (!doesEns) {
    if (hasDomainFlag || args.ensVersion !== undefined) {
      throw new Error(`'${args.env}' does not configure ENS; remove the ENS flags.`);
    }
    return {
      values: { aztecNodeUrl: node },
      writeAztecNode: existing.aztecNodeUrl !== node,
      writeEns: false,
    };
  }

  const domain = (args.ensDomain ?? existing.ensDomain)?.trim();
  const registryRaw = (args.ensRegistry ?? existing.ensRegistry)?.trim();
  if (!domain || !registryRaw) {
    throw new Error(`--ens-domain and --ens-registry are required the first time '${args.env}' is seeded.`);
  }
  if (/\s/.test(domain) || !domain.includes('.')) {
    throw new Error('--ens-domain must be a dotted name with no whitespace.');
  }
  let registry: string;
  try {
    registry = getAddress(registryRaw);
  } catch {
    throw new Error('--ens-registry must be a 20-byte 0x address.');
  }
  const version = args.ensVersion ?? existing.ensVersion ?? 'v1';
  if (version !== 'v1' && version !== 'v2') {
    throw new Error("--ens-version must be 'v1' or 'v2'.");
  }

  refuseDrift('ens-domain', existing.ensDomain, domain, args.force);
  let existingRegistry: string | undefined;
  if (existing.ensRegistry) {
    try {
      existingRegistry = getAddress(existing.ensRegistry);
    } catch {
      if (!args.force) {
        throw new Error(
          `recorded ens-registry '${existing.ensRegistry}' is not a 20-byte 0x address; repair with --force.`,
        );
      }
    }
    if (existingRegistry) {
      refuseDrift('ens-registry', existingRegistry, registry, args.force);
    }
  }
  refuseDrift('ens-version', existing.ensVersion, version, args.force);

  return {
    values: { aztecNodeUrl: node, ens: { domain, registry, version } },
    writeAztecNode: existing.aztecNodeUrl !== node,
    writeEns: existing.ensDomain !== domain || existingRegistry !== registry || existing.ensVersion !== version,
  };
}

function refuseDrift(name: string, existing: string | undefined, desired: string, force: boolean): void {
  if (existing !== undefined && existing !== desired && !force) {
    throw new Error(
      `${name} is already '${existing}', not '${desired}'; pass --force to change seeded resolver state.`,
    );
  }
}

export async function seedResolver(argv: readonly string[], suppliedState?: ResolverSeedState): Promise<void> {
  const args = parseResolverSeedArgs(argv);
  const state = suppliedState ?? ResolverState.forEnv(args.env);
  const [aztecNodeUrl, ensDomain, ensRegistry, ensVersion] = await Promise.all([
    state.getAztecNodeUrl(),
    state.getEnsDomain(),
    state.getEnsRegistry(),
    state.getEnsVersion(),
  ]);
  const plan = resolverSeedPlan(args, { aztecNodeUrl, ensDomain, ensRegistry, ensVersion });
  const nodeParam = `/oxide/${args.env}/resolver/aztec-node-url`;
  const ensPrefix = `/oxide/${args.env}/resolver`;

  if (args.plan) {
    console.log('\n--plan: resolver seed');
    console.log(`  ${plan.writeAztecNode ? 'write' : 'keep '} ${nodeParam} = [redacted URL]`);
    if (plan.values.ens) {
      console.log(`  ${plan.writeEns ? 'write' : 'keep '} ${ensPrefix}/ens-domain = ${plan.values.ens.domain}`);
      console.log(`  ${plan.writeEns ? 'write' : 'keep '} ${ensPrefix}/ens-registry = ${plan.values.ens.registry}`);
      console.log(`  ${plan.writeEns ? 'write' : 'keep '} ${ensPrefix}/ens-version = ${plan.values.ens.version}`);
    }
    console.log('No SSM writes.');
    return;
  }

  if (plan.writeAztecNode) {
    await state.writeAztecNodeUrl(plan.values.aztecNodeUrl);
  }
  if (plan.writeEns && plan.values.ens) {
    await state.writeEnsConfig(plan.values.ens.domain, plan.values.ens.registry, plan.values.ens.version);
  }

  console.log(`\nResolver inputs seeded for '${args.env}'.`);
  console.log(`  ${nodeParam} = [redacted URL]`);
  if (plan.values.ens) {
    console.log(`  ${ensPrefix}/ens-domain = ${plan.values.ens.domain}`);
    console.log(`  ${ensPrefix}/ens-registry = ${plan.values.ens.registry}`);
    console.log(`  ${ensPrefix}/ens-version = ${plan.values.ens.version}`);
  }
  console.log(`\nNext: oxide resolver contracts --env ${args.env}`);
}
