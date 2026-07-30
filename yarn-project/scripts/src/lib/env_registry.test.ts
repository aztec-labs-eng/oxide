import { describe, expect, it } from '@jest/globals';

import { type DeploymentEntry, loadValidator, validateDeploymentEntry } from './env_registry.js';

/**
 * Schema contract for the published `<env>.json` entry. The build-provenance block is the part clients
 * and a future re-homing read to check a rebuild against the measurement the portal already approved,
 * so its shape is a published interface: it must stay optional (older entries predate it) and must
 * reject a half-populated record, which would read as provenance while being unusable.
 */

const VALID: DeploymentEntry = {
  version: 'v4',
  gitSha: 'a'.repeat(40),
  timestamp: '2026-07-30T12:00:00.000Z',
  portal: `0x${'1'.repeat(40)}`,
  pool: `0x${'2'.repeat(40)}`,
  depositSubsidyManager: `0x${'3'.repeat(40)}`,
  withdrawalSubsidyManager: `0x${'4'.repeat(40)}`,
  l2Token: `0x${'5'.repeat(64)}`,
  l2SipaBroadcaster: `0x${'6'.repeat(64)}`,
  frozenNotesRefundVerifier: `0x${'7'.repeat(40)}`,
  frozenDepositRefundVerifier: `0x${'8'.repeat(40)}`,
  unprocessedDepositRefundVerifier: `0x${'9'.repeat(40)}`,
  pcr0: 'b'.repeat(96),
  enclaveUrl: 'http://203.0.113.10:8080/rpc',
  rollupVersion: '4248422647',
  frozenNotesRefundVkSha256: 'c'.repeat(64),
  frozenDepositRefundVkSha256: 'd'.repeat(64),
  unprocessedDepositRefundVkSha256: 'e'.repeat(64),
};

const ENCLAVE_BUILD = {
  sourceHash: 'f'.repeat(64),
  sourceDateEpoch: '1750000000',
  l1ChainId: '1',
  imageId: `sha256:${'0'.repeat(64)}`,
  enclaveImageDigest: `sha256:${'1'.repeat(64)}`,
  proxyImageDigest: `sha256:${'2'.repeat(64)}`,
  nitroCliVersion: '1.3.4-1.amzn2023',
};

describe('deployment entry provenance', () => {
  it('accepts an entry with no provenance, so pre-existing versions stay valid', () => {
    expect(() => validateDeploymentEntry(loadValidator(), VALID)).not.toThrow();
  });

  it('accepts a full enclave build + toolchain block', () => {
    const entry: DeploymentEntry = {
      ...VALID,
      provenance: { enclaveBuild: ENCLAVE_BUILD, toolchain: { aztec: '5.1.0', forge: 'forge 1.4.1' } },
    };
    expect(() => validateDeploymentEntry(loadValidator(), entry)).not.toThrow();
  });

  it('accepts a toolchain-only block, which is what a deploy that reused its images records', () => {
    const entry: DeploymentEntry = { ...VALID, provenance: { toolchain: { node: 'v24.0.0' } } };
    expect(() => validateDeploymentEntry(loadValidator(), entry)).not.toThrow();
  });

  it('rejects an enclave build missing an input PCR0 depends on', () => {
    const { sourceDateEpoch: _dropped, ...partial } = ENCLAVE_BUILD;
    const entry = { ...VALID, provenance: { enclaveBuild: partial } } as unknown as DeploymentEntry;
    expect(() => validateDeploymentEntry(loadValidator(), entry)).toThrow(/sourceDateEpoch/);
  });

  it('rejects an image identity that is not a sha256 digest', () => {
    const entry = {
      ...VALID,
      provenance: { enclaveBuild: { ...ENCLAVE_BUILD, enclaveImageDigest: 'v4-abc1234-def567890abc' } },
    } as unknown as DeploymentEntry;
    expect(() => validateDeploymentEntry(loadValidator(), entry)).toThrow(/enclaveImageDigest/);
  });

  it('rejects an enclave build with no nitro-cli version — half of what determines PCR0', () => {
    const { nitroCliVersion: _dropped, ...partial } = ENCLAVE_BUILD;
    const entry = { ...VALID, provenance: { enclaveBuild: partial } } as unknown as DeploymentEntry;
    expect(() => validateDeploymentEntry(loadValidator(), entry)).toThrow(/nitroCliVersion/);
  });

  it('rejects a nitro-cli version that is not an RPM version-release, so it can be pinned as-is', () => {
    const entry = {
      ...VALID,
      provenance: { enclaveBuild: { ...ENCLAVE_BUILD, nitroCliVersion: 'latest' } },
    } as unknown as DeploymentEntry;
    expect(() => validateDeploymentEntry(loadValidator(), entry)).toThrow(/nitroCliVersion/);
  });

  it('rejects a non-string toolchain version', () => {
    const entry = { ...VALID, provenance: { toolchain: { node: 24 } } } as unknown as DeploymentEntry;
    expect(() => validateDeploymentEntry(loadValidator(), entry)).toThrow(/toolchain/);
  });
});
