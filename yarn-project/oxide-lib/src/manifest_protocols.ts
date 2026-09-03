export const ENTRY_SCHEMA_VERSION = '1';
export const RELAYER_PROTOCOL = '1.0.0';
export const RESOLVER_PROTOCOL = '1.0.0';
export const PRE_REGISTRY_SPLIT_PROTOCOL = '0.1.0';
export const RELAYER_SURFACE_SHA256 = 'ead3aca6e4d3a899501356200425c241f82d3d30d5f2f9f9f1125fd8d6db0434';

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

export function protocolMajor(semver: string): number {
  const match = SEMVER.exec(semver);
  if (!match) {
    throw new Error(`"${semver}" is not a semver (major.minor.patch)`);
  }
  return Number(match[1]);
}
