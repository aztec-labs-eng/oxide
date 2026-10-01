import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseJson, record, requireValue, root, stringField } from './commands.js';

export type DeployEnvironment = {
  name: string; accountId: string; region: string; hostedZoneId: string; domain: string;
};

export const environmentName = /^[a-z][a-z0-9-]*$/;

// The one way deployment commands learn their environment: TARGET_ENVIRONMENT, resolved against
// the facts in infra/root/env.json. There is no default.
export function deployEnvironment(name: unknown = process.env.TARGET_ENVIRONMENT): DeployEnvironment {
  const environment = stringField(name, 'TARGET_ENVIRONMENT', environmentName);
  const catalog = record(parseJson(readFileSync(path.join(root, 'infra/root/env.json')), 'infra/root/env.json'),
    'infra/root/env.json');
  const facts = record(record(catalog.environments, 'environments')[environment],
    `environment ${environment} in infra/root/env.json`);
  const region = stringField(facts.region, `${environment} region`, /^[a-z]{2}-[a-z]+-[0-9]$/);
  requireValue(!process.env.AWS_REGION || process.env.AWS_REGION === region,
    `AWS_REGION differs from the ${environment} region ${region}`);
  return {
    name: environment,
    region,
    accountId: stringField(facts.accountId, `${environment} accountId`, /^[0-9]{12}$/),
    hostedZoneId: stringField(facts.hostedZoneId, `${environment} hostedZoneId`, /^Z[A-Z0-9]+$/),
    domain: stringField(facts.domain, `${environment} domain`, /^[a-z0-9][a-z0-9.-]+$/),
  };
}
