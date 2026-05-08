#!/usr/bin/env node
// gen_test_attestation.mjs — produce a fake-Nitro attestation document signed by a self-issued
// (root, leaf) chain. Output:
//   <out>/attestation.cose       — COSE_Sign1 ready to feed to NitroValidator.validateAttestation
//   <out>/root_args.json    — TestCertManager constructor args (constants of the test root)
//   <out>/summary.json
//                                — bridge context + signing keys + user_data preimage breakdown
//   <out>/root.der, leaf.der     — for inspection
//
// Usage:
//   node gen_test_attestation.mjs \
//     [--cabundleCount N]               (default: 0; produces a chain root → int_0 → … → int_{N-1} → leaf)
//     [--pubKeyX 0x...32-byte...]       (default: random 32 bytes — Grumpkin pubkey, mirrored to L2)
//     [--pubKeyY 0x...32-byte...]       (default: random 32 bytes; must be supplied together with --pubKeyX)
//     [--ethAddress 0x...20-byte...]    (default: derived from a fresh, independent secp256k1 keypair)
//     [--x25519PubKey 0x...32-byte...]  (default: random 32 bytes)
//     [--pcr0 0x...96 hex chars...]     (default: SHA-384 of "oxide-test-pcr0" / 48 bytes)
//     [--out ./out]
//
// The user_data hash matches `TeeRegistrationLib.USER_DATA_DOMAIN_PREFIX || pubKeyX || pubKeyY ||
// ethAddr || x25519PubKey` — the same 128-byte preimage the on-chain validator recomputes.
// Bridge-context fields (portal, chainId, l2Bridge, rollupVersion) are NOT part of `user_data`
// because the enclave bakes them into its image, so PCR0 already commits to them. Override
// pubKeyX/Y/ethAddress to reuse the same TEE across runs; otherwise the script mints fresh
// random values for the keys + a fresh secp256k1 keypair for the eth address.
//
// Requires: `openssl` on PATH (P-384 keygen + cert minting + ES384 signing).

