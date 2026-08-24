/* eslint-disable camelcase -- these keys are the external deploy.yaml schema */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { z } from 'zod';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

const WaveSchema = z.object({
  name: z.string().min(1),
  stacks: z.array(z.string().regex(/^[a-z0-9-]+$/)).min(1),
});

const DeployConfigSchema = z
  .object({
    schema_version: z.literal(1),
    bootstrap: z.object({
      state_key_prefix: z.string().min(1),
      layout: z.enum(['flat', 'stacks', 'roots']),
      ec2_key_stack: z.string().nullable(),
      apply: z.array(WaveSchema).min(1),
      destroy: z.array(WaveSchema).min(1),
      after_apply: z.string().nullable().optional(),
      after_destroy: z.string().nullable().optional(),
    }),
    environments: z.record(
      z.string().regex(/^[a-z][a-z0-9-]*$/),
      z.object({
        aws: z.object({
          account_id: z.string().regex(/^\d{12}$/),
          region: z.string().regex(/^[a-z]{2}-[a-z]+-\d$/),
        }),
        bootstrap: z.record(z.string(), z.unknown()),
      }),
    ),
  })
  .superRefine((config, context) => {
    const applied = config.bootstrap.apply.flatMap(wave => wave.stacks);
    const destroyed = config.bootstrap.destroy.flatMap(wave => wave.stacks);
    if (new Set(applied).size !== applied.length) {
      context.addIssue({ code: 'custom', message: 'a stack appears more than once in bootstrap.apply' });
    }
    for (const stack of destroyed) {
      if (!applied.includes(stack)) {
        context.addIssue({ code: 'custom', message: `bootstrap.destroy contains unknown stack '${stack}'` });
      }
    }
    const keyStack = config.bootstrap.ec2_key_stack;
    if (keyStack && !applied.includes(keyStack)) {
      context.addIssue({ code: 'custom', message: `ec2_key_stack '${keyStack}' is absent from bootstrap.apply` });
    }
  });

export type Deployable = 'world' | 'protocol' | 'resolver' | 'relayer';
export type DeployConfig = z.infer<typeof DeployConfigSchema>;

export function deployConfigFor(deployable: Deployable): DeployConfig {
  const configPath = path.join(REPO_ROOT, 'infra', deployable, 'deploy.yaml');
  return DeployConfigSchema.parse(parse(readFileSync(configPath, 'utf8')));
}
