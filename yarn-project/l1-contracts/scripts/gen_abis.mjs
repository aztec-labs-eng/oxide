#!/usr/bin/env node
// Reads the workspace's Foundry artifacts under `../../dist/l1_contracts/artifacts/` and writes typed (`as const`)
// ABI + bytecode constants to `src/abis/*.ts`. viem's contract-handle inference only narrows method return
// types when the ABI is a literal-typed `as const` value, so a JSON `assert { type: 'json' }`
// import isn't enough — we need the ABI to be a `.ts` file the compiler can see the literal
// shape of.
//
// Run after recompiling solidity:
//
//   (cd ../../l1-contracts && forge build) && node scripts/gen_abis.mjs
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const OUT_DIR = join(ROOT, 'src', 'abis');
const FOUNDRY_OUT = join(ROOT, '..', '..', 'dist', 'l1_contracts', 'artifacts');
const L1_MODULES = join(ROOT, '..', '..', 'l1-contracts', 'node_modules');
const AI_CALL_EXTERNAL = join(ROOT, '..', '..', 'l1-contracts', 'test', 'periphery', 'experiments', 'ai_call', 'external');

// Map `<sym>` to its source artifact JSON. `<sym>` becomes `<sym>Abi` / `<sym>Bytecode` exports
// in a generated `<sym>.ts` file under `src/abis/`.
const TARGETS = {
  MetadataV2Registry: { root: FOUNDRY_OUT, rel: 'MetadataV2.sol/MetadataV2Registry.json' },
  MetadataV2Controller: { root: FOUNDRY_OUT, rel: 'MetadataV2.sol/MetadataV2Controller.json' },
  OxidePortal: { root: FOUNDRY_OUT, rel: 'OxidePortal.sol/OxidePortal.json' },
  PlainWithdrawalExecutor: {
    root: FOUNDRY_OUT,
    rel: 'PlainWithdrawalExecutor.sol/PlainWithdrawalExecutor.json',
  },
  FirstProverProofSubmitter: {
    root: FOUNDRY_OUT,
    rel: 'FirstProverProofSubmitter.sol/FirstProverProofSubmitter.json',
  },
  IFPCFunder: { root: FOUNDRY_OUT, rel: 'IFPCFunder.sol/IFPCFunder.json' },
  // Every custom error of the periphery contracts, so a client can decode a revert by name.
  Errors: { root: FOUNDRY_OUT, rel: 'Errors.sol/Errors.json' },
  DepositSubsidy: { root: FOUNDRY_OUT, rel: 'DepositSubsidy.sol/DepositSubsidy.json' },
  PlainWithdrawalSubsidy: { root: FOUNDRY_OUT, rel: 'PlainWithdrawalSubsidy.sol/PlainWithdrawalSubsidy.json' },
  MigrationExecutor: { root: FOUNDRY_OUT, rel: 'MigrationExecutor.sol/MigrationExecutor.json' },
  MigrationSubsidy: { root: FOUNDRY_OUT, rel: 'MigrationSubsidy.sol/MigrationSubsidy.json' },
  ProverSubsidy: { root: FOUNDRY_OUT, rel: 'ProverSubsidy.sol/ProverSubsidy.json' },
  MockCertManager: { root: FOUNDRY_OUT, rel: 'MockCertManager.sol/MockCertManager.json' },
  MockNitroValidator: { root: FOUNDRY_OUT, rel: 'MockNitroValidator.sol/MockNitroValidator.json' },
  // Test-friendly CertManager that pre-saves the test root via its constructor — pair with a
  // real `NitroValidator` to validate fixtures from `gen_test_attestation` end-to-end.
  TestCertManager: { root: FOUNDRY_OUT, rel: 'TestCertManager.sol/TestCertManager.json' },
  // The HonkVerifier emitted by bb is auto-generated and named `HonkVerifier` inside each file
  // (one per refund circuit). Foundry indexes artifacts under `out/<file>.sol/<contract>.json`,
  // so the three HonkVerifiers don't collide despite sharing the contract name.
  FrozenNotesRefundVerifier: { root: FOUNDRY_OUT, rel: 'FrozenNotesRefundVerifier.sol/HonkVerifier.json' },
  FrozenDepositsRefundVerifier: {
    root: FOUNDRY_OUT,
    rel: 'FrozenDepositsRefundVerifier.sol/HonkVerifier.json',
  },
  UnprocessedDepositRefundVerifier: {
    root: FOUNDRY_OUT,
    rel: 'UnprocessedDepositRefundVerifier.sol/HonkVerifier.json',
  },
  // Oxide-forked cert manager + nitro validator under `src/core/lib/` — swap solarity's affine
  // P-384 verify for the Jacobian implementation (~4.5× cheaper under EIP-7883), expose
  // `getVerified` on the cert manager, and add `verifyAttestationHash` / `verifyAttestationSignature`
  // staging entry points on the validator. AWS root constants are byte-for-byte preserved.
  CertManager: { root: FOUNDRY_OUT, rel: 'CertManager.sol/CertManager.json' },
  NitroValidator: { root: FOUNDRY_OUT, rel: 'NitroValidator.sol/NitroValidator.json' },
  TeeRegistry: { root: FOUNDRY_OUT, rel: 'TeeRegistry.sol/TeeRegistry.json' },
  PortalFactory: { root: FOUNDRY_OUT, rel: 'PortalFactory.sol/PortalFactory.json' },
  // Periphery: name registry + stealth-deposit resolver. bb emits the resolver verifier as a
  // `HonkVerifier` contract (linked against its own `ZKTranscriptLib`); MockPortal comes from
  // the registry test fixtures.
  NameRegistry: { root: FOUNDRY_OUT, rel: 'NameRegistry.sol/NameRegistry.json' },
  AccountMetadataRegistry: { root: FOUNDRY_OUT, rel: 'AccountMetadataRegistry.sol/AccountMetadataRegistry.json' },
  // The registration payment policy (fee token, floor, fee, beneficiary allowlist, waiver). Plain deploy — not
  // library-linked — so the deploy helper needs only its ABI + bytecode.
  RegistrationController: { root: FOUNDRY_OUT, rel: 'RegistrationController.sol/RegistrationController.json' },
  // Permissionless L1 -> L2 relay of a registered name; the controller notifies through it at registration.
  NamePortal: { root: FOUNDRY_OUT, rel: 'NamePortal.sol/NamePortal.json' },
  // The shared custody base every intent clones; its ABI carries `sweep`/`swept`/`Sweep` the relayer drives on a
  // clone. Each intent is a separate `SIPABase` implementation selected by address at deploy time.
  SIPA: { root: FOUNDRY_OUT, rel: 'SIPABase.sol/SIPABase.json' },
  // The intent implementations. One set per rollup version, deployed against that version's Portal and then
  // blessed on the permanent factory, so the deploy needs bytecode, not just ABI.
  DepositSIPA: { root: FOUNDRY_OUT, rel: 'DepositSIPA.sol/DepositSIPA.json' },
  RegistrationSIPA: { root: FOUNDRY_OUT, rel: 'RegistrationSIPA.sol/RegistrationSIPA.json' },
  UserOpSIPA: { root: FOUNDRY_OUT, rel: 'UserOpSIPA.sol/UserOpSIPA.json' },
  AccountMetadataController: {
    root: FOUNDRY_OUT,
    rel: 'IAccountMetadataController.sol/IAccountMetadataController.json',
  },
  SIPAFactory: { root: FOUNDRY_OUT, rel: 'SIPAFactory.sol/SIPAFactory.json' },
  ForwardingTable: { root: FOUNDRY_OUT, rel: 'ForwardingTable.sol/ForwardingTable.json' },
  SIPAResolver: { root: FOUNDRY_OUT, rel: 'Resolver.sol/Resolver.json' },
  OperationExecutor: { root: FOUNDRY_OUT, rel: 'OperationExecutor.sol/OperationExecutor.json' },
  // Test-only operation target — pays a fixed reward to its caller; e2e drives the executor with it.
  MockOperation: { root: FOUNDRY_OUT, rel: 'MockOperation.sol/MockOperation.json' },
  // Test-only operation target — runs its paid work in a try/catch; e2e checks the relayer's gas estimate with it.
  MockCatchingOperation: { root: FOUNDRY_OUT, rel: 'MockCatchingOperation.sol/MockCatchingOperation.json' },
  // Test-only rollup stand-in — e2e adds it to the Aztec registry so the real rollup stops being canonical.
  MockRollup: { root: FOUNDRY_OUT, rel: 'MockRollup.sol/MockRollup.json' },
  // Test-only operation target — pays more on its first call in a block, as a subsidy pays for the sUSDS drip; the
  // relayer's anvil quote test runs it.
  MockOncePerBlockOperation: {
    root: FOUNDRY_OUT,
    rel: 'MockOncePerBlockOperation.sol/MockOncePerBlockOperation.json',
  },
  MockPortal: { root: FOUNDRY_OUT, rel: 'MockPortal.sol/MockPortal.json' },
  FPCFunderTestnet: { root: FOUNDRY_OUT, rel: 'FPCFunderTestnet.sol/FPCFunderTestnet.json' },
  FPCFunderDAI: { root: FOUNDRY_OUT, rel: 'FPCFunderDAI.sol/FPCFunderDAI.json' },
  // Test-only UniversalRouter stand-in — e2e etches it at the funder's pinned router address.
  MockSwapRouter: { root: FOUNDRY_OUT, rel: 'MockSwapRouter.sol/MockSwapRouter.json' },
  // Abstract: only the ABI is used.
  EscrowBase: { root: FOUNDRY_OUT, rel: 'EscrowBase.sol/EscrowBase.json' },
  // Swap-on-withdraw feature (disposable — purge these with `src/swap_on_withdraw.ts`). MockUniversalRouter is the
  // feature's route-honoring test router; MockCurve3Pool stands in for the 3pool the DAI hops go through;
  // MockUniswapV2Pair and MockWETH9 stand in for the DAI/WETH pair and WETH of the DAI-for-gas swap.
  SwapEscrow: { root: FOUNDRY_OUT, rel: 'SwapEscrow.sol/SwapEscrow.json' },
  SwapEscrowFactory: { root: FOUNDRY_OUT, rel: 'SwapEscrowFactory.sol/SwapEscrowFactory.json' },
  MockUniversalRouter: { root: FOUNDRY_OUT, rel: 'MockUniversalRouter.sol/MockUniversalRouter.json' },
  MockCurve3Pool: { root: FOUNDRY_OUT, rel: 'MockCurve3Pool.sol/MockCurve3Pool.json' },
  MockUniswapV2Pair: { root: FOUNDRY_OUT, rel: 'MockUniswapV2Pair.sol/MockUniswapV2Pair.json' },
  MockWETH9: { root: FOUNDRY_OUT, rel: 'MockWETH9.sol/MockWETH9.json' },
  // CCTP bridge-on-withdraw feature (disposable — purge these with `src/cctp_bridge_on_withdraw.ts`).
  CCTPBridgeEscrow: { root: FOUNDRY_OUT, rel: 'CCTPBridgeEscrow.sol/CCTPBridgeEscrow.json' },
  CCTPBridgeEscrowFactory: { root: FOUNDRY_OUT, rel: 'CCTPBridgeEscrowFactory.sol/CCTPBridgeEscrowFactory.json' },
  MockTokenMessengerV2: { root: FOUNDRY_OUT, rel: 'MockTokenMessengerV2.sol/MockTokenMessengerV2.json' },
  // Across bridge-on-withdraw feature (disposable — purge these with `src/across_bridge_on_withdraw.ts`).
  AcrossBridgeEscrow: { root: FOUNDRY_OUT, rel: 'AcrossBridgeEscrow.sol/AcrossBridgeEscrow.json' },
  AcrossBridgeEscrowFactory: { root: FOUNDRY_OUT, rel: 'AcrossBridgeEscrowFactory.sol/AcrossBridgeEscrowFactory.json' },
  MockAcrossSpokePool: { root: FOUNDRY_OUT, rel: 'MockAcrossSpokePool.sol/MockAcrossSpokePool.json' },
  // Sky savings experiment.
  SkyWithdrawalExecutor: { root: FOUNDRY_OUT, rel: 'SkyWithdrawalExecutor.sol/SkyWithdrawalExecutor.json' },
  SkyEscrow: { root: FOUNDRY_OUT, rel: 'SkyEscrow.sol/SkyEscrow.json' },
  SkyEscrowFactory: { root: FOUNDRY_OUT, rel: 'SkyEscrowFactory.sol/SkyEscrowFactory.json' },
  MockDaiUsds: { root: FOUNDRY_OUT, rel: 'MockDaiUsds.sol/MockDaiUsds.json' },
  MockSUsds: { root: FOUNDRY_OUT, rel: 'MockSUsds.sol/MockSUsds.json' },
  // AI-planned call experiment. The AiCall* contracts are test-only stand-ins for the TypeScript simulation tests and the wallet sandbox.
  // The Uniswap, Permit2, Merkle distributor and Morpho Blue entries are real releases that the wallet sandbox deploys.
  CallExecutor: { root: FOUNDRY_OUT, rel: 'CallExecutor.sol/CallExecutor.json' },
  AiCallToken: { root: FOUNDRY_OUT, rel: 'AiCallMocks.sol/AiCallToken.json' },
  AiCallVault: { root: FOUNDRY_OUT, rel: 'AiCallMocks.sol/AiCallVault.json' },
  AiCallPortal: { root: FOUNDRY_OUT, rel: 'AiCallMocks.sol/AiCallPortal.json' },
  AiCallRevertingTarget: { root: FOUNDRY_OUT, rel: 'AiCallMocks.sol/AiCallRevertingTarget.json' },
  AiCallToggleSwap: { root: FOUNDRY_OUT, rel: 'AiCallMocks.sol/AiCallToggleSwap.json' },
  AiCallMockRouter: { root: FOUNDRY_OUT, rel: 'AiCallMocks.sol/AiCallMockRouter.json' },
  AiCallLendingMarket: { root: FOUNDRY_OUT, rel: 'AiCallMocks.sol/AiCallLendingMarket.json' },
  AiCallCuratorVault: { root: FOUNDRY_OUT, rel: 'AiCallMocks.sol/AiCallCuratorVault.json' },
  AiCallAavePool: { root: FOUNDRY_OUT, rel: 'AiCallDefiMocks.sol/AiCallAavePool.json' },
  AiCallAToken: { root: FOUNDRY_OUT, rel: 'AiCallDefiMocks.sol/AiCallAToken.json' },
  AiCallComet: { root: FOUNDRY_OUT, rel: 'AiCallDefiMocks.sol/AiCallComet.json' },
  AiCallCurveStablePool: { root: FOUNDRY_OUT, rel: 'AiCallDefiMocks.sol/AiCallCurveStablePool.json' },
  AiCallSavingsDai: { root: FOUNDRY_OUT, rel: 'AiCallDefiMocks.sol/AiCallSavingsDai.json' },
  AiCallLitePsm: { root: FOUNDRY_OUT, rel: 'AiCallDefiMocks.sol/AiCallLitePsm.json' },
  AiCallBalancerVault: { root: FOUNDRY_OUT, rel: 'AiCallDefiMocks.sol/AiCallBalancerVault.json' },
  AiCallPendleRouter: { root: FOUNDRY_OUT, rel: 'AiCallDefiMocks.sol/AiCallPendleRouter.json' },
  AiCallV2Zap: { root: FOUNDRY_OUT, rel: 'AiCallDefiMocks.sol/AiCallV2Zap.json' },
  AiCallPermit2: { root: FOUNDRY_OUT, rel: 'AiCallDefiMocks.sol/AiCallPermit2.json' },
  AiCallPermit2Puller: { root: FOUNDRY_OUT, rel: 'AiCallDefiMocks.sol/AiCallPermit2Puller.json' },
  AiCallPositionBook: { root: FOUNDRY_OUT, rel: 'AiCallDefiMocks.sol/AiCallPositionBook.json' },
  UniswapV2Factory: { root: L1_MODULES, rel: '@uniswap/v2-core/build/UniswapV2Factory.json' },
  UniswapV2Pair: { root: L1_MODULES, rel: '@uniswap/v2-core/build/UniswapV2Pair.json' },
  UniswapV3Factory: { root: L1_MODULES, rel: '@uniswap/v3-core/artifacts/contracts/UniswapV3Factory.sol/UniswapV3Factory.json' },
  UniswapV3Pool: { root: L1_MODULES, rel: '@uniswap/v3-core/artifacts/contracts/UniswapV3Pool.sol/UniswapV3Pool.json' },
  UniswapV3SwapRouter: { root: L1_MODULES, rel: '@uniswap/v3-periphery/artifacts/contracts/SwapRouter.sol/SwapRouter.json' },
  UniswapV3PositionManager: {
    root: L1_MODULES,
    rel: '@uniswap/v3-periphery/artifacts/contracts/NonfungiblePositionManager.sol/NonfungiblePositionManager.json',
  },
  UniversalRouter: {
    root: L1_MODULES,
    rel: '@uniswap/universal-router/artifacts/contracts/UniversalRouter.sol/UniversalRouter.json',
  },
  UniswapV2Router02: { root: AI_CALL_EXTERNAL, rel: 'UniswapV2Router02.json' },
  WETH9: { root: AI_CALL_EXTERNAL, rel: 'WETH9.json' },
  MerkleDistributor: { root: AI_CALL_EXTERNAL, rel: 'MerkleDistributor.json' },
  Permit2: { root: AI_CALL_EXTERNAL, rel: 'Permit2.json' },
  MorphoBlue: { root: AI_CALL_EXTERNAL, rel: 'MorphoBlue.json' },
  MorphoOracleMock: { root: AI_CALL_EXTERNAL, rel: 'MorphoOracleMock.json' },
  MorphoIrmMock: { root: AI_CALL_EXTERNAL, rel: 'MorphoIrmMock.json' },
  // ERC-4337 account that is a user's stable identity, plus the CREATE2 factory that deploys it.
  OxideAccount: { root: FOUNDRY_OUT, rel: 'OxideAccount.sol/OxideAccount.json' },
  OxideAccountFactory: { root: FOUNDRY_OUT, rel: 'OxideAccountFactory.sol/OxideAccountFactory.json' },
  // Canonical ERC-4337 EntryPoint v0.8 (test-only) — deployed in e2e to drive UserOps end-to-end.
  EntryPoint: { root: FOUNDRY_OUT, rel: 'EntryPoint.sol/EntryPoint.json' },
  // Test-only paymaster — sponsors a zero-balance account's UserOp (signature-gated) in e2e.
  OxidePaymaster: { root: FOUNDRY_OUT, rel: 'OxidePaymaster.sol/OxidePaymaster.json' },
  // The deploy flow uses the pinned resolver verifier (the one the deployed SIPAResolver accepts proofs from — see
  // noir-projects/resolver_circuit/repin.sh), not the build-local src/generated/ResolverVerifier.sol.
  ResolverVerifier: { root: FOUNDRY_OUT, rel: 'PinnedResolverVerifier.sol/HonkVerifier.json' },
  ZKTranscriptLib: { root: FOUNDRY_OUT, rel: 'PinnedResolverVerifier.sol/ZKTranscriptLib.json' },
  ResolverRelationsLib: { root: FOUNDRY_OUT, rel: 'PinnedResolverVerifier.sol/RelationsLib.json' },
  MockPortal: { root: FOUNDRY_OUT, rel: 'MockPortal.sol/MockPortal.json' },
  // Stands in for the retired deposit Pool: the legacy SIPA fixture in sipa_recovery.test.ts pins its rollup
  // version through the old `rollupVersion()` getter.
  MockLegacyDepositPool: { root: FOUNDRY_OUT, rel: 'MockLegacyDepositPool.sol/MockLegacyDepositPool.json' },
  MockVerifier: { root: FOUNDRY_OUT, rel: 'MockVerifier.sol/MockVerifier.json' },
  // Chainlink feed stub — the subsidy contracts require a feed with code, so tests deploy this.
  MockV3Aggregator: { root: FOUNDRY_OUT, rel: 'MockV3Aggregator.sol/MockV3Aggregator.json' },
  // Mintable ERC20 with set decimals, for example a 6-decimal stand-in for USDC or USDT.
  MintableToken: { root: FOUNDRY_OUT, rel: 'MintableToken.sol/MintableToken.json' },
};

