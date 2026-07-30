import { describe, expect, it } from '@jest/globals';

import type { EnclaveBuildProvenance } from '../../lib/state.js';
import { type ImageProvenance, type PortalContext, imageTag, joinProvenance, parseHostDeploy } from './enclave.js';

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
  const reported = { pcr0: 'aa11', eifSha256: 'bb22', nitroCliVersion: '1.3.4-1.amzn2023' };

  it('reads the sentinel out of surrounding host chatter', () => {
    const stdout = ['Downloading image...', `::oxide-host-deploy::${JSON.stringify(reported)}`, 'done'].join('\n');
    expect(parseHostDeploy(stdout)).toEqual(reported);
  });

  it('ignores fields the host reports beyond the required ones', () => {
    const stdout = `::oxide-host-deploy::${JSON.stringify({ ...reported, extra: 'x' })}`;
    expect(parseHostDeploy(stdout)).toEqual(reported);
  });

  it('rejects output with no sentinel', () => {
    expect(() => parseHostDeploy('docker pull failed')).toThrow(/no ::oxide-host-deploy:: line/);
  });

  it('rejects a sentinel whose payload is not JSON', () => {
    expect(() => parseHostDeploy('::oxide-host-deploy::not-json')).toThrow(/not JSON/);
  });

  // nitro-cli's version is half of what determines PCR0, so a payload without it is not a usable record.
  it.each([['pcr0'], ['eifSha256'], ['nitroCliVersion']])('rejects a payload missing %s', field => {
    const partial: Record<string, string> = { ...reported };
    delete partial[field];
    expect(() => parseHostDeploy(`::oxide-host-deploy::${JSON.stringify(partial)}`)).toThrow(/missing/);
  });
});

describe('joinProvenance', () => {
  const image: ImageProvenance = {
    sourceHash: 'a'.repeat(64),
    sourceDateEpoch: '1750000000',
    l1ChainId: '11155111',
    imageId: `sha256:${'b'.repeat(64)}`,
    enclaveImageDigest: `sha256:${'c'.repeat(64)}`,
    proxyImageDigest: `sha256:${'d'.repeat(64)}`,
  };
  const stored: EnclaveBuildProvenance = { ...image, nitroCliVersion: '1.3.3-1.amzn2023' };

  it('takes the image half from this run when it built', () => {
    expect(joinProvenance(image, '1.3.4-1.amzn2023', undefined)).toEqual({
      ...image,
      nitroCliVersion: '1.3.4-1.amzn2023',
    });
  });

  // A restage reuses the images but always rebuilds the EIF, so only the nitro-cli half is fresh.
  it('carries the stored image half forward when this run reused images', () => {
    expect(joinProvenance(null, '1.3.4-1.amzn2023', stored)).toEqual({ ...image, nitroCliVersion: '1.3.4-1.amzn2023' });
  });

  it('overwrites a stored nitro-cli version that has since drifted', () => {
    const joined = joinProvenance(null, '1.3.9-2.amzn2023', stored);
    expect(joined?.nitroCliVersion).toBe('1.3.9-2.amzn2023');
  });

  it('prefers a fresh image half over the stored one', () => {
    const rebuilt = { ...image, imageId: `sha256:${'e'.repeat(64)}` };
    expect(joinProvenance(rebuilt, '1.3.4-1.amzn2023', stored)?.imageId).toBe(rebuilt.imageId);
  });

  // Complete-or-absent: half a record would read as a checkable claim about a rebuild without being one.
  it('records nothing when no image half exists in either source', () => {
    expect(joinProvenance(null, '1.3.4-1.amzn2023', undefined)).toBeUndefined();
  });

  it('records nothing when the host reported no nitro-cli version', () => {
    expect(joinProvenance(image, '', undefined)).toBeUndefined();
  });
});
