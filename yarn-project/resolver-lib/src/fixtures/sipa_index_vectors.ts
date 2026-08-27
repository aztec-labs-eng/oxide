// Conformance vectors for the SIPA v2 resolution-index derivation, produced by resolution_index.test.ts and
// regenerated with OXIDE_GENERATE_TEST_DATA=1. Unlike the NIST, ACVP and RFC 5869 fixtures beside it, this set is not
// an independent source: it is the regression guard for this implementation and the anchor a later Rust or C++
// resolver is checked against. The FF1 core it rests on is the one the published vectors validate.
//
// Every key here is test material. `master` is `SHA-256("SIPA-V2-NONCE-MASTER-TEST/<a|b>")`, never a deployed secret.
export type SipaIndexVector = {
  label: string;
  master: string;
  chainId: bigint;
  registry: string;
  node: string;
  day: number;
  counter: number;
  deploymentSalt: string;
  dayKey: string;
  dayKeyId: string;
  tweak: string;
  nonce: number;
};

export const SIPA_INDEX_VECTORS: SipaIndexVector[] = [
  {
    label: 'appendix-a-first-counter',
    master: '10b27d8ddc8359e5bf2d820ed0135f1a9cb9e75deb76859035cbfdde323fa500',
    chainId: 1n,
    registry: '1111111111111111111111111111111111111111',
    node: '3333333333333333333333333333333333333333333333333333333333333333',
    day: 20000,
    counter: 0,
    deploymentSalt: '79bcc907eae735a84e0ed77c2579c2f25e673bdfe51ee83ea1b1e8ce47ace473',
    dayKey: '83b3669fab3bd9190febce4cda46c7fb',
    dayKeyId: 'd02b2c5ab873a0cbdc44be1780ccc050733c56f1fd2a671c79f41cea92ba9c85',
    tweak: '69b5b2d3032db226fab0027041143060175fe43c97687d732cde85f676217046',
    nonce: 866536,
  },
  {
    label: 'appendix-a-mid-counter',
    master: '10b27d8ddc8359e5bf2d820ed0135f1a9cb9e75deb76859035cbfdde323fa500',
    chainId: 1n,
    registry: '1111111111111111111111111111111111111111',
    node: '3333333333333333333333333333333333333333333333333333333333333333',
    day: 20000,
    counter: 424242,
    deploymentSalt: '79bcc907eae735a84e0ed77c2579c2f25e673bdfe51ee83ea1b1e8ce47ace473',
    dayKey: '83b3669fab3bd9190febce4cda46c7fb',
    dayKeyId: 'd02b2c5ab873a0cbdc44be1780ccc050733c56f1fd2a671c79f41cea92ba9c85',
    tweak: '69b5b2d3032db226fab0027041143060175fe43c97687d732cde85f676217046',
    nonce: 502114,
  },
  {
    label: 'appendix-a-last-counter',
    master: '10b27d8ddc8359e5bf2d820ed0135f1a9cb9e75deb76859035cbfdde323fa500',
    chainId: 1n,
    registry: '1111111111111111111111111111111111111111',
    node: '3333333333333333333333333333333333333333333333333333333333333333',
    day: 20000,
    counter: 999999,
    deploymentSalt: '79bcc907eae735a84e0ed77c2579c2f25e673bdfe51ee83ea1b1e8ce47ace473',
    dayKey: '83b3669fab3bd9190febce4cda46c7fb',
    dayKeyId: 'd02b2c5ab873a0cbdc44be1780ccc050733c56f1fd2a671c79f41cea92ba9c85',
    tweak: '69b5b2d3032db226fab0027041143060175fe43c97687d732cde85f676217046',
    nonce: 989611,
  },
  {
    label: 'next-day',
    master: '10b27d8ddc8359e5bf2d820ed0135f1a9cb9e75deb76859035cbfdde323fa500',
    chainId: 1n,
    registry: '1111111111111111111111111111111111111111',
    node: '3333333333333333333333333333333333333333333333333333333333333333',
    day: 20001,
    counter: 0,
    deploymentSalt: '79bcc907eae735a84e0ed77c2579c2f25e673bdfe51ee83ea1b1e8ce47ace473',
    dayKey: 'cbb77cf31c93f4fbb3b6d05c36cf8060',
    dayKeyId: '0174641367c42dcf80692252f21a714e05146e684a741fc963615320edc308e3',
    tweak: '69b5b2d3032db226fab0027041143060175fe43c97687d732cde85f676217046',
    nonce: 180702,
  },
  {
    label: 'day-zero',
    master: '10b27d8ddc8359e5bf2d820ed0135f1a9cb9e75deb76859035cbfdde323fa500',
    chainId: 1n,
    registry: '1111111111111111111111111111111111111111',
    node: '3333333333333333333333333333333333333333333333333333333333333333',
    day: 0,
    counter: 0,
    deploymentSalt: '79bcc907eae735a84e0ed77c2579c2f25e673bdfe51ee83ea1b1e8ce47ace473',
    dayKey: '79e4d8c59ad097d309337b8fc2ce6e56',
    dayKeyId: 'e8e0c7f48f50b54d053576b6a8055f0a7d70f7c0dc31530a0e09560fa1f4aec3',
    tweak: '69b5b2d3032db226fab0027041143060175fe43c97687d732cde85f676217046',
    nonce: 217164,
  },
  {
    label: 'day-max',
    master: '10b27d8ddc8359e5bf2d820ed0135f1a9cb9e75deb76859035cbfdde323fa500',
    chainId: 1n,
    registry: '1111111111111111111111111111111111111111',
    node: '3333333333333333333333333333333333333333333333333333333333333333',
    day: 4294967295,
    counter: 0,
    deploymentSalt: '79bcc907eae735a84e0ed77c2579c2f25e673bdfe51ee83ea1b1e8ce47ace473',
    dayKey: '66a35da0a4a6d1b78f0f18213cce72b1',
    dayKeyId: '4c3986cd3358d73cd735142f54336f152cdba3fc823b9e03ff07b4bfeeeee6a4',
    tweak: '69b5b2d3032db226fab0027041143060175fe43c97687d732cde85f676217046',
    nonce: 695937,
  },
  {
    label: 'other-node',
    master: '10b27d8ddc8359e5bf2d820ed0135f1a9cb9e75deb76859035cbfdde323fa500',
    chainId: 1n,
    registry: '1111111111111111111111111111111111111111',
    node: '5555555555555555555555555555555555555555555555555555555555555555',
    day: 20000,
    counter: 0,
    deploymentSalt: '79bcc907eae735a84e0ed77c2579c2f25e673bdfe51ee83ea1b1e8ce47ace473',
    dayKey: '83b3669fab3bd9190febce4cda46c7fb',
    dayKeyId: 'd02b2c5ab873a0cbdc44be1780ccc050733c56f1fd2a671c79f41cea92ba9c85',
    tweak: 'b85f238ff303de79dcf2dd7b1765f8ab7867e35b17ec68b9a78758eff57e1d7a',
    nonce: 80397,
  },
  {
    label: 'other-registry',
    master: '10b27d8ddc8359e5bf2d820ed0135f1a9cb9e75deb76859035cbfdde323fa500',
    chainId: 1n,
    registry: '4444444444444444444444444444444444444444',
    node: '3333333333333333333333333333333333333333333333333333333333333333',
    day: 20000,
    counter: 0,
    deploymentSalt: 'd06a392010dd216f54348ca45e15b503d1ca4b80b59ca01254ba69582700a264',
    dayKey: '53014b7e2af7a7e810bc8b05212887bb',
    dayKeyId: '5a094cc96fbb1aac3110eb73bbe4e83e4f50d5ec278e407e432d7b5280a15dba',
    tweak: '69b5b2d3032db226fab0027041143060175fe43c97687d732cde85f676217046',
    nonce: 125742,
  },
  {
    label: 'other-chain',
    master: '10b27d8ddc8359e5bf2d820ed0135f1a9cb9e75deb76859035cbfdde323fa500',
    chainId: 11155111n,
    registry: '1111111111111111111111111111111111111111',
    node: '3333333333333333333333333333333333333333333333333333333333333333',
    day: 20000,
    counter: 0,
    deploymentSalt: '8ee92e9aee343595711736243c65afea73be45ec02b1d539ac7d706e5bc56b5a',
    dayKey: 'e8497e775240dc819c9b2376a73ff1c3',
    dayKeyId: '657348001ee0198a6099fbae368a3609e9072c715541219c2c4479c3c07b632b',
    tweak: '69b5b2d3032db226fab0027041143060175fe43c97687d732cde85f676217046',
    nonce: 890112,
  },
  {
    label: 'other-master',
    master: '81a4c01dea7a76852f9da294087b2f0adfc4c3ad4ff6ce5ae05d6eef4c7d0faa',
    chainId: 1n,
    registry: '1111111111111111111111111111111111111111',
    node: '3333333333333333333333333333333333333333333333333333333333333333',
    day: 20000,
    counter: 0,
    deploymentSalt: '79bcc907eae735a84e0ed77c2579c2f25e673bdfe51ee83ea1b1e8ce47ace473',
    dayKey: '6a078dff6f3d1db73b9e0077bc6371fd',
    dayKeyId: '6df30078329b4541d71a7ccd82290ae318b90ea3e3a017f11c084a35c72dc968',
    tweak: '69b5b2d3032db226fab0027041143060175fe43c97687d732cde85f676217046',
    nonce: 935560,
  },
];
