import { Fr } from '@aztec-labs/aztec.js/fields';

import { CANONICAL_ENTRY_POINT_V08 } from '@oxide/l1-contracts';

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

import { TUPLE_NODES } from './l1_tuple.js';
import { digest } from './plan.js';

export const NameSchema = z.string().regex(/^[a-z][a-z0-9-]{0,30}$/);
const Address = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/)
  .transform(value => value.toLowerCase());
const NonzeroAddress = Address.refine(value => BigInt(value) !== 0n, 'The address must be nonzero.');
const Field = z
  .string()
  .regex(/^0x[0-9a-fA-F]{64}$/)
  .transform(value => value.toLowerCase());
const AztecField = Field.refine(value => BigInt(value) < Fr.MODULUS, 'The value must fit in an Aztec field.');
const Uint = z
  .string()
  .regex(/^(0|[1-9][0-9]*)$/)
  .refine(value => BigInt(value) < 2n ** 256n, 'The value must fit in uint256.');
const Uint128 = Uint.refine(value => BigInt(value) < 2n ** 128n, 'The value must fit in uint128.');
const Hash = z.string().regex(/^[0-9a-f]{64}$/);
const HttpUrl = z.url().refine(value => {
  const url = new URL(value);
  return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
}, 'Use an HTTP URL without embedded credentials.');

export const SecretRefSchema = z.strictObject({
  service: z.enum(['secrets-manager', 'ssm']),
  name: z.string().min(1).max(2048),
  version: z.string().min(1).optional(),
  jsonField: z.string().min(1).optional(),
});
export type SecretRef = z.infer<typeof SecretRefSchema>;

export const SignerSchema = z.strictObject({ address: NonzeroAddress, key: SecretRefSchema });
export const ExternalContractSchema = z.strictObject({ address: NonzeroAddress, codeHash: Field.optional() });

export const ImmutableChecksSchema = z.record(
  z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
  z.string().regex(/^(0x[0-9a-fA-F]+|[0-9]+)$/),
);

export const ExistingContractSchema = ExternalContractSchema.extend({ codeHash: Field });

export const ExistingTupleContractSchema = ExistingContractSchema.extend({
  checks: ImmutableChecksSchema.optional(),
});

const EnvironmentContractsSchema = z.strictObject({
  nameRegistry: ExternalContractSchema,
  accountMetadataRegistry: ExternalContractSchema,
  registrationController: ExternalContractSchema,
  namePortal: ExternalContractSchema,
  accountFactory: ExternalContractSchema,
  resolverProofVerifier: ExternalContractSchema,
  entryPoint: ExternalContractSchema,
  sipaFactory: ExternalContractSchema,
  sipaResolver: ExternalContractSchema,
  paymaster: ExternalContractSchema.optional(),
  zkTranscriptLib: ExternalContractSchema.optional(),
});

const ManagedEnvironmentContractsSchema = z.strictObject({
  mode: z.enum(['managed', 'mixed']),
  generation: NameSchema,
  transitions: z
    .strictObject({
      registrationController: ExistingContractSchema.optional(),
      sipaResolver: ExistingContractSchema.optional(),
    })
    .optional(),
  existing: z
    .strictObject({
      nameRegistry: ExistingContractSchema.optional(),
      accountMetadataRegistry: ExistingContractSchema.optional(),
      registrationController: ExistingContractSchema.optional(),
      namePortal: ExistingContractSchema.optional(),
      accountFactory: ExistingContractSchema.optional(),
      sipaFactory: ExistingContractSchema.optional(),
      sipaResolver: ExistingContractSchema.optional(),
    })
    .optional(),
  entryPoint: ExternalContractSchema,
  // The resolver proof verifier to bind. Without one, the generation deploys the pinned verifier.
  resolverProofVerifier: ExternalContractSchema.optional(),
  registrationMin: Uint,
  registrationFee: Uint,
});

export const PricingSchema = z.strictObject({
  withdrawalSubsidyStartPriceWei: Uint,
  refundSubsidyStartPriceWei: Uint,
  maxSubsidyPerWithdrawal: Uint,
  maxSubsidyPerRefund: Uint,
  subsidyPerProverClaim: Uint,
});

export const ImageSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('source') }),
  z.strictObject({ kind: z.literal('pinned'), uri: z.string().regex(/^[a-zA-Z0-9./_-]+@sha256:[0-9a-f]{64}$/) }),
]);

export const FleetSchema = z
  .strictObject({
    instanceType: z.string().min(1),
    minCapacity: z.number().int().min(1),
    maxSize: z.number().int().min(1),
    routerCount: z.number().int().min(1),
    drainGraceSeconds: z.number().int().min(0),
    deregisterSettleSeconds: z.number().int().min(0),
    feeJuiceLowThreshold: z.number().min(0),
    httpsRequired: z.boolean(),
    proxy: ImageSchema,
    router: ImageSchema,
    registrar: ImageSchema,
  })
  .refine(value => value.maxSize >= value.minCapacity, 'maxSize must be at least minCapacity.');