import { execFileSync } from 'node:child_process';
import { createHash, createSign, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { argv, exit } from 'node:process';

// ──────────────────────────────────────────────────────────────────────────────
// OpenSSL config templates — declared up here so the top-level script body below
// can reference them. They enforce BasicConstraints + KeyUsage exactly the way
// CertManager._verifyExtensions wants them.
// ──────────────────────────────────────────────────────────────────────────────

const ROOT_CNF = `
[req]
distinguished_name = dn
prompt = no

[dn]
CN = oxide-test-root

[v3_ca]
basicConstraints = critical, CA:TRUE
keyUsage = critical, digitalSignature, cRLSign, keyCertSign
`;

const LEAF_CNF = `
[req]
distinguished_name = dn
prompt = no

[dn]
CN = oxide-test-leaf

[v3_leaf]
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature
`;

function cabundleCnf(commonName) {
  return `
[req]
distinguished_name = dn
prompt = no

[dn]
CN = ${commonName}

[v3_ca]
basicConstraints = critical, CA:TRUE
keyUsage = critical, digitalSignature, cRLSign, keyCertSign
`;
}

// ──────────────────────────────────────────────────────────────────────────────
// CLI parsing
// ──────────────────────────────────────────────────────────────────────────────

const args = parseArgs(argv.slice(2));
const out = args.out ?? './out';

// BN254 scalar field (== Grumpkin base field) modulus. Pubkey coords must be < this for the TS
// `Fr` type to accept them.
const FR_MODULUS = 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001n;
function randomFrBytes() {
  for (;;) {
    const buf = randomBytes(32);
    if (BigInt('0x' + buf.toString('hex')) < FR_MODULUS) return buf;
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// Generate (or load) the TEE signing keypair
// ──────────────────────────────────────────────────────────────────────────────

// `pubKeyX/Y` is the enclave's Grumpkin pubkey (mirrored to L2); `ethAddress` is the
// secp256k1-derived L1 identity used for ECDSA recovery. These are independent under the new
// design — the gen script picks random defaults for each unless overridden, and the contract
// just verifies `user_data` binds whatever the caller passes.
let pubKeyX, pubKeyY, ethAddress;
if (args.pubKeyX || args.pubKeyY) {
  if (!(args.pubKeyX && args.pubKeyY)) bail('--pubKeyX and --pubKeyY must be supplied together');
  pubKeyX = parseHex(args.pubKeyX, 32, '--pubKeyX');
  pubKeyY = parseHex(args.pubKeyY, 32, '--pubKeyY');
} else {
  // Grumpkin coords live in BN254's scalar field, so the TS side types these as `Fr` and rejects
  // out-of-range buffers. Sample uniformly from `[0, Fr.MODULUS)` via rejection sampling so the
  // fixture round-trips through `Fr.fromBuffer` without modification.
  pubKeyX = randomFrBytes();
  pubKeyY = randomFrBytes();
}
if (args.ethAddress) {
  ethAddress = parseHex(args.ethAddress, 20, '--ethAddress');
} else {
  // Mint a fresh secp256k1 keypair via openssl and derive the eth address from its pubkey, so the
  // resulting address is shaped like a real L1 ECDSA-recoverable identity.
  const work = mkdtempSync(join(tmpdir(), 'oxide-tee-'));
  try {
    runOpenssl(['ecparam', '-name', 'secp256k1', '-genkey', '-noout', '-out', `${work}/tee.pem`]);
    const ethPub = pemPubXYFromPriv(`${work}/tee.pem`);
    ethAddress = ethAddressFromPubXY(ethPub.x, ethPub.y);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const x25519PubKey = args.x25519PubKey
  ? parseHex(args.x25519PubKey, 32, '--x25519PubKey')
  : randomBytes(32);

const pcrs = {
  0: args.pcr0 ? parseHex(args.pcr0, 48, '--pcr0') : sha384(Buffer.from('oxide-test-pcr0')),
};
for (let i = 1; i < 16; i++) pcrs[i] = Buffer.alloc(48);

// ──────────────────────────────────────────────────────────────────────────────
// Mint the test (root, leaf) cert chain
// ──────────────────────────────────────────────────────────────────────────────

const cabundleCount = args.cabundleCount ? parseInt(args.cabundleCount, 10) : 0;
if (!Number.isInteger(cabundleCount) || cabundleCount < 0) {
  bail('--cabundleCount must be a non-negative integer');
}

const work = mkdtempSync(join(tmpdir(), 'oxide-attestation-'));
let rootDer, leafDer, leafKeyPath;
const cabundleDers = [];
try {
  // 1. Root: P-384 self-signed, BasicConstraints CA:TRUE, KeyUsage keyCertSign
  writeFileSync(`${work}/root.cnf`, ROOT_CNF);
  runOpenssl(['ecparam', '-name', 'secp384r1', '-genkey', '-noout', '-out', `${work}/root.key`]);
  runOpenssl([
    'req', '-x509', '-new',
    '-key', `${work}/root.key`,
    '-config', `${work}/root.cnf`,
    '-extensions', 'v3_ca',
    '-days', '3650',
    '-sha384',
    '-out', `${work}/root.pem`,
  ]);

  // 2. Cabundle entries (CA, signed by previous): produces a chain root → int_0 → int_1 → ... that
  //    `verifyTeeCACert` can stage one cert per tx before the final `registerTee` call.
  let parentPem = `${work}/root.pem`;
  let parentKey = `${work}/root.key`;
  for (let i = 0; i < cabundleCount; i++) {
    const cnfPath = `${work}/int_${i}.cnf`;
    writeFileSync(cnfPath, cabundleCnf(`oxide-test-int-${i}`));
    runOpenssl(['ecparam', '-name', 'secp384r1', '-genkey', '-noout', '-out', `${work}/int_${i}.key`]);
    runOpenssl([
      'req', '-new',
      '-key', `${work}/int_${i}.key`,
      '-config', cnfPath,
      '-sha384',
      '-out', `${work}/int_${i}.csr`,
    ]);
    runOpenssl([
      'x509', '-req',
      '-in', `${work}/int_${i}.csr`,
      '-CA', parentPem,
      '-CAkey', parentKey,
      '-CAcreateserial',
      '-extfile', cnfPath,
      '-extensions', 'v3_ca',
      '-days', '3650',
      '-sha384',
      '-out', `${work}/int_${i}.pem`,
    ]);
    cabundleDers.push(pemToDer(`${work}/int_${i}.pem`));
    parentPem = `${work}/int_${i}.pem`;
    parentKey = `${work}/int_${i}.key`;
  }

  // 3. Leaf: P-384, signed by the last CA in the chain, BasicConstraints CA:FALSE,
  //    KeyUsage digitalSignature.
  writeFileSync(`${work}/leaf.cnf`, LEAF_CNF);
  runOpenssl(['ecparam', '-name', 'secp384r1', '-genkey', '-noout', '-out', `${work}/leaf.key`]);
  runOpenssl([
    'req', '-new',
    '-key', `${work}/leaf.key`,
    '-config', `${work}/leaf.cnf`,
    '-sha384',
    '-out', `${work}/leaf.csr`,
  ]);
  runOpenssl([
    'x509', '-req',
    '-in', `${work}/leaf.csr`,
    '-CA', parentPem,
    '-CAkey', parentKey,
    '-CAcreateserial',
    '-extfile', `${work}/leaf.cnf`,
    '-extensions', 'v3_leaf',
    '-days', '3650',
    '-sha384',
    '-out', `${work}/leaf.pem`,
  ]);

  rootDer = pemToDer(`${work}/root.pem`);
  leafDer = pemToDer(`${work}/leaf.pem`);
  leafKeyPath = `${work}/leaf.key`;

  // ────────────────────────────────────────────────────────────────────────────
  // Build the COSE_Sign1 payload + sign it
  // ────────────────────────────────────────────────────────────────────────────

  const userData = computeUserData({ pubKeyX, pubKeyY, ethAddress, x25519PubKey });

  const timestampMillis = BigInt(Date.now());
  const payload = encodePayload({
    moduleId: 'i-test-' + randomBytes(8).toString('hex'),
    timestampMillis,
    pcrs,
    certificate: leafDer,
    cabundle: [rootDer, ...cabundleDers],
    userData,
  });

  // ES384 protected header: {1: -35}
  const protectedHdr = cborMap([[cborUint(1), cborInt(-35)]]);

  // Sig_structure1 = ["Signature1", protected, b"", payload]
  const sigStructure = cborArr([
    cborText('Signature1'),
    cborBytes(protectedHdr),
    cborBytes(Buffer.alloc(0)),
    cborBytes(payload),
  ]);

  const signature = signES384(leafKeyPath, sigStructure);

  // COSE_Sign1 = [protected_bstr, unprotected_map (empty), payload_bstr, signature_bstr]
  const cose = cborArr([
    cborBytes(protectedHdr),
    cborMap([]),
    cborBytes(payload),
    cborBytes(signature),
  ]);

  // ────────────────────────────────────────────────────────────────────────────
  // Compute TestCertManager constructor args from the root cert
  // ────────────────────────────────────────────────────────────────────────────

  const rootMeta = parseTestRoot(rootDer);

  // ────────────────────────────────────────────────────────────────────────────
  // Output everything
  // ────────────────────────────────────────────────────────────────────────────

  mkdirSync(out, { recursive: true });
  mkdirSync(join(out, 'cabundle'), { recursive: true });
  writeFileSync(join(out, 'attestation.cose'), cose);
  writeFileSync(join(out, 'root.der'), rootDer);
  writeFileSync(join(out, 'leaf.der'), leafDer);
  for (let i = 0; i < cabundleDers.length; i++) {
    writeFileSync(join(out, 'cabundle', `${String(i).padStart(2, '0')}.der`), cabundleDers[i]);
  }
  // Trailing newline on the JSON files so `./bootstrap format` (prettier) leaves them alone —
  // otherwise it keeps appending one and showing the fixture as dirty.
  writeFileSync(
    join(out, 'root_args.json'),
    JSON.stringify(
      {
        certHash: '0x' + keccak256(rootDer).toString('hex'),
        notAfter: rootMeta.notAfter,
        maxPathLen: -1,
        subjectHash: '0x' + keccak256(rootMeta.subjectContent).toString('hex'),
        pubKey: '0x' + rootMeta.pubKey.toString('hex'),
      },
      null,
      2,
    ) + '\n',
  );
  writeFileSync(
    join(out, 'summary.json'),
    JSON.stringify(
      {
        timestampMillis: timestampMillis.toString(),
        moduleId: 'see attestation.cose',
        pcr0: '0x' + pcrs[0].toString('hex'),
        teePubKeyX: '0x' + pubKeyX.toString('hex'),
        teePubKeyY: '0x' + pubKeyY.toString('hex'),
        teeEthAddress: '0x' + ethAddress.toString('hex'),
        x25519PubKey: '0x' + x25519PubKey.toString('hex'),
        userData: '0x' + userData.toString('hex'),
        rootCertNotAfter: rootMeta.notAfter,
        rootCertHash: '0x' + keccak256(rootDer).toString('hex'),
        cabundleCount,
      },
      null,
      2,
    ) + '\n',
  );

  console.log(`Wrote ${out}/attestation.cose (${cose.length} bytes)`);
  console.log(`user_data:        0x${userData.toString('hex')}`);
  console.log(`tee eth addr:     0x${ethAddress.toString('hex')}`);
  console.log(`root cert hash:   0x${keccak256(rootDer).toString('hex')}`);
  console.log(`root notAfter:    ${rootMeta.notAfter} (${new Date(rootMeta.notAfter * 1000).toISOString()})`);
} finally {
  rmSync(work, { recursive: true, force: true });
}

// ──────────────────────────────────────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────────────────────────────────────

function parseArgs(arr) {
  const o = {};
  for (let i = 0; i < arr.length; i++) {
    const a = arr[i];
    if (!a.startsWith('--')) bail(`unexpected positional arg: ${a}`);
    const key = a.slice(2);
    const val = arr[i + 1];
    if (val === undefined || val.startsWith('--')) bail(`missing value for ${a}`);
    o[key] = val;
    i++;
  }
  return o;
}
function must(o, k) {
  if (o[k] === undefined) bail(`required arg missing: --${k}`);
  return o[k];
}
function bail(msg) {
  console.error('error:', msg);
  exit(1);
}
function parseHex(s, lenBytes, label) {
  const stripped = s.startsWith('0x') ? s.slice(2) : s;
  if (stripped.length !== lenBytes * 2) bail(`${label} must be ${lenBytes} bytes (got ${stripped.length / 2})`);
  return Buffer.from(stripped, 'hex');
}
function runOpenssl(args) {
  return execFileSync('openssl', args, { stdio: ['ignore', 'pipe', 'pipe'] });
}
function pemToDer(pemPath) {
  return runOpenssl(['x509', '-in', pemPath, '-outform', 'DER']);
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest();
}
function sha384(buf) {
  return createHash('sha384').update(buf).digest();
}

// keccak256 via foundry's `cast` (stable across machines, no extra npm dep)
function keccak256(buf) {
  const hex = '0x' + Buffer.from(buf).toString('hex');
  const out = execFileSync('cast', ['keccak', hex], { encoding: 'utf8' }).trim();
  return Buffer.from(out.startsWith('0x') ? out.slice(2) : out, 'hex');
}

// ──────────────────────────────────────────────────────────────────────────────
// CBOR encoding (the subset Nitro / COSE_Sign1 needs)
// ──────────────────────────────────────────────────────────────────────────────

function cborHead(major, n) {
  if (n < 0) throw new Error('negative head arg');
  if (n < 24) return Buffer.from([(major << 5) | Number(n)]);
  if (n < 256) return Buffer.from([(major << 5) | 24, Number(n)]);
  if (n < 65536) {
    const b = Buffer.alloc(3);
    b[0] = (major << 5) | 25;
    b.writeUInt16BE(Number(n), 1);
    return b;
  }
  if (n < 4294967296) {
    const b = Buffer.alloc(5);
    b[0] = (major << 5) | 26;
    b.writeUInt32BE(Number(n), 1);
    return b;
  }
  const b = Buffer.alloc(9);
  b[0] = (major << 5) | 27;
  b.writeBigUInt64BE(BigInt(n), 1);
  return b;
}
function cborUint(n) { return cborHead(0, n); }
function cborNeg(n) { return cborHead(1, BigInt(-1n - BigInt(n))); }
function cborInt(n) { return n >= 0 ? cborUint(BigInt(n)) : cborNeg(BigInt(n)); }
function cborBytes(b) { return Buffer.concat([cborHead(2, b.length), Buffer.from(b)]); }
function cborText(s) { const b = Buffer.from(s, 'utf8'); return Buffer.concat([cborHead(3, b.length), b]); }
function cborArr(items) { return Buffer.concat([cborHead(4, items.length), ...items]); }
function cborMap(entries) { return Buffer.concat([cborHead(5, entries.length), ...entries.flat()]); }
function cborNull() { return Buffer.from([0xf6]); }

function encodePayload({ moduleId, timestampMillis, pcrs, certificate, cabundle, userData }) {
  const pcrEntries = [];
  for (let i = 0; i < 16; i++) pcrEntries.push([cborUint(i), cborBytes(pcrs[i])]);
  return cborMap([
    [cborText('module_id'), cborText(moduleId)],
    [cborText('digest'), cborText('SHA384')],
    [cborText('timestamp'), cborUint(timestampMillis)],
    [cborText('pcrs'), cborMap(pcrEntries)],
    [cborText('certificate'), cborBytes(certificate)],
    [cborText('cabundle'), cborArr(cabundle.map(c => cborBytes(c)))],
    [cborText('public_key'), cborNull()],
    [cborText('user_data'), cborBytes(userData)],
    [cborText('nonce'), cborNull()],
  ]);
}

// ──────────────────────────────────────────────────────────────────────────────
// user_data preimage — must match `TeeRegistrationLib._userDataDigest`. Bridge-context
// fields (portal, chainId, l2Bridge, rollupVersion) are NOT in the preimage; they're baked
// into the enclave image, so PCR0 already commits to them.
// ──────────────────────────────────────────────────────────────────────────────

function computeUserData({ pubKeyX, pubKeyY, ethAddress, x25519PubKey }) {
  return sha256(Buffer.concat([
    Buffer.from('oxide-tee/v1', 'ascii'),  // 12
    pubKeyX, pubKeyY,                       // 32 + 32
    ethAddress,                             // 20
    x25519PubKey,                           // 32
  ]));
}

// ──────────────────────────────────────────────────────────────────────────────
// secp256k1 helper: extract X || Y from a `EC PRIVATE KEY` PEM file.
// ──────────────────────────────────────────────────────────────────────────────

function pemPubXYFromPriv(pemPath /*, _curveHint*/) {
  // openssl ec -in priv.pem -pubout -outform DER  -> SubjectPublicKeyInfo
  // Inside SPKI: SEQUENCE { algo, BIT STRING { 00 04 X Y } }
  const spkiDer = runOpenssl(['ec', '-in', pemPath, '-pubout', '-outform', 'DER']);
  const spki = parseTLV(spkiDer, 0);
  // children: SEQUENCE algorithm, BIT STRING subjectPublicKey
  const algo = parseTLV(spkiDer, spki.contentOff);
  const bs = parseTLV(spkiDer, spki.contentOff + algo.totalLen);
  const end = bs.contentOff + bs.len;
  // For secp256k1 / P-256 the curve produces 32-byte coords (64 bytes total).
  return { x: spkiDer.slice(end - 64, end - 32), y: spkiDer.slice(end - 32, end) };
}

function ethAddressFromPubXY(x, y) {
  return keccak256(Buffer.concat([x, y])).slice(12);
}

// ──────────────────────────────────────────────────────────────────────────────
// Sign Sig_structure1 with the leaf P-384 key, return raw (r || s) 96 bytes.
// ──────────────────────────────────────────────────────────────────────────────

function signES384(keyPath, msg) {
  const sign = createSign('SHA384');
  sign.update(msg);
  sign.end();
  const der = sign.sign({ key: readFileSync(keyPath), dsaEncoding: 'der' });
  // SEQUENCE { r INTEGER, s INTEGER }
  const seq = parseTLV(der, 0);
  const r = parseTLV(der, seq.contentOff);
  const s = parseTLV(der, seq.contentOff + r.totalLen);
  return Buffer.concat([padInt(der.slice(r.contentOff, r.contentOff + r.len), 48), padInt(der.slice(s.contentOff, s.contentOff + s.len), 48)]);
}
function padInt(buf, len) {
  if (buf.length === len) return buf;
  // Strip leading 0 (sign-bit padding from DER INTEGER).
  if (buf.length > len && buf[0] === 0) return buf.slice(buf.length - len);
  if (buf.length < len) return Buffer.concat([Buffer.alloc(len - buf.length), buf]);
  throw new Error(`unexpected integer length ${buf.length} (want ${len})`);
}

// ──────────────────────────────────────────────────────────────────────────────
// ASN.1 / X.509 parsing — enough to extract subject content + notAfter + pubkey
// from a freshly-generated root cert.
// ──────────────────────────────────────────────────────────────────────────────

function parseTLV(buf, off) {
  const tag = buf[off];
  const lenByte = buf[off + 1];
  let len, lenLen;
  if (lenByte < 0x80) {
    len = lenByte;
    lenLen = 1;
  } else {
    const n = lenByte & 0x7f;
    len = 0;
    for (let i = 0; i < n; i++) len = (len << 8) | buf[off + 2 + i];
    lenLen = 1 + n;
  }
  const headerLen = 1 + lenLen;
  return { tag, len, headerLen, totalLen: headerLen + len, contentOff: off + headerLen };
}

function parseTestRoot(rootDer) {
  // outer Certificate SEQUENCE
  const cert = parseTLV(rootDer, 0);
  // tbsCertificate SEQUENCE
  const tbs = parseTLV(rootDer, cert.contentOff);
  let off = tbs.contentOff;
  // [0] EXPLICIT version
  if (rootDer[off] === 0xa0) off += parseTLV(rootDer, off).totalLen;
  off += parseTLV(rootDer, off).totalLen; // serial
  off += parseTLV(rootDer, off).totalLen; // sigAlgo
  off += parseTLV(rootDer, off).totalLen; // issuer
  // validity SEQUENCE
  const validity = parseTLV(rootDer, off);
  let voff = validity.contentOff;
  voff += parseTLV(rootDer, voff).totalLen; // notBefore
  const naTlv = parseTLV(rootDer, voff);
  const notAfter = parseAsn1Time(rootDer.slice(naTlv.contentOff, naTlv.contentOff + naTlv.len).toString('ascii'), naTlv.tag);
  off = validity.contentOff + validity.len;
  // subject SEQUENCE
  const subj = parseTLV(rootDer, off);
  const subjectContent = rootDer.slice(subj.contentOff, subj.contentOff + subj.len);
  off = subj.contentOff + subj.len;
  // subjectPublicKeyInfo SEQUENCE -> {AlgorithmIdentifier, BIT STRING}
  const spki = parseTLV(rootDer, off);
  const algo = parseTLV(rootDer, spki.contentOff);
  const bs = parseTLV(rootDer, spki.contentOff + algo.totalLen);
  // BIT STRING content: 1 byte unused-bits, then 0x04 || X(48) || Y(48). Last 96 bytes = X||Y.
  const bsEnd = bs.contentOff + bs.len;
  const pubKey = rootDer.slice(bsEnd - 96, bsEnd);
  return { notAfter, subjectContent, pubKey };
}

function parseAsn1Time(s, tag) {
  if (tag === 0x17) {
    const yy = parseInt(s.slice(0, 2), 10);
    const year = yy >= 50 ? 1900 + yy : 2000 + yy;
    return Date.UTC(year, parseInt(s.slice(2, 4)) - 1, parseInt(s.slice(4, 6)), parseInt(s.slice(6, 8)), parseInt(s.slice(8, 10)), parseInt(s.slice(10, 12))) / 1000;
  }
  if (tag === 0x18) {
    return Date.UTC(parseInt(s.slice(0, 4)), parseInt(s.slice(4, 6)) - 1, parseInt(s.slice(6, 8)), parseInt(s.slice(8, 10)), parseInt(s.slice(10, 12)), parseInt(s.slice(12, 14))) / 1000;
  }
  throw new Error(`unsupported ASN.1 time tag 0x${tag.toString(16)}`);
}

