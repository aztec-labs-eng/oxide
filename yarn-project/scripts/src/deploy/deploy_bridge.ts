import 'dotenv/config';

import { loadContractArtifact, type NoirCompiledContract } from '@aztec/aztec.js/abi';
import { EthAddress } from '@aztec/aztec.js/addresses';
import { ContractDeployer } from '@aztec/aztec.js/deployment';
import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import { MockVerifierAbi, MockVerifierBytecode, TestERC20Abi, TestERC20Bytecode } from '@aztec/l1-artifacts';

import { type Hex } from 'viem';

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
  console.log(`Registry-derived L1 addresses: registry=${registryAddress} inbox=${inboxAddress} outbox=${outboxAddress} rollup=${rollupAddress}`);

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
  const { contract: l2Bridge, receipt: l2BridgeReceipt } = await assertedTokenDeployer
    .deploy(portalEthAddress)
    .send({ from: deployer.address, fee: { paymentMethod: ctx.paymentMethod } });
  console.log(`  L2 AssertedTokenContract: ${l2Bridge.address.toString()}`);
  console.log(`  deploy tx: ${l2BridgeReceipt.txHash.toString()} (block ${l2BridgeReceipt.blockNumber})`);

  // ──────────────────────────────────────────────────────────────────────
  // Stage 3: wire L1 portal to L2 bridge
  // ──────────────────────────────────────────────────────────────────────
  console.log('Initializing L1 portal with L2 bridge address...');
  const l2BridgeBytes32 = `0x${l2Bridge.address.toField().toBuffer().toString('hex')}` as Hex;
  const initTxHash = await l1Client.writeContract({
    address: portalAddress.toString() as Hex,
    abi: TEEPortalArtifact.abi,
    functionName: 'initialize',
    args: [l2BridgeBytes32],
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
  console.log(`PREDICATE_ADDRESS=${predicateAddress}`);
  console.log(`FORCED_EXIT_VERIFIER_ADDRESS=${forcedExitVerifierAddress}`);
  console.log(`PORTAL_ADDRESS=${portalAddress}`);
  console.log(`L2_BRIDGE_ADDRESS=${l2Bridge.address.toString()}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