/** One token a managed label serves: the L1 token, and the portal's caps, deposit terms and subsidy pricing. */
export const LabelTokenSchema = z.strictObject({
  token: ExternalContractSchema,
  caps: z.strictObject({ txAmountCap: Uint128, rate: Uint, globalLimit: Uint }),
  deposits: z
    .strictObject({
      approximateMinProfit: Uint128,
      max: Uint128,
      minFee: Uint128,
      minCreditedAmount: Uint128,
      overheadGas: Uint128.default('0'),
    })
    .refine(
      value => BigInt(value.approximateMinProfit) <= BigInt(value.minFee),
      'The deposit profit must not exceed its fee floor.',
    ),
  pricing: PricingSchema,
});
export type LabelToken = z.infer<typeof LabelTokenSchema>;

export const L2AccountSchema = z.strictObject({
  key: SecretRefSchema,
  salt: AztecField,
  feeJuiceAmount: Uint,
  fundingAttempt: z.number().int().min(0).default(0),
});

export const ManagedLabelSchema = z.strictObject({
  mode: z.literal('managed'),
  existing: z.partialRecord(z.enum(TUPLE_NODES), ExistingTupleContractSchema).optional(),
  bindingWrites: z.array(z.string().min(1)).optional(),
  rollupVersion: Uint,
  aztecNodeUrl: HttpUrl,
  aztecNodeApiKey: SecretRefSchema.optional(),
  owner: NonzeroAddress,
  postDeployOwner: NonzeroAddress.optional(),
  claimFpc: z.strictObject({ classId: AztecField, passwordHash: SecretRefSchema, salt: AztecField }),
  // The tokens the label serves, by name. The label's primary token is its only token, or the environment token
  // when it has several.
  tokens: z
    .record(NameSchema, LabelTokenSchema)
    .refine(tokens => Object.keys(tokens).length > 0, 'A label needs at least one token.')
    .refine(
      tokens => new Set(Object.values(tokens).map(token => token.token.address)).size === Object.keys(tokens).length,
      'Each token of a label needs its own address.',
    ),
  operator: L2AccountSchema,
  resolver: L2AccountSchema,
  registrar: SignerSchema,
  fleet: FleetSchema,
  // A label without a relayer block runs no relayer host or service; its manifest entry carries no relayer address.
  // With `disableSubmission`, the relayer runs every check but sends no L1 tx, and it is not published as a
  // relayer. It needs no signer: without one, it uses a random key.
  relayer: z
    .strictObject({
      signer: SignerSchema.optional(),
      image: ImageSchema,
      modes: z.array(z.enum(['l1-operations', 'fpc-funding'])).min(1),
      allowUnprofitable: z.boolean(),
      proverNodeUrl: HttpUrl.optional(),
      disableSubmission: z.boolean().optional(),
    })
    .refine(relayer => relayer.signer !== undefined || relayer.disableSubmission === true, {
      path: ['signer'],
      message: 'A relayer that submits L1 transactions needs a signer.',
    })
    .optional(),
  swapEscrowFactory: NonzeroAddress.optional(),
  swapEscrowFactoryV2: NonzeroAddress.optional(),
  cctpBridgeEscrowFactory: NonzeroAddress.optional(),
  acrossBridgeEscrowFactory: NonzeroAddress.optional(),
  testFunding: z
    .strictObject({ epoch: z.number().int().min(0), depositAmount: Uint, withdrawalAmount: Uint })
    .optional(),
  retired: z.boolean(),
});

export const ExternalLabelSchema = z.strictObject({
  mode: z.literal('external'),
  snapshot: z.string().min(1),
  snapshotSha256: Hash,
});

const ArtifactFileSchema = z.strictObject({ file: z.string().min(1), sha256: Hash });
const AdoptedL2Schema = z.strictObject({
  address: AztecField,
  classId: AztecField,
  instanceSha256: Hash,
  artifact: ArtifactFileSchema.optional(),
});
export const AdoptedLabelSchema = z.strictObject({
  mode: z.literal('adopted'),
  snapshot: z.string().min(1),
  snapshotSha256: Hash,
  aztecNodeUrl: HttpUrl,
  aztecNodeApiKey: SecretRefSchema.optional(),
  rollup: NonzeroAddress,
  l1: z.record(
    z.string().regex(/^[A-Za-z][A-Za-z0-9]*$/),
    ExistingContractSchema.extend({ checks: ImmutableChecksSchema }),
  ),
  l2: z.strictObject({ token: AdoptedL2Schema, broadcaster: AdoptedL2Schema }),
});
export type AdoptedLabel = z.infer<typeof AdoptedLabelSchema>;

