import { describe, expect, it } from '@jest/globals';
import { createHash, randomBytes } from 'node:crypto';

import {
  LMS_N,
  LMS_P,
  type LmsTreeSecret,
  chainSteps,
  computeLeaf,
  decodeLmsPublicKey,
  encodeLmsPublicKey,
  lmsComputeRoot,
  lmsSignWithLeaf,
  lmsSignatureLength,
  lmsTreeByteLength,
  lmsVerify,
} from './lms.js';
import { LmsPrivateKey } from './lms_signer.js';

const KEYGEN_WORKER = new URL('./testing/lms_keygen_test_worker.ts', import.meta.url);

// RFC 9858 Appendix A.4: LMS_SHA256_M24_H20 with LMOTS_SHA256_N24_W4.
const RFC_SEED = Buffer.from('202122232425262728292a2b2c2d2e2f3031323334353637', 'hex');
const RFC_I = Buffer.from('404142434445464748494a4b4c4d4e4f', 'hex');
const RFC_K = Buffer.from('9c08a50d170406869892802ee4142fcdeac990f110c2460c', 'hex');
const RFC_MESSAGE = Buffer.from('Test message for SHA256/192 w=4');
const RFC_PUBLIC_KEY = Buffer.concat([Buffer.from('0000000d00000007', 'hex'), RFC_I, RFC_K]);
const RFC_SIGNATURE = Buffer.from(
  [
    '00000064',
    '00000007',
    '853fa6e1a65fef076acd2485505b93be9aeb2641e3d3805c',
    '1887f26f4bcdb6ac0337b76fa5d6603834287e010b20516f',
    '7c336df2134c0a981f1ec2bb7baee516e91e67d3bd16c8d9',
    '45a7f2be4fd84a604ae3743efc609ee0e69572e9c6d4a682',
    '50e877b75d3cae63e9d5c15a32bb3cd17045f6b3e195284f',
    'dd1ee3cfbe18f1cbd06ef3e7af34b1844d42dac453115a45',
    '07ed525cec120d054b403c61a7e5034fac4be6ef5412d194',
    'd4b6bbc0ae6cd3fe9993d583ee06f4030bc832efec24d1f7',
    '13f5088731b91a98491fa3adf1b322bce26df24c8415e3a4',
    '6bdfe07a6fd48e6d951515758cd6434991098bf6949249fc',
    'a338ec235871dd564998d07d9b1b1b8d644e657fee8039da',
    '8fe195d129faddb12d543b86b0ab8cf6f26c121783f3b828',
    'd03f793b42909272f688e4ef6d46e82bdd1a02b1ff86c3b7',
    '9920b2e6f19faf75c623242f1f2c549f84fb2f4c3ffead31',
    '20d97baea507467bb2da79f132bbe15b596fdfcb70983107',
    'ebca2597de9d55bd83bcae5c28a85259dadb354859986e60',
    'c8afa0b10bd08a8f9ed9b1ede3377075fe0ae36349f7d2ed',
    '7bfc9ece0d4cd6972059329419feaf3b9a1045b6cfa4ae89',
    'b1cea8950aea4af870d1a3a3909ebc5a3013d6deb927abc0',
    'f95093e83cb36a9c1d6f13add19268ac7a0371f8335b0952',
    'a57fdb0141d55d937dd6ebb08fee8a5cf426ac97d54ee7aa',
    '17e6c57be5e62a52a6b1b986730d3a3aad8a7d327ddf883e',
    '6bc7b636eb2a5c4f2a635ae5bada5418d43dfedb69c0a020',
    '9334fac89d420d6ad5a2e1df95d26a1bfeb99a5e8455061b',
    'fdf2d6e8394caf8a4be699b8afa38e524d4053330af478f8',
    '5bf33d3ca3a35bc96987282bd513a8f6a52db9ba36aa9088',
    '2b3bf573fa275449d8d49eb30bed2bb17a0ecc7d8a20807f',
    '2ea3dd37acd46c713cc2ac9d01a20a30d6832eef86a1e26d',
    '1cad7761bf4130a6565572766026509deeddaf46b605452b',
    '218a4e137a7ce063b546a35c52510f0ea2cac879192ec443',
    'e43b37c5ffa23da7a7fc254324a3de705c771794f10ea356',
    'e5a747e5146fd804a47719803c185b380e34b8dcc8269c2b',
    '073d86b2307cf90c6c3ef9271f2d53df2579f0c4cfb632db',
    '37a9025965f70b4616673228e98644be6576417b7a97f104',
    '350259e7f697408cdf8cf81a3e7741626ccdb87ad8531264',
    'cb5ceb7c8c097cec505091a3ee3a826c54f78169abc2e7d0',
    'a318dac10250ba940e51e79a3f572fb32bf442be6fd81267',
    '946e6387f9a8c705d945c653f2684655e3fa6b9ee311d8a0',
    '91bef9898292fa272fb8761f066c23d87aa10d67871cc541',
    '9c843b796855c51ad1272e9264acd2035a82b12c2ddbc85a',
    'dfcd7c22366a36495349391dbf0001064b8f6b28365445d7',
    '33e48f1b058a6cb3e71bbb8df3e90406299894f4ca682943',
    'ceeba410b33b07716ffc18d6eab75f2d6372f1133605fa3c',
    '3ed66f2d8f7c5abe59e87d4500965e347523d73cb356c144',
    '827aaa22b1c72a15293c7400e02aaefcf36f68a8246900e6',
    'e6228e7ad19d1450c23434f1e45043dc2b6db57f20d8f5b3',
    '44d4162aa651333287cd8bf8fac41c78d61fe2929209bfe2',
    'dc5a2f80205c043b22e540a29f0ea0a5ff529e55bf1dfe42',
    '96fc4bb4ac2e875322ab115db479fe979d64f78409af4ec3',
    'ad3b758fff83af1b9c48e90ca39366f426c2fb921df55c72',
    '786a9217723945a1ac1a66af7def4f8b367001732cce0e5b',
    'ac91ac9d603807f8bab105b46d315d4cb88feb1c8686884b',
    '0000000d',
    '13d1a8ef00c5811c15c4d774fdcf75155315aff53ebdff8f',
    'b6a54f12c165963dd5690cc9842b0e2190afc5443497584c',
    '832155599d00aced84bb3b59170396f7db4fa84aa8577f76',
    'cf9367d6e99d3d5be3555d7156b004f2002f505681b1ad22',
    '9b9b46a666672aa8ee662c3a0456a9adda7a44fbaca46789',
    '577dcd36dc5cdff34b864d0a32492a0acbcaa6c011748f20',
    '5b91ab2ab84f2333fb3e3b9acaecdac38b58aa5f32e718e2',
    '25631ed6674cccb8c119acbd4992ab3130a6e912deec5983',
    '5ab52fbc549430f8b403e4a2a51cc7f46fc143d365763aa1',
    '708fd25bcd657a790e54718d970906242a3b8a97dff18e91',
    'a44c4ba818a8dd2d242251265b023b826077eb740f6682e6',
    'c4ada2b85a67988d406132c2ad899099e44cfe610c3a5af7',
    '0b406224411a59597e5dda0f31cd16c914b67e96141661f0',
    '074f43eb02273481bc324ded26c64f2388559d8c8bd0ef8b',
    '34ca4afebfac2a689b4246c264241488dcf922350dc44f7b',
    'c09d57dc1126291b2318810e0f44801c071e572fd032c780',
    'f44c9503a4c03c37417dc96422ba0849c37956f9fd5d33ea',
    '4fcab84276effec652ca77d7d47ac93c633d99e0a236f03d',
    '5587d1990ffaef737fced1f5cdd8f373844e9f316aad41a0',
    'b12302639f83a2d74c9fe30d305a942bc0c30352a5e44dfb',
  ].join(''),
  'hex',
);
const RFC_Q = 0x64;
const OTS_END = 8 + LMS_N + LMS_P * LMS_N;

