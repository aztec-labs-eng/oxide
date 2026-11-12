import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const nativePlatform = execFileSync("docker", ["version", "--format", "{{.Server.Os}}/{{.Server.Arch}}"], {
  encoding: "utf8",
}).trim();
const platform = process.argv[2] ?? nativePlatform;
assert(["linux/amd64", "linux/arm64"].includes(platform), `Unsupported image platform: ${platform}`);
const images = process.argv.slice(3);
if (!images.length) images.push("oxide-local-runtime:dev");

const smoke = `
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BackendType, Barretenberg } from '@aztec-foundation/bb.js';
import { findBbBinary } from '@aztec-foundation/bb.js/platform';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { Secp256k1Point } from '@oxide/resolver-lib/secp256k1_point.js';
import { generateResolutionProof } from '@oxide/resolver-proof';
import { ResolverCircuitVk } from '@oxide/resolver-proof/resolver_circuit/vk.js';

assert.equal('linux/' + (process.arch === 'x64' ? 'amd64' : process.arch), process.argv[2]);
for (const binary of ['/opt/extensions/lambda-adapter', process.env.OXIDE_RESOLVER_NOIR_EXECUTE_BINARY_PATH, findBbBinary()]) {
  assert(binary, 'Native executables must be configured');
  assert.equal(readFileSync(binary).readUInt16LE(18), process.arch === 'arm64' ? 183 : 62, binary);
}
const publicKey = new Secp256k1Point(
  55066263022277343669578718895168534326250603453777594175500187360389116729240n,
  32670510020758816978083085130507043184471273380659243275938904335757337482424n,
);
const privateKey = new Uint8Array(32);
privateKey[31] = 1;
try {
  const result = await generateResolutionProof({
    day: 20000,
    nonce: 1,
    userPublicKey: publicKey,
    resolverPublicKey: publicKey,
    userL2Address: AztecAddress.fromStringUnsafe('0x' + '0'.repeat(63) + '1'),
    resolverPrivateKey: privateKey,
  }, { threads: 2, noirExecuteBinaryPath: process.env.OXIDE_RESOLVER_NOIR_EXECUTE_BINARY_PATH });
  assert.equal(result.publicInputs.length, 12);
  const api = await Barretenberg.initSingleton({ backend: BackendType.NativeUnixSocket, threads: 2 });
  const proof = [];
  for (let i = 0; i < result.proof.length; i += 32) proof.push(result.proof.subarray(i, i + 32));
  const { verified } = await api.circuitVerify({
    verificationKey: ResolverCircuitVk,
    proof,
    publicInputs: result.publicInputs.map(value => Buffer.from(value.slice(2), 'hex')),
    settings: { ipaAccumulation: false, oracleHashType: 'keccak', disableZk: false, optimizedSolidityVerifier: false },
  });
  assert.equal(verified, true, 'Native resolver proof must verify against the pinned key');
  console.log('Native witness, proof, verification, and executable architecture passed');
} finally {
  await Barretenberg.destroySingleton();
}
`;

for (const image of images) {
  const actual = execFileSync("docker", ["image", "inspect", image, "--format", "{{.Os}}/{{.Architecture}}"], {
    encoding: "utf8",
  }).trim();
  assert.equal(actual, platform, `${image} must match ${platform}`);
  console.log(`Checking ${image} (${platform})`);
  execFileSync(
    "docker",
    ["run", "--rm", "-i", "--platform", platform, "--entrypoint", "node", image, "--input-type=module", "-", platform],
    { input: smoke, stdio: ["pipe", "inherit", "inherit"], timeout: 180_000 },
  );
}
