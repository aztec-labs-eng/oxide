import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { buildRun, noArgs, requireValue, root } from '../lib/commands.js';
import { checkContractConstants } from './check_contract_constants.js';

// These are the L1 contracts exported by the TypeScript package's barrel (yarn-project/l1-contracts/src/artifacts.ts).
// The list must cover every `./abis/<Name>.js` the barrel re-exports, test fixtures included, or `build:release` fails.
// test_generate_l1_abis.ts checks the coverage.
export const contracts = [
  'CertManager',
  'FrozenNotesRefundVerifier',
  'FrozenDepositsRefundVerifier',
  'UnprocessedDepositRefundVerifier',
  'NitroValidator',
  'TeeRegistry',
  'PlainWithdrawalExecutor',
  'StablecoinWithdrawalExecutor',
  'FirstProverProofSubmitter',
  'DepositSubsidy',
  'IFPCFunder',
  'Errors',
  'PlainWithdrawalSubsidy',
  'StablecoinWithdrawalSubsidy',
  'MigrationExecutor',
  'MultiStepExecutor',
  'MakerPsmAdapter',
  'CurveAdapter',
  'UniswapV3Adapter',
  'WethAdapter',
  'SkyConverterAdapter',
  'ERC4626Adapter',
  'PortalDepositAdapter',
  'AcrossAdapter',
  'CctpAdapter',
  'LifiIntentAdapter',
  'UserOpAdapter',
  'CheckAdapter',
  'MigrationSubsidy',
  'ProverSubsidy',
  'OxidePortal',
  'PortalFactory',
  'NameRegistry',
  'AccountMetadataRegistry',
  'RegistrationController',
  'NamePortal',
  'SIPA',
  'DepositSIPA',
  'RegistrationSIPA',
  'AddPasskeySIPA',
  'AccountMetadataController',
  'SIPAFactory',
  'DepositSIPAFactory',
  'RegistrationSIPAFactory',
  'AddPasskeySIPAFactory',
  'ForwardingTable',
  'SIPAResolver',
  'OperationExecutor',
  'FPCFunderTestnet',
  'FPCFunderDAI',
  'SwapEscrow',
  'SwapEscrowFactory',
  'EscrowBase',
  'CCTPBridgeEscrow',
  'CCTPBridgeEscrowFactory',
  'AcrossBridgeEscrow',
  'AcrossBridgeEscrowFactory',
  'OxideAccount',
  'OxideAccountFactory',
  'EntryPoint',
  'OxidePaymaster',
  'ResolverVerifier',
  'ZKTranscriptLib',
  'ResolverRelationsLib',
  // Test fixtures the barrel re-exports for end-to-end tests.
  'MockCertManager',
  'MockNitroValidator',
  'MockRollup',
  'TestCertManager',
  'MockPortal',
  'MockLegacyDepositPool',
  'MockVerifier',
  'MockV3Aggregator',
  'MintableToken',
  'MockOperation',
  'MockCatchingOperation',
  'MockOncePerBlockOperation',
  'MockSwapRouter',
  'MockUniversalRouter',
  'MockCurve3Pool',
  'MockUniswapV2Pair',
  'MockWETH9',
  'MockTokenMessengerV2',
  'MockAcrossSpokePool',
] as const;

const artifactOverrides: Partial<Record<(typeof contracts)[number], string>> = {
  FrozenNotesRefundVerifier: 'FrozenNotesRefundVerifier.sol/HonkVerifier.json',
  FrozenDepositsRefundVerifier: 'FrozenDepositsRefundVerifier.sol/HonkVerifier.json',
  UnprocessedDepositRefundVerifier: 'UnprocessedDepositRefundVerifier.sol/HonkVerifier.json',
  SIPA: 'SIPABase.sol/SIPABase.json',
  SIPAFactory: 'ISIPAFactory.sol/ISIPAFactory.json',
  AccountMetadataController: 'IAccountMetadataController.sol/IAccountMetadataController.json',
  SIPAResolver: 'Resolver.sol/Resolver.json',
  ResolverVerifier: 'PinnedResolverVerifier.sol/HonkVerifier.json',
  ZKTranscriptLib: 'PinnedResolverVerifier.sol/ZKTranscriptLib.json',
  ResolverRelationsLib: 'PinnedResolverVerifier.sol/RelationsLib.json',
};

interface FoundryArtifact {
  abi: unknown[];
  bytecode: { object: string; linkReferences?: Record<string, unknown> };
}

export function generateL1Abis(args: string[]): void {
  noArgs(args, 'generate_l1_abis');
  const l1 = path.join(root, 'l1-contracts');
  for (const dependency of [
    'node_modules/@aztec-foundation/l1-artifacts/package.json',
    'node_modules/@openzeppelin/contracts/package.json',
    'node_modules/@account-abstraction/contracts/core/EntryPoint.sol',
    '.deps/nitro-validator/src/NitroValidator.sol',
    '.deps/solidity-lib/contracts/libs/crypto/ECDSA384.sol',
  ])
    requireValue(existsSync(path.join(l1, dependency)), `Missing ${dependency}; run setup_l1_dependencies first`);
  checkContractConstants([]);

  const artifacts = path.join(root, 'dist/l1_contracts/artifacts');
  rmSync(artifacts, { recursive: true, force: true });
  buildRun('forge', ['build', '--force', '--skip', 'test', '--skip', 'script'], l1);
  // EntryPoint is a production dependency from node_modules, not a source-root contract.
  buildRun('forge', ['build', 'node_modules/@account-abstraction/contracts/core/EntryPoint.sol'], l1);

  // Validate every input before replacing generated TypeScript files.
  const outputs = contracts.map(name => {
    const relative = artifactOverrides[name] ?? `${name}.sol/${name}.json`;
    const source = path.join(artifacts, relative);
    requireValue(existsSync(source), `Missing production Foundry artifact ${relative}`);
    const artifact = JSON.parse(readFileSync(source, 'utf8')) as FoundryArtifact;
    requireValue(Array.isArray(artifact.abi), `Invalid ABI in ${relative}`);
    // Linked verifier bytecode contains Foundry's __$...$__ library placeholders.
    requireValue(
      typeof artifact.bytecode?.object === 'string' && artifact.bytecode.object.startsWith('0x'),
      `Invalid bytecode in ${relative}`,
    );
    const linkReferences = artifact.bytecode.linkReferences ?? {};
    const file =
      `// AUTO-GENERATED by deployer generate_l1_abis from ${relative}.\n` +
      '// Do not edit by hand.\n\n' +
      `export const ${name}Abi = ${JSON.stringify(artifact.abi, null, 2)} as const;\n\n` +
      `export const ${name}Bytecode = '${artifact.bytecode.object}' as \`0x\${string}\`;\n\n` +
      `export const ${name}LinkReferences = ${JSON.stringify(linkReferences, null, 2)} as const;\n`;
    return { name, file };
  });

  const out = path.join(root, 'yarn-project/l1-contracts/src/abis');
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  for (const { name, file } of outputs) writeFileSync(path.join(out, `${name}.ts`), file);
  console.log(`Generated ${outputs.length} production L1 ABI modules in ${out}`);
}
