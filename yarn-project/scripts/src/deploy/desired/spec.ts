import { Fr } from '@aztec/aztec.js/fields';

import { CANONICAL_ENTRY_POINT_V08 } from '@oxide/l1-contracts';

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

import { TUPLE_NODES } from '../steps/l1_tuple.js';
import { digest } from './plan.js';

const Name = z.string().regex(/^[a-z][a-z0-9-]{0,30}$/);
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

export const ExistingContractSchema = ExternalContractSchema.extend({ codeHash: Field });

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
  generation: Name,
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
  resolverProofVerifier: ExternalContractSchema,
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

export const L2AccountSchema = z.strictObject({
  key: SecretRefSchema,
  salt: AztecField,
  feeJuiceAmount: Uint,
  fundingAttempt: z.number().int().min(0).default(0),
});

export const ManagedLabelSchema = z.strictObject({
  mode: z.literal('managed'),
  existing: z.partialRecord(z.enum(TUPLE_NODES), ExistingContractSchema).optional(),
  bindingWrites: z.array(z.string().min(1)).optional(),
  rollupVersion: Uint,
  aztecNodeUrl: HttpUrl,
  aztecNodeApiKey: SecretRefSchema.optional(),
  owner: NonzeroAddress,
  postDeployOwner: NonzeroAddress.optional(),
  claimFpc: z.strictObject({ classId: AztecField, passwordHash: SecretRefSchema, salt: AztecField }),
  fpcFundingCut: Uint,
  caps: z.strictObject({ rate: Uint, globalLimit: Uint }),
  deposits: z
    .strictObject({ approximateMinProfit: Uint128, max: Uint128, minFee: Uint128 })
    .refine(
      value => BigInt(value.approximateMinProfit) <= BigInt(value.minFee),
      'The deposit profit must not exceed its fee floor.',
    ),
  pricing: PricingSchema,
  operator: L2AccountSchema,
  resolver: L2AccountSchema,
  registrar: SignerSchema,
  fleet: FleetSchema,
  // A label without a relayer block runs no relayer host or service; its manifest entry carries no relayer address.
  relayer: z
    .strictObject({
      signer: SignerSchema,
      image: ImageSchema,
      modes: z.array(z.enum(['l1-operations', 'fpc-funding'])).min(1),
      allowUnprofitable: z.boolean(),
      proverNodeUrl: HttpUrl.optional(),
    })
    .optional(),
  swapEscrowFactory: NonzeroAddress.optional(),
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
  artifact: ArtifactFileSchema,
});
export const AdoptedLabelSchema = z.strictObject({
  mode: z.literal('adopted'),
  snapshot: z.string().min(1),
  snapshotSha256: Hash,
  aztecNodeUrl: HttpUrl,
  aztecNodeApiKey: SecretRefSchema.optional(),
  rollup: NonzeroAddress,
  capabilities: z.strictObject({
    sipaRecovery: z.enum(['legacy-eoa', 'account']),
    withdrawal: z.enum(['legacy', 'l1-operation']),
  }),
  l1: z.record(
    z.string().regex(/^[A-Za-z][A-Za-z0-9]*$/),
    ExistingContractSchema.extend({
      checks: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().regex(/^(0x[0-9a-fA-F]+|[0-9]+)$/)),
    }),
  ),
  l2: z.strictObject({ token: AdoptedL2Schema, broadcaster: AdoptedL2Schema, claimFpc: AdoptedL2Schema }),
});
export type AdoptedLabel = z.infer<typeof AdoptedLabelSchema>;

