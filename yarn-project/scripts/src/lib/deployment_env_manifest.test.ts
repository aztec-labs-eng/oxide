import { describe, expect, it } from '@jest/globals';

import { type DeploymentEnvManifest, type SharedConfig, loadValidator, zeroShared } from './deployment_env_manifest.js';

const ADDR = '0x00000000000000000000000000000000000000a1';

function document(shared: Record<string, unknown>): DeploymentEnvManifest {
  return { schemaVersion: '3', shared: shared as unknown as SharedConfig, versions: {} };
}

describe('v3 manifest schema: shared registry shapes', () => {
  const validate = loadValidator();

  it('accepts the split pair', () => {
    expect(validate(document({ ...zeroShared(), nameRegistry: ADDR, accountMetadataRegistry: ADDR }))).toBe(true);
  });

  it('accepts the pre-split shape a live env carries (one accountRegistry, no split fields)', () => {
    const { nameRegistry: _a, accountMetadataRegistry: _b, ...legacy } = zeroShared();
    expect(validate(document({ ...legacy, accountRegistry: ADDR }))).toBe(true);
  });

  it('rejects a shared block with no registry and one with half of the pair; accepts all three fields', () => {
    const { nameRegistry: _a, accountMetadataRegistry: _b, ...none } = zeroShared();
    expect(validate(document(none))).toBe(false);
    expect(validate(document({ ...none, nameRegistry: ADDR }))).toBe(false);
    expect(validate(document({ ...none, accountMetadataRegistry: ADDR }))).toBe(false);
    expect(
      validate(document({ ...zeroShared(), nameRegistry: ADDR, accountMetadataRegistry: ADDR, accountRegistry: ADDR })),
    ).toBe(true);
  });
});
