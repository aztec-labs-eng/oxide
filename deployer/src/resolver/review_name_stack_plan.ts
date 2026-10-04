import { readFileSync } from 'node:fs';

import { address, parseJson, record, requireValue, stringField } from '../lib/commands.js';
import { type AccountFactoryPins, requirePlanMatchesPins } from './account_factory_pins.js';

const required: Record<string, string[]> = {
  'stealth-deposit': ['contract:sipaFactory', 'contract:depositSIPA', 'call:blessDepositSIPA'],
  'name-registration': [
    'contract:nameRegistry',
    'contract:accountMetadataRegistry',
    'contract:namePortal',
    'contract:accountFactory',
    'contract:registrationController',
    'contract:registrationSIPA',
    'contract:updateMetadataSIPA',
    'call:setAccountMetadataRegistry',
    'call:setRegistrationController',
    'call:blessRegistrationSIPA',
    'call:blessUpdateMetadataSIPA',
  ],
  resolver: [
    'contract:resolverRelations',
    'contract:resolverTranscript',
    'contract:resolverVerifier',
    'contract:resolver',
  ],
};

export function reviewNameStackPlan(args: string[]): void {
  const [release, file, pinsFile, ...extra] = args;
  requireValue(
    release &&
      file &&
      extra.length === 0 &&
      release in required &&
      (release === 'name-registration') === Boolean(pinsFile),
    'usage: review_name_stack_plan stealth-deposit|name-registration|resolver PLAN_JSON [ACCOUNT_FACTORY_PINS_JSON]',
  );
  const plan = record(parseJson(readFileSync(file), 'name stack Etherplan plan'), 'name stack Etherplan plan');
  if (pinsFile) {
    requirePlanMatchesPins(plan, parseJson(readFileSync(pinsFile), 'account factory pins') as AccountFactoryPins);
  }
  requireValue(Array.isArray(plan.resources), 'Etherplan plan has no resource list');
  const resources = plan.resources.map(value => record(value, 'planned resource'));
  const ids = new Set(resources.map(value => stringField(value.id, 'resource ID')));
  for (const id of required[release]!) {
    requireValue(ids.has(id), `${release} plan omits ${id}`);
  }
  if (release === 'stealth-deposit' && ids.has('external:depositPriceFeed')) {
    for (const id of ['contract:depositSubsidy', 'call:setDepositConfig']) {
      requireValue(ids.has(id), `stealth-deposit plan omits ${id}`);
    }
  }
  requireValue(
    resources.every(value => !['destroy', 'replace', 'delete'].includes(String(value.action))),
    `${release} plan contains a destructive action`,
  );
  const contracts = resources.filter(value => String(value.id).startsWith('contract:'));
  for (const contract of contracts) stringField(contract.address, `${contract.id} address`, address);
  const idsWithAddress = contracts
    .filter(value => required[release]!.includes(String(value.id)))
    .map(value => String(value.address).toLowerCase());
  requireValue(
    new Set(idsWithAddress).size === idsWithAddress.length,
    `${release} plan has duplicate contract addresses`,
  );
  if (release === 'resolver') {
    requireValue(
      resources.every(value => !String(value.id).startsWith('call:')),
      'resolver plan must leave NameRegistry resolver pointer unchanged',
    );
  }
  console.log(
    JSON.stringify(
      {
        release,
        planHash: plan.planHash,
        resources: resources.map(value => ({ id: value.id, action: value.action, address: value.address })),
        warnings: plan.warnings,
      },
      null,
      2,
    ),
  );
}

export function verifyNameStackRepeatPlan(args: string[]): void {
  const [release, file, ...extra] = args;
  requireValue(
    release && file && extra.length === 0 && release in required,
    'usage: verify_name_stack_repeat_plan RELEASE PLAN_JSON',
  );
  const plan = record(parseJson(readFileSync(file), 'repeat Etherplan plan'), 'repeat Etherplan plan');
  requireValue(Array.isArray(plan.resources), 'repeat plan has no resources');
  const resources = plan.resources.map(value => record(value, 'repeat resource'));
  requireValue(
    resources.every(value => value.action === 'reuse'),
    `${release} repeat plan would deploy a contract or repeat an owner call`,
  );
  for (const id of required[release]!) {
    requireValue(
      resources.some(value => value.id === id),
      `${release} repeat plan omits ${id}`,
    );
  }
  console.log(`${release} repeat plan reuses all contracts and calls`);
}
