import { type NoirCompiledContract, loadContractArtifact } from '@aztec/aztec.js/abi';
import { EthAddress } from '@aztec/aztec.js/addresses';
import { ContractDeployer } from '@aztec/aztec.js/deployment';
import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import { TestERC20Abi, TestERC20Bytecode } from '@aztec/l1-artifacts';

import {
  deployMockCertManager,
  deployMockEscapeDoorVerifier,
  deployMockNitroValidator,
  deployMockPredicate,
  deployTeePortal,
} from '@oxide/l1-contracts';
import { generateTestCertChain, writeCertChainToDir } from '@oxide/tee-attestation/fixtures/gen_test_attestation.js';

import 'dotenv/config';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import assertedTokenJson from '../../../../noir-projects/asserted_token_contract/target/asserted_token_contract-AssertedTokenContract.json' with { type: 'json' };
import { getOrCreateAccount, setupContext } from '../lib/setup.js';

const RATE = 0n;
const GLOBAL_LIMIT = 10n ** 27n;
const TX_LIMIT = 10n ** 27n;

async function main() {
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
  // Stage 1: L1 deploys (Sepolia)
  // ──────────────────────────────────────────────────────────────────────
  console.log('Deploying TestERC20...');
  const { address: tokenAddress } = await deployL1Contract(l1Client, TestERC20Abi, TestERC20Bytecode, [
    'Test',
    'TST',
    l1Client.account.address,
  ]);
  console.log(`  TestERC20: ${tokenAddress}`);

  console.log('Deploying MockCertManager...');
  const certManagerAddress = await deployMockCertManager(l1Client);
  console.log(`  MockCertManager: ${certManagerAddress}`);

  console.log('Deploying MockNitroValidator...');
  const nitroValidatorAddress = await deployMockNitroValidator(l1Client);
  console.log(`  MockNitroValidator: ${nitroValidatorAddress}`);

  console.log('Deploying MockPredicate...');
  const predicateAddress = await deployMockPredicate(l1Client, true);
  console.log(`  MockPredicate: ${predicateAddress}`);

  // Sepolia uses MockVerifier (always-accept), not the real EscapeDoor verifier the e2e suite
  // wires in. The on-chain forced-exit path is only meaningful once we deploy the real verifier
  // here; until then this script's portal will accept any escape-door proof.
  console.log('Deploying MockVerifier...');
  const forcedExitVerifierAddress = await deployMockEscapeDoorVerifier(l1Client);
  console.log(`  MockVerifier: ${forcedExitVerifierAddress}`);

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
      forcedExitVerifier: forcedExitVerifierAddress,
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
    .deploy([portalEthAddress])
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
  // Stage 4: provision a synthetic CA chain for the local enclave (@oxide/tee-local).
  // Skipped on rerun if the directory already exists, so an existing local enclave's PCR0
  // allowlist entry stays valid across deploy:bridge invocations. The mock NitroValidator
  // doesn't read these files; the local enclave does, via LocalAttestationProvider.
  // ──────────────────────────────────────────────────────────────────────
  const localCertsDir = resolveLocalCertsDir();
  if (existsSync(localCertsDir)) {
    console.log(`Local TEE cert chain already provisioned at ${localCertsDir} (skipping)`);
  } else {
    console.log('Provisioning local TEE cert chain (for @oxide/tee-local)...');
    const chain = generateTestCertChain({ cabundleCount: 0 });
    writeCertChainToDir(localCertsDir, chain);
    console.log(`  wrote root + leaf to ${localCertsDir}`);
  }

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
  console.log(`FORCED_EXIT_VERIFIER_ADDRESS=${forcedExitVerifierAddress}`);
  console.log(`PORTAL_ADDRESS=${portalAddress}`);
  console.log(`L2_TOKEN_ADDRESS=${l2Token.address.toString()}`);
  console.log(`OXIDE_TEE_LOCAL_CERTS_DIR=${localCertsDir}`);
}

/**
 * Default to `<scripts package>/.oxide-tee/`. `import.meta.url` resolves against the compiled JS
 * (`dest/deploy/deploy_bridge.js`), so `..` twice lands at the scripts package root regardless of
 * cwd. Overridable via `OXIDE_TEE_LOCAL_CERTS_DIR` for tests / non-default layouts.
 */
function resolveLocalCertsDir(): string {
  const fromEnv = process.env.OXIDE_TEE_LOCAL_CERTS_DIR;
  if (fromEnv) {
    return path.resolve(fromEnv);
  }
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '.oxide-tee');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