const rfcSecret: LmsTreeSecret = { height: 20, identifier: RFC_I, seed: RFC_SEED };

describe('LMS (RFC 8554, SHA-256/192, w=4)', () => {
  it('runs a chain step equal to SHA-256 of the 47-byte chain input', () => {
    const id = randomBytes(16);
    const tmp = randomBytes(LMS_N);
    const words = new Int32Array(6);
    for (let k = 0; k < 6; k++) {
      words[k] = tmp.readInt32BE(k * 4);
    }
    let expected = tmp;
    for (let j = 3; j < 15; j++) {
      expected = createHash('sha256')
        .update(Buffer.concat([id, Buffer.from([0, 1, 2, 3, 0, 42, j]), expected]))
        .digest()
        .subarray(0, LMS_N);
    }
    const idWords = new Int32Array([0, 4, 8, 12].map(o => id.readInt32BE(o)));
    chainSteps(idWords, 0x00010203, 42, 3, 15, words);
    const out = Buffer.alloc(LMS_N);
    words.forEach((w, k) => out.writeInt32BE(w, k * 4));
    expect(out.toString('hex')).toBe(expected.toString('hex'));
  });

  it('verifies the RFC 9858 A.4 signature and rejects changes to it', () => {
    expect(RFC_SIGNATURE.length).toBe(lmsSignatureLength(20));
    expect(lmsComputeRoot(20, RFC_I, RFC_MESSAGE, RFC_SIGNATURE)?.toString('hex')).toBe(RFC_K.toString('hex'));
    expect(lmsVerify(RFC_PUBLIC_KEY, RFC_MESSAGE, RFC_SIGNATURE)).toBe(true);
    expect(lmsVerify(RFC_PUBLIC_KEY, Buffer.from('Test message for SHA256/192 w=5'), RFC_SIGNATURE)).toBe(false);
    for (const offset of [3, 7, 8, 40, OTS_END - 1, OTS_END + 3, OTS_END + 4, RFC_SIGNATURE.length - 1]) {
      const tampered = Buffer.from(RFC_SIGNATURE);
      tampered[offset] ^= 1;
      expect(lmsVerify(RFC_PUBLIC_KEY, RFC_MESSAGE, tampered)).toBe(false);
    }
  });

  it('derives the RFC 9858 A.4 one-time key and signature from SEED and I', () => {
    // A full tree is too slow for a unit test. Leaf 100 with the RFC's path must give the RFC's root,
    // and signing with the RFC's randomizer C must give the RFC's one-time signature.
    let r = (1 << 20) + RFC_Q;
    let node = computeLeaf(rfcSecret, RFC_Q);
    for (let level = 0; level < 20; level++) {
      const sibling = RFC_SIGNATURE.subarray(OTS_END + 4 + level * LMS_N, OTS_END + 4 + (level + 1) * LMS_N);
      const parent = Buffer.alloc(4);
      parent.writeUInt32BE(r >> 1);
      const [left, right] = r & 1 ? [sibling, node] : [node, sibling];
      node = createHash('sha256')
        .update(Buffer.concat([RFC_I, parent, Buffer.from([0x83, 0x83]), left, right]))
        .digest()
        .subarray(0, LMS_N);
      r >>= 1;
    }
    expect(node.toString('hex')).toBe(RFC_K.toString('hex'));

    const tree = new Uint8Array(lmsTreeByteLength(20));
    const signature = lmsSignWithLeaf(rfcSecret, tree, RFC_Q, RFC_MESSAGE, RFC_SIGNATURE.subarray(8, 8 + LMS_N));
    expect(signature.subarray(0, OTS_END + 4).toString('hex')).toBe(
      RFC_SIGNATURE.subarray(0, OTS_END + 4).toString('hex'),
    );
  });

  it('builds a tree in worker threads whose every leaf signs and verifies', async () => {
    const key = await LmsPrivateKey.fromSeed(
      { height: 5, identifier: randomBytes(16), seed: randomBytes(LMS_N) },
      { workers: 3, entry: KEYGEN_WORKER },
    );
    const encoded = key.encodedPublicKey;
    expect(decodeLmsPublicKey(encoded)).toEqual(key.publicKey);
    expect(encodeLmsPublicKey(decodeLmsPublicKey(encoded))).toEqual(encoded);
    for (let q = 0; q < 32; q++) {
      const message = randomBytes(q * 7);
      const signature = key.signWithLeaf(q, message);
      expect(signature.readUInt32BE(0)).toBe(q);
      expect(lmsVerify(encoded, message, signature)).toBe(true);
      expect(lmsVerify(encoded, Buffer.concat([message, Buffer.from([0])]), signature)).toBe(false);
    }
  });

  it('gives the same root for any number of keygen workers', async () => {
    const secret = { height: 10, identifier: randomBytes(16), seed: randomBytes(LMS_N) };
    const one = await LmsPrivateKey.fromSeed(secret, { workers: 1, entry: KEYGEN_WORKER });
    const four = await LmsPrivateKey.fromSeed(secret, { workers: 4, entry: KEYGEN_WORKER });
    expect(four.publicKey.root).toEqual(one.publicKey.root);
  });

  const fullKeygen = process.env.LMS_FULL_KEYGEN_TEST === '1' ? it : it.skip;
  fullKeygen(
    'generates the RFC 9858 A.4 root from SEED and I with a full 2^20 tree',
    async () => {
      const started = performance.now();
      const key = await LmsPrivateKey.fromSeed(rfcSecret, { entry: KEYGEN_WORKER });
      process.stdout.write(`full h=20 keygen: ${((performance.now() - started) / 1000).toFixed(1)} s\n`);
      expect(key.encodedPublicKey.toString('hex')).toBe(RFC_PUBLIC_KEY.toString('hex'));
      const signature = key.signWithLeaf(RFC_Q, RFC_MESSAGE);
      expect(signature.subarray(OTS_END).toString('hex')).toBe(RFC_SIGNATURE.subarray(OTS_END).toString('hex'));
      expect(lmsVerify(RFC_PUBLIC_KEY, RFC_MESSAGE, signature)).toBe(true);
    },
    600_000,
  );
});