export const SharedServicesSchema = z.strictObject({
  resolverImage: ImageSchema,
  gatewayMemoryMb: z.number().int().min(128).max(10240),
  gatewayTimeoutSeconds: z.number().int().min(1).max(30),
  gatewayConcurrency: z.number().int().min(1),
  gatewayProvisionedConcurrency: z.number().int().min(0).optional(),
  gatewayProverThreads: z.number().int().min(1).max(6),
  accountImage: ImageSchema,
  resolverCircuitKey: SecretRefSchema,
  redisUrl: SecretRefSchema,
  databaseUrl: SecretRefSchema,
  domainOwner: SignerSchema,
  resolverRecordOwner: SignerSchema,
  account: z.discriminatedUnion('sponsor', [
    z.strictObject({ sponsor: z.literal('pimlico'), apiKey: SecretRefSchema, policyId: z.string().optional() }),
    z.strictObject({ sponsor: z.literal('local'), bundler: SignerSchema, paymasterSigner: SignerSchema }),
  ]),
});

export const DesiredEnvironmentSchema = z
  .strictObject({
    schema: z.literal(1),
    environment: z.enum(['dev', 'staging', 'prod']),
    aws: z.strictObject({
      accountId: z.string().regex(/^[0-9]{12}$/),
      region: z.string().regex(/^[a-z]{2}-[a-z]+-[0-9]+$/),
    }),
    l1: z.strictObject({
      chainId: Uint.refine(value => BigInt(value) > 0n && BigInt(value) <= BigInt(Number.MAX_SAFE_INTEGER)),
      rpc: SecretRefSchema,
      deployer: SignerSchema,
      priorityFeeGwei: z
        .string()
        .regex(/^[0-9]+(?:\.[0-9]+)?$/)
        .optional(),
      token: ExternalContractSchema,
      certManager: ExternalContractSchema,
      nitroValidator: ExternalContractSchema,
      priceFeed: ExternalContractSchema,
      aztecRegistry: ExternalContractSchema,
    }),
    contracts: z.union([EnvironmentContractsSchema, ManagedEnvironmentContractsSchema]),
    registrationOwner: z.strictObject({ address: NonzeroAddress }),
    services: SharedServicesSchema,
    runtimeGeneration: NameSchema.optional(),
    activeLabel: NameSchema,
    manifest: z.strictObject({
      bucket: z.string().min(3),
      key: z.string().min(1),
      distributionId: z.string().min(1),
      kmsKeyArn: z.string().startsWith('arn:'),
      publicUrl: HttpUrl,
      resolverGatewayUrl: z.string().url(),
      accountServiceUrl: HttpUrl,
      ensDomain: z.string(),
      // The registry holding `ensDomain`, and so the contract the deploy converges onto the resolution module. An
      // environment that names a domain must name its registry: ENS the deploy cannot see is ENS that drifts from
      // the gateway, and a drifted record fails every resolve with `unexpected sender` while /health stays green.
      ensRegistry: NonzeroAddress.optional(),
      ensVersion: z.enum(['v1', 'v2']).optional(),
    }),
    labels: z.record(
      NameSchema,
      z.discriminatedUnion('mode', [ManagedLabelSchema, ExternalLabelSchema, AdoptedLabelSchema]),
    ),
  })
  .superRefine((spec, ctx) => {
    if ((spec.services.gatewayProvisionedConcurrency ?? 0) > spec.services.gatewayConcurrency) {
      ctx.addIssue({
        code: 'custom',
        path: ['services', 'gatewayProvisionedConcurrency'],
        message: 'The provisioned concurrency of the gateway must fit in its reserved concurrency.',
      });
    }
    if (!Object.values(spec.labels).some(label => label.mode === 'managed') && 'mode' in spec.contracts) {
      ctx.addIssue({
        code: 'custom',
        path: ['contracts'],
        message: 'Adoption-only plans require an external environment contract set.',
      });
    }
    if ('mode' in spec.contracts) {
      const reused = Object.keys(spec.contracts.existing ?? {});
      if (spec.contracts.mode === 'mixed' && !spec.runtimeGeneration) {
        ctx.addIssue({
          code: 'custom',
          path: ['runtimeGeneration'],
          message: 'A mixed deployment requires explicit runtime isolation.',
        });
      }
      if (spec.contracts.transitions && !spec.contracts.existing?.nameRegistry) {
        ctx.addIssue({
          code: 'custom',
          path: ['contracts', 'transitions'],
          message: 'A shared registry transition requires a preserved registry.',
        });
      }
      if ((spec.contracts.mode === 'managed' && reused.length) || (spec.contracts.mode === 'mixed' && !reused.length)) {
        ctx.addIssue({
          code: 'custom',
          path: ['contracts', 'existing'],
          message: 'Only a mixed generation selects existing contracts, and it must select at least one.',
        });
      }
      if (spec.contracts.existing?.sipaResolver && !spec.contracts.resolverProofVerifier) {
        ctx.addIssue({
          code: 'custom',
          path: ['contracts', 'resolverProofVerifier'],
          message: 'A reused resolver keeps its verifier, so the spec must name that verifier.',
        });
      }
    }
    if ('mode' in spec.contracts && spec.contracts.entryPoint.address !== CANONICAL_ENTRY_POINT_V08.toLowerCase()) {
      ctx.addIssue({
        code: 'custom',
        path: ['contracts', 'entryPoint'],
        message: 'The account contract requires the canonical EntryPoint v0.8.',
      });
    }
    if ('mode' in spec.contracts && spec.services.account.sponsor === 'local') {
      ctx.addIssue({
        code: 'custom',
        path: ['services', 'account'],
        message: 'A managed contract generation requires Pimlico sponsorship.',
      });
    }
    if (!spec.labels[spec.activeLabel]) {
      ctx.addIssue({ code: 'custom', path: ['activeLabel'], message: 'The active label must be declared.' });
    }
    for (const [label, config] of Object.entries(spec.labels)) {
      if (config.mode !== 'managed') {
        continue;
      }
      if (config.owner !== spec.l1.deployer.address) {
        ctx.addIssue({
          code: 'custom',
          path: ['labels', label, 'owner'],
          message: 'The initial owner must be the configured deployer. Use postDeployOwner for transfer.',
        });
      }
      if (Object.keys(config.tokens).length === 1) {
        continue;
      }
      if (!Object.values(config.tokens).some(token => token.token.address === spec.l1.token.address)) {
        ctx.addIssue({
          code: 'custom',
          path: ['labels', label, 'tokens'],
          message: 'A label with several tokens must name the environment token among them.',
        });
      }
      if (config.existing || config.bindingWrites) {
        ctx.addIssue({
          code: 'custom',
          path: ['labels', label, 'existing'],
          message: 'Only a label with one token takes existing contracts or binding writes.',
        });
      }
    }
  });

