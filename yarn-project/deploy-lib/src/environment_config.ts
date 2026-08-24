/* eslint-disable camelcase -- keys mirror the external infra/environments.yaml contract */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { z } from 'zod';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const ENVIRONMENTS_PATH = path.join(REPO_ROOT, 'infra', 'environments.yaml');

const EnvironmentNameSchema = z.string().regex(/^[a-z][a-z0-9-]{1,30}$/);
const FqdnSchema = z
  .string()
  .regex(/^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/);
const AccountIdSchema = z.string().regex(/^\d{12}$/);
const RegionSchema = z.string().regex(/^[a-z]{2}(?:-gov)?-[a-z]+-\d+$/);
const OrganizationIdSchema = z.string().regex(/^o-[a-z0-9]{10,32}$/);
const IamRoleArnSchema = z.string().regex(/^arn:aws:iam::\d{12}:role\/[A-Za-z0-9+=,.@_/-]+$/);
const CidrSchema = z.string().refine(value => {
  const [address, prefix, extra] = value.split('/');
  const octets = address?.split('.') ?? [];
  return (
    extra === undefined &&
    /^(?:\d|[12]\d|3[0-2])$/.test(prefix ?? '') &&
    octets.length === 4 &&
    octets.every(octet => /^\d{1,3}$/.test(octet) && Number(octet) <= 255)
  );
}, 'invalid IPv4 CIDR');

const PublicEdgeSchema = z.discriminatedUnion('enabled', [
  z.object({ enabled: z.literal(false), incomplete_reason: z.string().min(1).optional() }).strict(),
  z
    .object({
      enabled: z.literal(true),
      zone_name: FqdnSchema,
      delegation: z.object({ mode: z.enum(['same-account', 'external']), parent_zone_name: FqdnSchema }).strict(),
      certificate: z
        .object({
          region: RegionSchema,
          primary_domain: FqdnSchema,
          subject_alternative_names: z.array(FqdnSchema),
        })
        .strict(),
    })
    .strict(),
]);

const EnvironmentSchema = z
  .object({
    tier: z.enum(['development', 'testnet', 'production']),
    aws: z
      .object({
        account_id: AccountIdSchema,
        region: RegionSchema,
        organization_id: OrganizationIdSchema.nullable(),
        require_default_vpc: z.boolean(),
        operator_principal_arns: z.array(IamRoleArnSchema),
        github_oidc: z.object({}).strict(),
      })
      .strict(),
    lifecycle: z.object({ ephemeral: z.boolean(), allow_automated_destroy: z.boolean() }).strict(),
    chain: z.object({ l1_chain_id: z.string().regex(/^\d+$/) }).strict(),
    network_access: z.object({ allowed_ssh_cidr: CidrSchema, account_public_cidr: CidrSchema }).strict(),
    key_policy: z.object({ step_up_mechanism: z.enum(['iam-mfa', 'principal-tag', 'none']) }).strict(),
    public_edge: PublicEdgeSchema,
  })
  .strict()
  .superRefine((environment, context) => {
    const incomplete = !environment.public_edge.enabled && environment.public_edge.incomplete_reason !== undefined;
    if (!incomplete && environment.aws.organization_id === null) {
      context.addIssue({ code: 'custom', path: ['aws', 'organization_id'], message: 'organization id is required' });
    }
    if (!incomplete && environment.aws.operator_principal_arns.length === 0) {
      context.addIssue({
        code: 'custom',
        path: ['aws', 'operator_principal_arns'],
        message: 'at least one operator is required',
      });
    }
    if (new Set(environment.aws.operator_principal_arns).size !== environment.aws.operator_principal_arns.length) {
      context.addIssue({
        code: 'custom',
        path: ['aws', 'operator_principal_arns'],
        message: 'operators must be unique',
      });
    }
    for (const arn of environment.aws.operator_principal_arns) {
      if (arn.split(':')[4] !== environment.aws.account_id) {
        context.addIssue({
          code: 'custom',
          path: ['aws', 'operator_principal_arns'],
          message: 'operator account mismatch',
        });
      }
    }
    if (environment.lifecycle.allow_automated_destroy && !environment.lifecycle.ephemeral) {
      context.addIssue({
        code: 'custom',
        path: ['lifecycle'],
        message: 'automated destroy requires ephemeral lifecycle',
      });
    }
    if (environment.public_edge.enabled && environment.public_edge.certificate.region !== environment.aws.region) {
      context.addIssue({
        code: 'custom',
        path: ['public_edge', 'certificate', 'region'],
        message: 'certificate region mismatch',
      });
    }
  });

const ContractSchema = z
  .object({
    schema_version: z.literal(1),
    github_oidc_defaults: z
      .object({
        url: z.url(),
        audiences: z.array(z.string().min(1)).min(1),
        thumbprints: z.array(z.string().regex(/^[0-9a-f]{40}$/)).min(1),
      })
      .strict(),
    environments: z.record(EnvironmentNameSchema, EnvironmentSchema),
  })
  .strict();

export type EnvironmentName = string;
export type EnvironmentTier = z.infer<typeof EnvironmentSchema>['tier'];
export type EnvironmentConfig = z.infer<typeof EnvironmentSchema> & { name: EnvironmentName };
export type EnvironmentContract = z.infer<typeof ContractSchema>;

let cachedContract: EnvironmentContract | undefined;

export function parseEnvironmentContract(source: string): EnvironmentContract {
  return ContractSchema.parse(parse(source));
}

export function environmentContract(): EnvironmentContract {
  cachedContract ??= parseEnvironmentContract(readFileSync(ENVIRONMENTS_PATH, 'utf8'));
  return cachedContract;
}

export function supportedEnvironments(): EnvironmentName[] {
  return Object.keys(environmentContract().environments).sort();
}

export function environmentFor(name: string): EnvironmentConfig {
  const environment = environmentContract().environments[name];
  if (!environment) {
    throw new Error(`env '${name}' not supported. Supported: ${supportedEnvironments().join(', ')}.`);
  }
  return { ...environment, name };
}
