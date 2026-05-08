import { type NoirCompiledContract, loadContractArtifact } from '@aztec/aztec.js/abi';
import { EthAddress } from '@aztec/aztec.js/addresses';
import { ContractDeployer } from '@aztec/aztec.js/deployment';
import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import { MockVerifierAbi, MockVerifierBytecode, TestERC20Abi, TestERC20Bytecode } from '@aztec/l1-artifacts';

import 'dotenv/config';
import { type Hex } from 'viem';

import MockCertManagerArtifact from '../../../../l1-contracts/out/MockCertManager.sol/MockCertManager.json' with { type: 'json' };
import MockNitroValidatorArtifact from '../../../../l1-contracts/out/MockNitroValidator.sol/MockNitroValidator.json' with { type: 'json' };
import MockPredicateArtifact from '../../../../l1-contracts/out/MockPredicate.sol/MockPredicate.json' with { type: 'json' };
import TEEPortalArtifact from '../../../../l1-contracts/out/TEEPortal.sol/TEEPortal.json' with { type: 'json' };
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
  const { address: certManagerAddress } = await deployL1Contract(
    l1Client,
    MockCertManagerArtifact.abi,
    MockCertManagerArtifact.bytecode.object as Hex,
  );
  console.log(`  MockCertManager: ${certManagerAddress}`);

  console.log('Deploying MockNitroValidator...');
  const { address: nitroValidatorAddress } = await deployL1Contract(
    l1Client,
    MockNitroValidatorArtifact.abi,
    MockNitroValidatorArtifact.bytecode.object as Hex,
  );
  console.log(`  MockNitroValidator: ${nitroValidatorAddress}`);

  console.log('Deploying MockPredicate...');
  const { address: predicateAddress } = await deployL1Contract(
    l1Client,
    MockPredicateArtifact.abi,
    MockPredicateArtifact.bytecode.object as Hex,
    [true],
  );
  console.log(`  MockPredicate: ${predicateAddress}`);

  console.log('Deploying MockVerifier...');
  const { address: forcedExitVerifierAddress } = await deployL1Contract(
    l1Client,
    MockVerifierAbi,
    MockVerifierBytecode,
  );
  console.log(`  MockVerifier: ${forcedExitVerifierAddress}`);

  console.log('Deploying TEEPortal...');
  const { address: portalAddress } = await deployL1Contract(
    l1Client,
    TEEPortalArtifact.abi,
    TEEPortalArtifact.bytecode.object as Hex,
    [
      l1Client.account.address,
      certManagerAddress.toString(),
      nitroValidatorAddress.toString(),
      predicateAddress.toString(),
      tokenAddress.toString(),
      inboxAddress.toString(),
      outboxAddress.toString(),
      rollupAddress.toString(),
      registryAddress.toString(),
      forcedExitVerifierAddress.toString(),
      BigInt(ctx.info.rollupVersion),
      RATE,
      GLOBAL_LIMIT,
      TX_LIMIT,
    ],
  );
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
    .deploy(portalEthAddress)
    .send({ from: deployer.address, fee: { paymentMethod: ctx.paymentMethod } });
  console.log(`  L2 AssertedTokenContract: ${l2Token.address.toString()}`);
  console.log(`  deploy tx: ${l2TokenReceipt.txHash.toString()} (block ${l2TokenReceipt.blockNumber})`);

  // ──────────────────────────────────────────────────────────────────────
  // Stage 3: wire L1 portal to L2 token
  // ──────────────────────────────────────────────────────────────────────
  console.log('Initializing L1 portal with L2 token address...');
  const l2TokenBytes32 = `0x${l2Token.address.toField().toBuffer().toString('hex')}` as Hex;
  const initTxHash = await l1Client.writeContract({
    address: portalAddress.toString() as Hex,
    abi: TEEPortalArtifact.abi,
    functionName: 'initialize',
    args: [l2TokenBytes32],
  });
  await l1Client.waitForTransactionReceipt({ hash: initTxHash });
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
  console.log(`FORCED_EXIT_VERIFIER_ADDRESS=${forcedExitVerifierAddress}`);
  console.log(`PORTAL_ADDRESS=${portalAddress}`);
  console.log(`L2_TOKEN_ADDRESS=${l2Token.address.toString()}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
