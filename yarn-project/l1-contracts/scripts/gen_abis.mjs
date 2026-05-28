#!/usr/bin/env node
// Reads foundry-emitted artifacts under `../../l1-contracts/out/` (and the pre-built artifacts
// shipped inside the `nitro-validator` submodule) and writes typed (`as const`) ABI + bytecode
// constants to `src/abis/*.ts`. viem's contract-handle inference only narrows method return
// types when the ABI is a literal-typed `as const` value, so a JSON `assert { type: 'json' }`
// import isn't enough — we need the ABI to be a `.ts` file the compiler can see the literal
// shape of.
//
// Run after recompiling solidity:
//
//   (cd ../../l1-contracts && forge build) && node scripts/gen_abis.mjs

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const OUT_DIR = join(ROOT, 'src', 'abis');
const L1_CONTRACTS = join(ROOT, '..', '..', 'l1-contracts');
const FOUNDRY_OUT = join(L1_CONTRACTS, 'out');
// nitro-validator ships its own forge `out/` snapshot — we don't recompile it, just read the
// pre-built artifacts the same way the Solidity tests do (via `deployCode`).
const NITRO_OUT = join(L1_CONTRACTS, 'lib', 'nitro-validator', 'out');

// Map `<sym>` to its source artifact JSON. `<sym>` becomes `<sym>Abi` / `<sym>Bytecode` exports
// in a generated `<sym>.ts` file under `src/abis/`.
const TARGETS = {
  TEEPortal:          { root: FOUNDRY_OUT, rel: 'TEEPortal.sol/TEEPortal.json' },
  MockCertManager:    { root: FOUNDRY_OUT, rel: 'MockCertManager.sol/MockCertManager.json' },
  MockNitroValidator: { root: FOUNDRY_OUT, rel: 'MockNitroValidator.sol/MockNitroValidator.json' },
  MockPredicate:      { root: FOUNDRY_OUT, rel: 'MockPredicate.sol/MockPredicate.json' },
  OxideTestERC20:     { root: FOUNDRY_OUT, rel: 'OxideTestERC20.sol/OxideTestERC20.json' },
  // Test-friendly CertManager that pre-saves the test root via its constructor — pair with a
  // real `NitroValidator` to validate fixtures from `gen_test_attestation` end-to-end.
  TestCertManager:    { root: FOUNDRY_OUT, rel: 'TestCertManager.sol/TestCertManager.json' },
  // The HonkVerifier emitted by bb is auto-generated and named `HonkVerifier` inside each file
  // (one per refund circuit). Foundry indexes artifacts under `out/<file>.sol/<contract>.json`,
  // so the three HonkVerifiers don't collide despite sharing the contract name.
  FrozenNotesRefundVerifier: { root: FOUNDRY_OUT, rel: 'FrozenNotesRefundVerifier.sol/HonkVerifier.json' },
  FrozenDepositRefundVerifier: {
    root: FOUNDRY_OUT,
    rel: 'FrozenDepositRefundVerifier.sol/HonkVerifier.json',
  },
  UnprocessedDepositRefundVerifier: {
    root: FOUNDRY_OUT,
    rel: 'UnprocessedDepositRefundVerifier.sol/HonkVerifier.json',
  },
  // Each verifier declares `accumulateRelationEvaluations` as `external pure` on a `RelationsLib`
  // co-located in the same .sol file. The Solidity compiler emits the library as a separately
  // deployable contract and leaves a `__$<hash>$__` placeholder in the verifier bytecode that must
  // be replaced with the library's deployment address before sending the verifier deploy tx.
  // The three libraries are compiled from textually identical sources but live in different files,
  // so foundry indexes them under distinct paths and the placeholder hashes differ.
  FrozenNotesRelationsLib: { root: FOUNDRY_OUT, rel: 'FrozenNotesRefundVerifier.sol/RelationsLib.json' },
  FrozenDepositRelationsLib: { root: FOUNDRY_OUT, rel: 'FrozenDepositRefundVerifier.sol/RelationsLib.json' },
  UnprocessedDepositRelationsLib: {
    root: FOUNDRY_OUT,
    rel: 'UnprocessedDepositRefundVerifier.sol/RelationsLib.json',
  },
  // Oxide-forked cert manager + nitro validator under `src/oxide/lib/` — swap solarity's affine
  // P-384 verify for the Jacobian implementation (~4.5× cheaper under EIP-7883), expose
  // `getVerified` on the cert manager, and add `verifyAttestationHash` / `verifyAttestationSignature`
  // staging entry points on the validator. AWS root constants are byte-for-byte preserved.
  CertManager:        { root: FOUNDRY_OUT, rel: 'CertManager.sol/CertManager.json' },
  NitroValidator:     { root: FOUNDRY_OUT, rel: 'NitroValidator.sol/NitroValidator.json' },
};

mkdirSync(OUT_DIR, { recursive: true });

for (const [sym, { root, rel }] of Object.entries(TARGETS)) {
  const json = JSON.parse(readFileSync(join(root, rel), 'utf8'));
  const abi = json.abi;
  const bytecode = json.bytecode.object;
  const linkReferences = json.bytecode.linkReferences ?? {};
  const sourceLabel = root === FOUNDRY_OUT ? `l1-contracts/out/${rel}` : `l1-contracts/lib/nitro-validator/out/${rel}`;
  // Emit a `<sym>LinkReferences` const only when the artifact actually depends on an external
  // library — keeps the generated file shape stable for the (vast majority) of contracts that
  // don't need linking. Consumers of contracts that DO need linking import the const and pass
  // it as `libraries.linkReferences` to `deployL1Contract`.
  const hasLinks = Object.keys(linkReferences).length > 0;
  const linkExport = hasLinks
    ? `\nexport const ${sym}LinkReferences = ${JSON.stringify(linkReferences, null, 2)} as const;\n`
    : '';
  const file = `// AUTO-GENERATED by scripts/gen_abis.mjs from ${sourceLabel}.
// Do not edit by hand — re-run the script after changing the solidity.

export const ${sym}Abi = ${JSON.stringify(abi, null, 2)} as const;

export const ${sym}Bytecode = '${bytecode}' as \`0x\${string}\`;
${linkExport}`;
  const out = join(OUT_DIR, `${sym}.ts`);
  writeFileSync(out, file);
  console.log(`wrote ${out} (${abi.length} abi entries, ${bytecode.length / 2 - 1} bytecode bytes${hasLinks ? ', with link refs' : ''})`);
}
