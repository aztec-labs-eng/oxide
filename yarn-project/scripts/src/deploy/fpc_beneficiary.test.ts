import type { FpcBeneficiaryBurn } from '@oxide/deploy-lib/state.js';
import { describe, expect, it, jest } from '@jest/globals';

import { assertFpcBeneficiaryFresh } from './fpc_beneficiary.js';

const A = `0x${'11'.repeat(32)}`;
const B = `0x${'22'.repeat(32)}`;

function burn(beneficiary: string): FpcBeneficiaryBurn {
  return { beneficiary, portal: '0xportal', fpcFunder: '0xfunder', version: 'v3' };
}

describe('assertFpcBeneficiaryFresh', () => {
  it('passes on the first bringup of a deployment env', () => {
    expect(() => assertFpcBeneficiaryFresh(A, [], { deploymentEnv: 'dev', acknowledged: false })).not.toThrow();
  });

  it('passes a beneficiary no portal has baked in', () => {
    expect(() => assertFpcBeneficiaryFresh(B, [burn(A)], { deploymentEnv: 'dev', acknowledged: false })).not.toThrow();
  });

  it('refuses a beneficiary an earlier portal already baked in', () => {
    expect(() => assertFpcBeneficiaryFresh(A, [burn(A)], { deploymentEnv: 'dev', acknowledged: false })).toThrow(
      /already baked into portal 0xportal \(version v3\)/,
    );
  });

  it('points at the salt bump and the re-seed', () => {
    expect(() => assertFpcBeneficiaryFresh(A, [burn(A)], { deploymentEnv: 'dev', acknowledged: false })).toThrow(
      /CLAIM_FPC_SALT.*--fpc-beneficiary 0x… --force/s,
    );
  });

  it('matches case-insensitively', () => {
    expect(() =>
      assertFpcBeneficiaryFresh(A.toUpperCase().replace('0X', '0x'), [burn(A)], {
        deploymentEnv: 'dev',
        acknowledged: false,
      }),
    ).toThrow(/already baked/);
  });

  it('warns instead of throwing once acknowledged', () => {
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(() => assertFpcBeneficiaryFresh(A, [burn(A)], { deploymentEnv: 'dev', acknowledged: true })).not.toThrow();
      expect(spy).toHaveBeenCalledWith(expect.stringMatching(/WARNING: reusing FPC beneficiary/));
    } finally {
      spy.mockRestore();
    }
  });
});
