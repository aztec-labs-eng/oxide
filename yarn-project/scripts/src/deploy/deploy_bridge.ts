import { type NoirCompiledContract, loadContractArtifact } from '@aztec/aztec.js/abi';
import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { ContractDeployer } from '@aztec/aztec.js/deployment';
import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import { TestERC20Abi, TestERC20Bytecode } from '@aztec/l1-artifacts';

import {
  deployCertManager,
  deployFrozenNotesEscapeDoorVerifier,
  deployMockPredicate,
  deployNitroValidator,
  deployTeePortal,
  deployTestCertManager,
  deployUnclaimedDepositEscapeDoorVerifier,
} from '@oxide/l1-contracts';
import {
  type TestCertChain,
  generateTestCertChain,
  loadCertChainFromDir,
  writeCertChainToDir,
} from '@oxide/tee-attestation/fixtures/gen_test_attestation.js';

import 'dotenv/config';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import assertedTokenJson from '../../../../noir-projects/asserted_token_contract/target/asserted_token_contract-AssertedToken.json' with { type: 'json' };
import { getOrCreateAccount, setupContext } from '../lib/setup.js';

const RATE = 0n;
const GLOBAL_LIMIT = 10n ** 27n;
const TX_LIMIT = 10n ** 27n;

async function main() {
  const productionMode = process.argv.includes('--production');
  const ctx = await setupContext({ l1: true });
  const { inboxAddress, outboxAddress, registryAddress, rollupAddress } = ctx.info.l1ContractAddresses;
  console.log(
    `Registry-derived L1 addresses: registry=${registryAddress} inbox=${inboxAddress} outbox=${outboxAddress} rollup=${rollupAddress}`,
  );

  const l1Client = ctx.l1Client;
  const balance = await l1Client.getBalance({ address: l1Client.account.address });
  console.log(`L1 deployer balance: ${balance} wei`);
  if (balance === 0n) {
    throw new Error(`Deployer ${l1Client.account.address} has zero balance. Top it up via a Sepolia faucet.`);
  }

  // ──────────────────────────────────────────────────────────────────────
  // Stage 0: provision the local TEE cert chain (skipped under --production).
  // We need the chain's `rootArgs` *before* deploying `TestCertManager` (it pins them at
  // construction). Generating now and persisting at the end means the on-chain validator and
  // the local enclave (`@oxide/tee-local`, which loads the same on-disk chain) agree on the
  // root. If a chain is already on disk, reuse it so we don't break an enclave that's already
  // bound to its leaf key + PCR0 allowlist entry.
  // Under --production the real `CertManager` is deployed instead — it has the AWS Nitro root
  // baked in as compile-time constants, so no local chain is needed and the only valid
  // attestations are ones signed by `NsmAttestationProvider` inside a real Nitro enclave.
  // ──────────────────────────────────────────────────────────────────────
  let localCertsDir: string | undefined;
  let certChain: TestCertChain | undefined;
  if (productionMode) {
    console.log(
      'Production mode: skipping local TEE cert chain. CertManager will trust the AWS Nitro root only; ' +
        'a LocalAttestationProvider-backed enclave will not be registerable against this deployment.',
    );
  } else {
    localCertsDir = resolveLocalCertsDir();
    const chainAlreadyOnDisk = existsSync(localCertsDir);
    certChain = chainAlreadyOnDisk ? loadCertChainFromDir(localCertsDir) : generateTestCertChain({ cabundleCount: 0 });
    console.log(
      chainAlreadyOnDisk
        ? `Reusing local TEE cert chain at ${localCertsDir}`
        : `Generated fresh local TEE cert chain (will persist to ${localCertsDir} at end)`,
    );
    if (!chainAlreadyOnDisk) {
      writeCertChainToDir(localCertsDir, certChain);
      console.log(`Persisted local TEE cert chain to ${localCertsDir}`);
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Stage 1: L1 deploys (Sepolia)
  // ──────────────────────────────────────────────────────────────────────
  console.log('Deploying TestERC20...');
  const { address: tokenAddress } = await deployL1Contract(l1Client, TestERC20Abi, TestERC20Bytecode, [
    'Test',
    'TST',
    l1Client.account.address,
  ]);
  console.log(`  TestERC20: ${tokenAddress}`);

  let certManagerAddress;
  if (productionMode) {
    console.log('Deploying CertManager (AWS Nitro root, production)...');
    certManagerAddress = await deployCertManager(l1Client);
    console.log(`  CertManager: ${certManagerAddress}`);
  } else {
    console.log('Deploying TestCertManager (bound to local cert chain root)...');
    certManagerAddress = await deployTestCertManager(l1Client, certChain!.rootArgs);
    console.log(`  TestCertManager: ${certManagerAddress}`);
  }

  console.log('Deploying NitroValidator...');
  const nitroValidatorAddress = await deployNitroValidator(l1Client, certManagerAddress);
  console.log(`  NitroValidator: ${nitroValidatorAddress}`);

  console.log('Deploying MockPredicate...');
  const predicateAddress = await deployMockPredicate(l1Client, true);
  console.log(`  MockPredicate: ${predicateAddress}`);

  // Auto-generated Honk verifiers, one per escape-door circuit. The portal calls
  // `frozenNotesExitVerifier` from `withdrawFrozenNotes` and `unclaimedDepositExitVerifier` from
  // `withdrawUnclaimedDeposit`.
  console.log('Deploying FrozenNotesEscapeDoorVerifier...');
  const frozenNotesEscapeDoorVerifierAddress = await deployFrozenNotesEscapeDoorVerifier(l1Client);
  console.log(`  FrozenNotesEscapeDoorVerifier: ${frozenNotesEscapeDoorVerifierAddress}`);

  console.log('Deploying UnclaimedDepositEscapeDoorVerifier...');
  const unclaimedDepositEscapeDoorVerifierAddress = await deployUnclaimedDepositEscapeDoorVerifier(l1Client);
  console.log(`  UnclaimedDepositEscapeDoorVerifier: ${unclaimedDepositEscapeDoorVerifierAddress}`);

  console.log('Deploying TEEPortal...');
  const portal = await deployTeePortal(l1Client, {
    owner: EthAddress.fromString(l1Client.account.address),
    certManager: certManagerAddress,
    nitroValidator: nitroValidatorAddress,
    predicate: predicateAddress,
    underlying: EthAddress.fromString(tokenAddress.toString()),
    aztec: {
      inbox: inboxAddress,
      outbox: outboxAddress,
      rollup: rollupAddress,
      registry: registryAddress,
      frozenNotesExitVerifier: frozenNotesEscapeDoorVerifierAddress,
      unclaimedDepositExitVerifier: unclaimedDepositEscapeDoorVerifierAddress,
      rollupVersion: BigInt(ctx.info.rollupVersion),
    },
    rate: RATE,
    globalLimit: GLOBAL_LIMIT,
    txLimit: TX_LIMIT,
  });
  const portalAddress = portal.address;
  console.log(`  TEEPortal: ${portalAddress}`);

  // ──────────────────────────────────────────────────────────────────────
  // Stage 2: L2 deploys (testnet, sponsored-FPC fees)
  // ──────────────────────────────────────────────────────────────────────
  console.log('Loading or deploying L2 deployer alias...');
  const deployer = await getOrCreateAccount('deployer', ctx.wallet, ctx.paymentMethod);

  console.log('Deploying L2 AssertedTokenContract bound to L1 portal (sponsored fee, real proof, ~10s)...');
  const assertedTokenArtifact = loadContractArtifact(assertedTokenJson as NoirCompiledContract);
  const assertedTokenDeployer = new ContractDeployer(assertedTokenArtifact, ctx.wallet);
  const portalEthAddress = EthAddress.fromString(portalAddress.toString());
  const { contract: l2Token, receipt: l2TokenReceipt } = await assertedTokenDeployer
    .deploy([portalEthAddress, 'Test', 'TST', 18, AztecAddress.ZERO, AztecAddress.ZERO])
    .send({ from: deployer.address, fee: { paymentMethod: ctx.paymentMethod } });
  console.log(`  L2 AssertedTokenContract: ${l2Token.address.toString()}`);
  console.log(`  deploy tx: ${l2TokenReceipt.txHash.toString()} (block ${l2TokenReceipt.blockNumber})`);

  // ──────────────────────────────────────────────────────────────────────
  // Stage 3: wire L1 portal to L2 token
  // ──────────────────────────────────────────────────────────────────────
  console.log('Initializing L1 portal with L2 token address...');
  const { txHash: initTxHash } = await portal.initialize(l2Token.address.toField(), { waitForReceipt: true });
  console.log(`  initialize tx: ${initTxHash}`);

  // ──────────────────────────────────────────────────────────────────────
  // Output
  // ──────────────────────────────────────────────────────────────────────
  console.log('');
  console.log('Done. Add the following to scripts/.env:');
  console.log('');
  console.log(`TOKEN_ADDRESS=${tokenAddress}`);
  console.log(`CERT_MANAGER_ADDRESS=${certManagerAddress}`);
  console.log(`NITRO_VALIDATOR_ADDRESS=${nitroValidatorAddress}`);
  console.log(`PREDICATE_ADDRESS=${predicateAddress}`);
  console.log(`FROZEN_NOTES_EXIT_VERIFIER_ADDRESS=${frozenNotesEscapeDoorVerifierAddress}`);
  console.log(`UNCLAIMED_DEPOSIT_EXIT_VERIFIER_ADDRESS=${unclaimedDepositEscapeDoorVerifierAddress}`);
  console.log(`PORTAL_ADDRESS=${portalAddress}`);
  console.log(`L2_TOKEN_ADDRESS=${l2Token.address.toString()}`);
  if (!productionMode) {
    console.log(`OXIDE_TEE_LOCAL_CERTS_DIR=${localCertsDir}`);
  }
}

/**
 * Default to `<scripts package>/.local-certs/`. `import.meta.url` resolves against the compiled JS
 * (`dest/deploy/deploy_bridge.js`), so `..` twice lands at the scripts package root regardless of
 * cwd. Overridable via `OXIDE_TEE_LOCAL_CERTS_DIR` for tests / non-default layouts.
 */
function resolveLocalCertsDir(): string {
  const fromEnv = process.env.OXIDE_TEE_LOCAL_CERTS_DIR;
  if (fromEnv) {
    return path.resolve(fromEnv);
  }
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '.local-certs');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
