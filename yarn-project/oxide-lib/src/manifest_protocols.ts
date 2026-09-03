export const RELAYER_PROTOCOL = '1.0.0';
export const RESOLVER_PROTOCOL = '1.0.0';
export const PRE_REGISTRY_SPLIT_PROTOCOL = '0.1.0';

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

export function protocolMajor(semver: string): number {
  const match = SEMVER.exec(semver);
  if (!match) {
    throw new Error(`"${semver}" is not a semver (major.minor.patch)`);
  }
  return Number(match[1]);
}