export const SharedServicesSchema = z.strictObject({
  resolverImage: ImageSchema,
  gatewayMemoryMb: z.number().int().min(128).max(10240),
  gatewayTimeoutSeconds: z.number().int().min(1).max(30),
  gatewayConcurrency: z.number().int().min(1),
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

export const FrontendClaimFpcSchema = z
  .strictObject({
    accountId: z.string().regex(/^[0-9]{12}$/),
    password: SecretRefSchema.refine(ref => Boolean(ref.version), 'Pin the password to an exact version.'),
    region: z.string().min(1),
    feeJuiceAmount: Uint.refine(value => BigInt(value) > 0n),
    fundingAttempt: z.number().int().min(0).default(0),
  })
  .optional();

export const GenerationFrontendSchema = z
  .strictObject({
    ref: z.string().min(1),
    domainOwnerPublicKey: z.string().regex(/^0x04[0-9a-fA-F]{128}$/),
    profileUrl: HttpUrl,
    url: HttpUrl,
    repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
    revision: z.string().regex(/^[0-9a-f]{40}$/),
    label: z.string().regex(/^[a-z0-9][a-z0-9-]{0,23}$/),
    profileSnapshot: z.string().min(1),
    profileSnapshotSha256: Hash,
    profileId: z.string().min(1),
    versionId: z.string().min(1),
    target: z.literal('staging'),
    accountService: z.strictObject({
      accountId: z.literal('482881544723'),
      region: z.literal('eu-west-2'),
      stateBucket: z.literal('obsidion-tfstate-staging'),
      listenerPriority: z.number().int().min(1000).max(49999),
      migrationAttempt: z.number().int().min(0).default(0),
    }),
    claimFpc: FrontendClaimFpcSchema,
  })
  .superRefine((config, ctx) => {
    const expected = {
      url: `https://wallet-gen-${config.label}.staging.zk.money/`,
      profileId: `staging-gen-${config.label}`,
      profileUrl: `https://cdn.staging.zk.money/profiles/staging-gen-${config.label}.json`,
    };
    for (const key of ['url', 'profileId', 'profileUrl'] as const) {
      if (config[key] !== expected[key]) {
        ctx.addIssue({ code: 'custom', path: [key], message: `Use the generation destination ${expected[key]}.` });
      }
    }
  });

const CanonicalStagingFrontendSchema = z.strictObject({
  target: z.literal('canonical-staging'),
  l1RpcOverrideSha256: Hash.optional(),
  claimFpc: FrontendClaimFpcSchema,
  supersedes: Hash.optional(),
  artifacts: z.record(
    AztecField,
    z.strictObject({
      url: HttpUrl.refine(value => value.startsWith('https://')),
      sha256: Hash,
      file: z.string().min(1).optional(),
    }),
  ),
  ref: z.string().min(1),
  repository: z.literal('aztec-labs-eng/obsidion-wallet'),
  revision: z.string().regex(/^[0-9a-f]{40}$/),
  label: Name,
  url: z.literal('https://wallet.staging.zk.money/'),
  profileUrl: z.literal('https://cdn.staging.zk.money/profiles/staging-v5.json'),
  profileId: z.literal('staging-v5'),
  versionId: z.string().regex(/^[A-Za-z0-9_.-]+$/),
  profileSnapshot: z.string().min(1),
  profileSnapshotSha256: Hash,
  accountId: z.literal('482881544723'),
  region: z.literal('eu-west-2'),
  domainOwnerPublicKey: z.string().regex(/^0x04[0-9a-fA-F]{128}$/),
  nodeAuthorization: z
    .strictObject({
      url: HttpUrl,
      name: z.literal('/obsidion/staging/common/AZTEC_NODE_API_KEY'),
      version: z.number().int().positive(),
    })
    .optional(),
  viewerAuthorization: z.union([
    z.strictObject({
      name: z.literal('/obsidion/staging/web-wallet/CANONICAL_VIEWER_AUTHORIZATION'),
      version: z.number().int().positive(),
    }),
    z.strictObject({
      service: z.literal('cloudfront-kvs'),
      arn: z.string().regex(/^arn:aws:cloudfront::482881544723:key-value-store\/[a-f0-9-]+$/),
      key: z.literal('basic-auth'),
      etag: z.string().min(1),
      functionName: z.literal('obsidion-staging-web-wallet-viewer-request'),
    }),
  ]),
  storage: z.strictObject({
    walletBucket: z.string().min(3),
    profileBucket: z.string().min(3),
    walletDistribution: z.string().min(1),
    profileDistribution: z.string().min(1),
  }),
  accountService: z.strictObject({
    mode: z.literal('existing'),
    url: z.literal('https://account.staging.zk.money'),
    cluster: z.string().min(1),
    service: z.string().min(1),
    testMode: z.boolean(),
    databaseParameter: z.literal('/obsidion/staging/account-service/DATABASE_URL'),
  }),
});
const CanonicalProductionFrontendSchema = CanonicalStagingFrontendSchema.extend({
  target: z.literal('canonical-production'),
  ref: z.string().regex(/^v[0-9]+\.[0-9]+\.[0-9]+-desired$/),
  url: z.literal('https://wallet.zk.money/'),
  profileUrl: z.literal('https://cdn.zk.money/profiles/prod-v5.json'),
  profileId: z.literal('prod-v5'),
  accountId: z.literal('478111025638'),
  nodeAuthorization: z
    .strictObject({
      url: HttpUrl,
      name: z.literal('/obsidion/prod/common/AZTEC_NODE_API_KEY'),
      version: z.number().int().positive(),
    })
    .optional(),
  viewerAuthorization: z.union([
    z.strictObject({
      name: z.literal('/obsidion/prod/web-wallet/CANONICAL_VIEWER_AUTHORIZATION'),
      version: z.number().int().positive(),
    }),
    z.strictObject({
      service: z.literal('cloudfront-kvs'),
      arn: z.string().regex(/^arn:aws:cloudfront::478111025638:key-value-store\/[a-f0-9-]+$/),
      key: z.literal('basic-auth'),
      etag: z.string().min(1),
      functionName: z.literal('obsidion-prod-web-wallet-viewer-request'),
    }),
  ]),
  accountService: CanonicalStagingFrontendSchema.shape.accountService.extend({
    url: z.literal('https://account.zk.money'),
    testMode: z.literal(false),
    databaseParameter: z.literal('/obsidion/prod/account-service/DATABASE_URL'),
  }),
});
export const CanonicalFrontendSchema = z.union([CanonicalStagingFrontendSchema, CanonicalProductionFrontendSchema]);
export const FrontendSchema = z.union([GenerationFrontendSchema, CanonicalFrontendSchema]);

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
    registrationOwner: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('secret'), signer: SignerSchema }),
      z.strictObject({
        kind: z.literal('kms'),
        address: NonzeroAddress,
        keyArn: z.string().regex(/^arn:aws:kms:[a-z0-9-]+:[0-9]{12}:key\/[a-f0-9-]+$/),
        region: z.string().min(1),
      }),
    ]),
    services: SharedServicesSchema,
    runtimeGeneration: Name.optional(),
    activeLabel: Name,
    manifest: z.strictObject({
      bucket: z.string().min(3),
      key: z.string().min(1),
      distributionId: z.string().min(1),
      kmsKeyArn: z.string().startsWith('arn:'),
      publicUrl: HttpUrl,
      resolverGatewayUrl: z.string().url(),
      accountServiceUrl: HttpUrl,
      ensDomain: z.string(),
    }),
    labels: z.record(Name, z.discriminatedUnion('mode', [ManagedLabelSchema, ExternalLabelSchema, AdoptedLabelSchema])),
    zkMoney: FrontendSchema.optional(),
  })
  .superRefine((spec, ctx) => {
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
    if (spec.zkMoney?.claimFpc && spec.labels[spec.zkMoney.label]?.mode !== 'managed') {
      ctx.addIssue({
        code: 'custom',
        path: ['zkMoney', 'claimFpc'],
        message: 'ClaimFPC writes require a managed label.',
      });
    }
    if (spec.zkMoney && spec.zkMoney.label !== spec.activeLabel) {
      ctx.addIssue({
        code: 'custom',
        path: ['zkMoney', 'label'],
        message: 'The frontend must select the active label.',
      });
    }
    if (spec.zkMoney && !spec.labels[spec.zkMoney.label]) {
      ctx.addIssue({
        code: 'custom',
        path: ['zkMoney', 'label'],
        message: 'The frontend label is absent from desired state.',
      });
    }
    if (spec.zkMoney && spec.environment !== (spec.zkMoney.target === 'canonical-production' ? 'prod' : 'staging')) {
      ctx.addIssue({
        code: 'custom',
        path: ['zkMoney', 'target'],
        message: 'The frontend target must match its environment.',
      });
    }
    if (
      spec.zkMoney?.target === 'canonical-production' &&
      (spec.l1.chainId !== '1' || spec.aws.accountId !== '432342420910' || spec.aws.region !== 'us-east-1')
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['zkMoney', 'target'],
        message: 'Production requires Ethereum mainnet and the Oxide production account in us-east-1.',
      });
    }
    for (const [label, config] of Object.entries(spec.labels)) {
      if (config.mode === 'managed' && config.owner !== spec.l1.deployer.address) {
        ctx.addIssue({
          code: 'custom',
          path: ['labels', label, 'owner'],
          message: 'The initial owner must be the configured deployer. Use postDeployOwner for transfer.',
        });
      }
    }
  });

export type DesiredEnvironment = z.infer<typeof DesiredEnvironmentSchema>;
export type EnvironmentContracts = z.infer<typeof EnvironmentContractsSchema>;
export type ManagedLabel = z.infer<typeof ManagedLabelSchema>;

export function readDesiredEnvironment(file: string): { spec: DesiredEnvironment; file: string; digest: string } {
  const resolved = path.resolve(file);
  const spec = DesiredEnvironmentSchema.parse(JSON.parse(readFileSync(resolved, 'utf8')));
  return { spec, file: resolved, digest: digest(spec) };
}

export function runtimeGeneration(spec: DesiredEnvironment): string {
  return spec.runtimeGeneration ?? ('mode' in spec.contracts ? spec.contracts.generation : '');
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