mkdirSync(OUT_DIR, { recursive: true });

for (const [sym, { root, rel }] of Object.entries(TARGETS)) {
  const json = JSON.parse(readFileSync(join(root, rel), 'utf8'));
  const abi = json.abi;
  // Foundry nests the bytecode under `object`. Hardhat and Waffle artifacts hold it as a string, Waffle without 0x.
  const raw = json.bytecode.object ?? json.bytecode;
  const bytecode = raw.startsWith('0x') ? raw : `0x${raw}`;
  const linkReferences = json.bytecode.linkReferences ?? json.linkReferences ?? {};
  const sourceLabel = `l1-contracts/out/${rel}`;
  const file = `// AUTO-GENERATED by scripts/gen_abis.mjs from ${sourceLabel}.
// Do not edit by hand — re-run the script after changing the solidity.

export const ${sym}Abi = ${JSON.stringify(abi, null, 2)} as const;

export const ${sym}Bytecode = '${bytecode}' as \`0x\${string}\`;

export const ${sym}LinkReferences = ${JSON.stringify(linkReferences, null, 2)} as const;
`;
  const out = join(OUT_DIR, `${sym}.ts`);
  writeFileSync(out, file);
  console.log(`wrote ${out} (${abi.length} abi entries, ${bytecode.length / 2 - 1} bytecode bytes)`);
}
