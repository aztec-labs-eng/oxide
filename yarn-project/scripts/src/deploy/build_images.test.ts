import { describe, expect, it } from '@jest/globals';

import { dockerBuildTask, parseRegistryCaches } from './build_images.js';

describe('registry build cache', () => {
  it('parses cache endpoints by image', () => {
    expect(
      parseRegistryCaches(
        JSON.stringify({
          'tee-proxy': { from: 'repo:old', to: 'repo:new' },
          relayer: { to: 'repo:current' },
        }),
      ),
    ).toEqual({
      'tee-proxy': { from: 'repo:old', to: 'repo:new' },
      relayer: { from: undefined, to: 'repo:current' },
    });
  });

  it('rejects unknown cache fields', () => {
    expect(() => parseRegistryCaches('{"relayer":{"latest":"repo:tag"}}')).toThrow(
      'OXIDE_BUILD_CACHE_CONFIG.relayer.latest is not supported',
    );
  });

  it('uses Buildx registry import and maximal export', () => {
    const previous = process.env.OXIDE_BUILDX_BUILDER;
    process.env.OXIDE_BUILDX_BUILDER = 'oxide-remote-builder';
    try {
      const task = dockerBuildTask(
        '/repo',
        { name: 'relayer', dockerfile: 'relayer/Dockerfile' },
        'tree-digest',
        '123',
        { from: 'repo:old', to: 'repo:new' },
      );
      expect(task.argv.slice(0, 7)).toEqual([
        'docker',
        'buildx',
        'build',
        '--builder',
        'oxide-remote-builder',
        '--load',
        '--cache-from',
      ]);
      expect(task.argv).toContain('type=registry,ref=repo:old');
      expect(task.argv).toContain('type=registry,ref=repo:new,mode=max,image-manifest=true,oci-mediatypes=true');
    } finally {
      if (previous === undefined) {
        delete process.env.OXIDE_BUILDX_BUILDER;
      } else {
        process.env.OXIDE_BUILDX_BUILDER = previous;
      }
    }
  });
});
