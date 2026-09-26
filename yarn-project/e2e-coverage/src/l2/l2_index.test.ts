import { FunctionSelector, loadContractArtifact } from '@aztec/stdlib/abi';
import { getContractClassFromArtifact } from '@aztec/stdlib/contract';

import { beforeAll, describe, expect, it } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { type E2ECoverageConfig, loadConfig } from '../config.js';
import type { L2Index } from './l2_format.js';
import { buildL2Index } from './l2_index.js';

const repo = fileURLToPath(new URL('../../../..', import.meta.url));
const TOKEN = `${repo}noir-projects/oxide_token_contract/target/oxide_token_contract-OxideToken.json`;
const BROADCASTER = `${repo}noir-projects/broadcaster_contract/target/broadcaster_contract-Broadcaster.json`;

/** The fixture config with the real Oxide Noir artifacts, which the bootstrap builds. */
function l2Config(): E2ECoverageConfig {
  const config = loadConfig(new URL('../../fixtures/forge-project/e2e-coverage.config.json', import.meta.url));
  return { ...config, root: repo, l2: { artifacts: [TOKEN, BROADCASTER], notApplicable: ['direct'] } };
}

describe('buildL2Index on the Oxide contracts', () => {
  let index: L2Index;
  const byId = (id: string) => index.units.find(u => u.id === id);

  beforeAll(async () => {
    index = (await buildL2Index(l2Config()))!;
  });

  it('lists every private, utility and public entrypoint, and gates all but public views', () => {
    expect(byId('noir:OxideToken.transfer')).toMatchObject({ kind: 'private', gated: true });
    expect(byId('noir:OxideToken.recurse_subtract_balance_internal')).toMatchObject({ kind: 'private', gated: true });
    expect(byId('noir:OxideToken.store_deposit')).toMatchObject({ kind: 'utility', gated: true });
    expect(byId('noir:OxideToken.constructor')).toMatchObject({ kind: 'public', gated: true });
    expect(byId('noir:OxideToken.consume_signer_registration')).toMatchObject({ kind: 'public', gated: true });
    expect(byId('noir:OxideToken.decimals')).toMatchObject({ kind: 'public', gated: false });
    expect(byId('noir:Broadcaster.broadcast_l1_operation_2k')).toMatchObject({ kind: 'private', gated: true });
    expect(byId('noir:Broadcaster.l1_operation_event')).toMatchObject({ kind: 'public', gated: true });
  });

  it('leaves out the aztec-nr macro functions', () => {
    const names = index.units.map(u => u.name);
    for (const macro of ['public_dispatch', 'sync_state', 'offchain_receive']) {
      expect(names).not.toContain(macro);
    }
  });

  it('keeps the class id, the public selectors and the artifact of each contract', async () => {
    const artifact = loadContractArtifact(JSON.parse(readFileSync(TOKEN, 'utf8')));
    const token = index.contracts.find(c => c.name === 'OxideToken')!;
    expect(token.classId).toBe((await getContractClassFromArtifact(artifact)).id.toString());
    expect(token.artifact).toBe('noir-projects/oxide_token_contract/target/oxide_token_contract-OxideToken.json');
    const consume = artifact.nonDispatchPublicFunctions.find(f => f.name === 'consume_signer_registration')!;
    const selector = (await FunctionSelector.fromNameAndParameters(consume.name, consume.parameters)).toString();
    expect(token.publicSelectors[selector]).toBe('consume_signer_registration');
    expect(index.notApplicable).toEqual(['direct']);
  });
});