export type DesiredEnvironment = z.infer<typeof DesiredEnvironmentSchema>;
export type EnvironmentContracts = z.infer<typeof EnvironmentContractsSchema>;
export type ManagedLabel = z.infer<typeof ManagedLabelSchema>;

/** The label's primary token, by name: its only token, or the environment token when it has several. */
export function primaryToken(spec: Pick<DesiredEnvironment, 'l1'>, label: ManagedLabel): [string, LabelToken] {
  const entries = Object.entries(label.tokens);
  const primary =
    entries.length === 1 ? entries[0] : entries.find(([, token]) => token.token.address === spec.l1.token.address);
  if (!primary) {
    throw new Error('A label with several tokens must name the environment token among them.');
  }
  return primary;
}

/** The label's tokens by name, in declaration order, with its primary token marked. */
export function labelTokens(
  spec: Pick<DesiredEnvironment, 'l1'>,
  label: ManagedLabel,
): { name: string; config: LabelToken; primary: boolean }[] {
  const [primary] = primaryToken(spec, label);
  return Object.entries(label.tokens).map(([name, config]) => ({ name, config, primary: name === primary }));
}

export function readDesiredEnvironment(file: string): { spec: DesiredEnvironment; file: string; digest: string } {
  const resolved = path.resolve(file);
  const spec = DesiredEnvironmentSchema.parse(JSON.parse(readFileSync(resolved, 'utf8')));
  return { spec, file: resolved, digest: digest(spec) };
}

export function runtimeGeneration(spec: DesiredEnvironment): string {
  return spec.runtimeGeneration ?? ('mode' in spec.contracts ? spec.contracts.generation : '');
}

/** The deployment.environment.name of the resolver telemetry. The alarms of a runtime generation select it. */
export function runtimeEnvironmentName(spec: DesiredEnvironment): string {
  const generation = runtimeGeneration(spec);
  return generation ? `${spec.environment}-${generation}` : spec.environment;
}

/**
 * The Postgres schema and Redis key namespace that the resolver watcher and the resolver gateway share
 * for one deployment. An isolated runtime generation owns its own schema. A managed environment without
 * runtime isolation keys the schema by its name registry. An external environment uses the default schema.
 */
export function resolverDbSchema(spec: DesiredEnvironment, nameRegistry: string): string | undefined {
  if (spec.runtimeGeneration) {
    return `oxide_runtime_${spec.runtimeGeneration.replaceAll('-', '_')}`;
  }
  return 'mode' in spec.contracts ? `oxide_${nameRegistry.slice(2)}` : undefined;
}
