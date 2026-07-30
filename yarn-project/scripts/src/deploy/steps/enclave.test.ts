import { describe, expect, it } from '@jest/globals';

import { type PortalContext, imageTag, parseHostDeploy } from './enclave.js';

const ctx: PortalContext = {
  portalAddress: '0xportal',
  l1ChainId: '11155111',
  l2TokenAddress: '0xtoken',
  rollupVersion: '3',
};

describe('imageTag', () => {
  // Pins the tag to `sha256("<portal>/<chain>/<token>/<rollup>")` truncated to 12 hex, so images
  // already in ECR under a tag from a prior deploy still resolve as present and are reused.
  it('is version + short sha + the portal-context hash', () => {
    expect(imageTag('v4', 'abc1234', ctx)).toBe('v4-abc1234-76c1b3554fd7');
  });

  it('changes when any element of the portal context changes', () => {
    const tags = new Set([
      imageTag('v4', 'abc1234', ctx),
      imageTag('v4', 'abc1234', { ...ctx, portalAddress: '0xother' }),
      imageTag('v4', 'abc1234', { ...ctx, l1ChainId: '1' }),
      imageTag('v4', 'abc1234', { ...ctx, l2TokenAddress: '0xother' }),
      imageTag('v4', 'abc1234', { ...ctx, rollupVersion: '4' }),
    ]);
    expect(tags.size).toBe(5);
  });

  it('is stable across calls, which is what makes tag reuse safe', () => {
    expect(imageTag('v4', 'abc1234', ctx)).toBe(imageTag('v4', 'abc1234', { ...ctx }));
  });
});

describe('parseHostDeploy', () => {
  const payload = '{"pcr0":"aa11","eifSha256":"bb22"}';

  it('reads the sentinel out of surrounding host chatter', () => {
    const stdout = ['Downloading image...', `::oxide-host-deploy::${payload}`, 'done'].join('\n');
    expect(parseHostDeploy(stdout)).toEqual({ pcr0: 'aa11', eifSha256: 'bb22' });
  });

  it('ignores fields the host reports beyond the two required ones', () => {
    const stdout = `::oxide-host-deploy::{"pcr0":"aa11","eifSha256":"bb22","extra":"x"}`;
    expect(parseHostDeploy(stdout)).toEqual({ pcr0: 'aa11', eifSha256: 'bb22' });
  });

  it('rejects output with no sentinel', () => {
    expect(() => parseHostDeploy('docker pull failed')).toThrow(/no ::oxide-host-deploy:: line/);
  });

  it('rejects a sentinel whose payload is not JSON', () => {
    expect(() => parseHostDeploy('::oxide-host-deploy::not-json')).toThrow(/not JSON/);
  });

  it.each([['{"eifSha256":"bb22"}'], ['{"pcr0":"aa11"}'], ['{}']])('rejects the partial payload %s', bad => {
    expect(() => parseHostDeploy(`::oxide-host-deploy::${bad}`)).toThrow(/missing pcr0 or eifSha256/);
  });
});
