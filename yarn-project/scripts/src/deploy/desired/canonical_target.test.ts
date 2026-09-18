import { expect, test } from '@jest/globals';

import { CanonicalFrontendSchema } from './spec.js';

const production = {
  target: 'canonical-production',
  ref: 'v1.2.3-desired',
  repository: 'aztec-labs-eng/obsidion-wallet',
  revision: 'a'.repeat(40),
  label: 'v3',
  url: 'https://wallet.zk.money/',
  profileUrl: 'https://cdn.zk.money/profiles/prod-v5.json',
  profileId: 'prod-v5',
  versionId: '0.4.0',
  profileSnapshot: 'profile.json',
  profileSnapshotSha256: 'b'.repeat(64),
  accountId: '478111025638',
  region: 'eu-west-2',
  domainOwnerPublicKey: '0x04' + 'c'.repeat(128),
  artifacts: {},
  viewerAuthorization: {
    service: 'cloudfront-kvs',
    arn: 'arn:aws:cloudfront::478111025638:key-value-store/abcd',
    key: 'basic-auth',
    etag: 'etag',
    functionName: 'obsidion-prod-web-wallet-viewer-request',
  },
  accountService: {
    mode: 'existing',
    url: 'https://account.zk.money',
    cluster: 'prod',
    service: 'account',
    testMode: false,
    databaseParameter: '/obsidion/prod/account-service/DATABASE_URL',
  },
  storage: {
    walletBucket: 'wallet',
    profileBucket: 'profile',
    walletDistribution: 'wallet',
    profileDistribution: 'profile',
  },
};
test('canonical production requires its own immutable desired release and production destination', () => {
  expect(CanonicalFrontendSchema.parse(production)).toEqual(production);
  for (const input of [
    { ...production, ref: 'next' },
    { ...production, ref: 'v1.2.3' },
    { ...production, accountId: '482881544723' },
    { ...production, url: 'https://wallet.staging.zk.money/' },
    { ...production, accountService: { ...production.accountService, testMode: true } },
    {
      ...production,
      accountService: {
        ...production.accountService,
        databaseParameter: '/obsidion/staging/account-service/DATABASE_URL',
      },
    },
    {
      ...production,
      viewerAuthorization: {
        ...production.viewerAuthorization,
        arn: 'arn:aws:cloudfront::482881544723:key-value-store/abcd',
      },
    },
    {
      ...production,
      nodeAuthorization: {
        url: 'https://node.example',
        name: '/obsidion/staging/common/AZTEC_NODE_API_KEY',
        version: 1,
      },
    },
  ]) {
    expect(() => CanonicalFrontendSchema.parse(input)).toThrow();
  }
});
