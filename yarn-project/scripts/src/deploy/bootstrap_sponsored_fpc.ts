import { type NoirCompiledContract, loadContractArtifact } from '@aztec/aztec.js/abi';
import { NO_FROM } from '@aztec/aztec.js/account';
import { AztecAddress } from '@aztec/aztec.js/addresses';
import { ContractDeployer } from '@aztec/aztec.js/deployment';
import { L1FeeJuicePortalManager, type L2AmountClaim } from '@aztec/aztec.js/ethereum';
import { FeeJuicePaymentMethodWithClaim } from '@aztec/aztec.js/fee';
import { Fr } from '@aztec/aztec.js/fields';
import { waitForL1ToL2MessageReady } from '@aztec/aztec.js/messaging';
import { type AztecNode, createAztecNodeClient, waitForNode } from '@aztec/aztec.js/node';
import { getFeeJuiceBalance } from '@aztec/aztec.js/utils';
import { ContractInitializationStatus } from '@aztec/aztec.js/wallet';
import { createEthereumChain } from '@aztec/ethereum/chain';
import { createExtendedL1Client } from '@aztec/ethereum/client';
import { createLogger } from '@aztec/foundation/log';
import { FeeJuiceContract } from '@aztec/noir-contracts.js/FeeJuice';
import { ProtocolContractAddress } from '@aztec/protocol-contracts';
import { getContractClassFromArtifact } from '@aztec/stdlib/contract';
import { GasFees } from '@aztec/stdlib/gas';
import { EmbeddedWallet } from '@aztec/wallets/embedded';

import { deriveSchnorrSigningKey } from '@oxide/oxide-client/account_keys.js';

import 'dotenv/config';

import sponsoredFpcArtifactJson from '../../artifacts/sponsored_fpc_5.0.0-nightly.20260708.json' with { type: 'json' };
import {
  DEFAULT_TESTNET_SPONSORED_FPC,
  PINNED_SPONSORED_FPC_SALT,
  ethereumHost,
  l1PrivateKey,
  nodeUrl,
} from '../lib/env.js';

// Cap maxFeesPerGas above the rollup's current base fee so real-proof sends clear even if the base fee
// rises between fee prediction and inclusion.
const FEE_HEADROOM_MULTIPLIER = 3n;

const L1_TO_L2_TIMEOUT_SECONDS = 30 * 60;

/**
 * Bootstraps the pinned SponsoredFPC on a network with no pre-funded FPC, paying entirely from L1 fee juice.
 *
 * `publish_sponsored_fpc` + `fund_sponsored_fpc` assume a genesis-injected, pre-funded FPC to sponsor their txs.
 * A public testnet has none, so the first txs must be paid from bridged L1 fee juice instead. One deployer
 * account breaks the chicken-and-egg:
 *   1. Bridge `--deployer-bridge-amount` L1 fee juice to the deployer's address; deploy the account claiming+paying
 *      in the same tx.
 *   2. Publish the pinned FPC (class + public instance) from the deployer, paying from its fee-juice balance.
 *   3. Bridge `--fpc-bridge-amount` L1 fee juice to the FPC's address; claim it into the FPC's public balance so it
 *      can sponsor.
 * After this the FPC resolves via `node.getContract` with the pinned class id and holds a fee-juice balance,
 * satisfying `setup.ts` and every downstream sponsored flow.
 *
 * Each step is skipped when already done (account initialized / FPC published with matching class / FPC funded),
 * so a crashed run is safe to re-run. Caveat: a crash between a bridge and its claim leaves the bridged juice in
 * an unclaimed L1->L2 message; the claim details are logged so it can be recovered, and re-running bridges afresh.
 *
 * Args (both in fee-juice base units; neither sweeps the L1 balance):
 *   --deployer-bridge-amount <n>  bridged to the deployer to cover its deploy + the FPC publish + the FPC claim
 *       (3 real-proof txs).
 *   --fpc-bridge-amount <n>       bridged to the pinned FPC to seed its sponsoring balance. Required only when the
 *       FPC still needs funding; an already-funded FPC skips this step.
 *
 * Env:
 *   AZTEC_NODE_URL           node to bootstrap against (defaults to the public testnet rpc)
 *   ETHEREUM_HOST            L1 RPC (Sepolia)
 *   L1_PRIVATE_KEY           L1 key holding the fee-juice ERC20 that funds the bridges
 *   PINNED_SPONSORED_FPC     target pinned FPC address (defaults to the canonical testnet address)
 *   DEPLOYER_ACCOUNT_SECRET  optional Fr secret pinning the deployer account; generated + logged if unset
 *   MIN_FEE_JUICE            optional floor; skip funding if the FPC balance already meets it
 */
async function main() {
  const logger = createLogger('bootstrap-sponsored-fpc');
  const url = nodeUrl();
  const pinnedFpcAddress = AztecAddress.fromStringUnsafe(
    process.env.PINNED_SPONSORED_FPC ?? DEFAULT_TESTNET_SPONSORED_FPC,
  );
  const deployerBridgeAmount = parseAmountArg('--deployer-bridge-amount');
  if (deployerBridgeAmount === undefined) {
    throw new Error(
      'Missing --deployer-bridge-amount <fee-juice base units>: bridged to the deployer to cover its deploy + ' +
        'the FPC publish + the FPC claim (3 real-proof txs).',
    );
  }
  const fpcBridgeAmount = parseAmountArg('--fpc-bridge-amount');
  const minFeeJuice = process.env.MIN_FEE_JUICE ? BigInt(process.env.MIN_FEE_JUICE) : 0n;

  console.log(`Connecting to ${url}`);
  const node = createAztecNodeClient(url);
  await waitForNode(node);
  const info = await node.getNodeInfo();
  console.log(`Node version: ${info.nodeVersion}, l1ChainId: ${info.l1ChainId}, rollupVersion: ${info.rollupVersion}`);
  console.log(`Pinned SponsoredFPC: ${pinnedFpcAddress.toString()}`);

  const sponsoredFpcArtifact = loadContractArtifact(sponsoredFpcArtifactJson as NoirCompiledContract);
  const localClass = await getContractClassFromArtifact(sponsoredFpcArtifact);
  console.log(`Pinned artifact class id: ${localClass.id.toString()}`);

  const wallet = await EmbeddedWallet.create(node, { ephemeral: true, pxe: { proverEnabled: info.realProofs } });

  // Bound maxFeesPerGas once up front; the base fee only decays over a rollup's life, so a single snapshot stays valid.
  const minFees = await node.getCurrentMinFees();
  const maxFeesPerGas = new GasFees(
    minFees.feePerDaGas * FEE_HEADROOM_MULTIPLIER,
    minFees.feePerL2Gas * FEE_HEADROOM_MULTIPLIER,
  );

  // L1 client + fee-juice portal. `.new` reads the fee-juice token + portal addresses from the node; the L1 key
  // must already hold the fee-juice ERC20 (bridging with mint=false approves the portal and deposits it).
  const chain = createEthereumChain([ethereumHost()], info.l1ChainId);
  const l1Client = createExtendedL1Client([ethereumHost()], l1PrivateKey(), chain.chainInfo);
  console.log(`L1 sender: ${l1Client.account.address}`);
  const portal = await L1FeeJuicePortalManager.new(node, l1Client, logger);

  // Deployer account, deterministic from its secret so re-runs reuse the same funded account.
  const deployerSecret = process.env.DEPLOYER_ACCOUNT_SECRET
    ? Fr.fromString(process.env.DEPLOYER_ACCOUNT_SECRET)
    : Fr.random();
  if (!process.env.DEPLOYER_ACCOUNT_SECRET) {
    console.log(`\n  Generated DEPLOYER_ACCOUNT_SECRET=${deployerSecret.toString()}`);
    console.log(`  Set this env var to reuse the same deployer on re-run (else a new one is bridged each time).\n`);
  }
  const deployer = await wallet.createSchnorrAccount(deployerSecret, Fr.ZERO, deriveSchnorrSigningKey(deployerSecret));
  console.log(`Deployer account: ${deployer.address.toString()}`);

  // --- Step 1: ensure the deployer is funded and deployed ---
  const { initializationStatus } = await wallet.getContractMetadata(deployer.address);
  if (initializationStatus === ContractInitializationStatus.INITIALIZED) {
    console.log('Deployer already deployed — skipping bridge + account deploy.');
  } else {
    const balance = await getFeeJuiceBalance(deployer.address, node);
    const deployMethod = await deployer.getDeployMethod();
    if (balance > 0n) {
      console.log(`Deployer holds ${balance} fee juice but is undeployed — deploying from that balance...`);
      const { receipt } = await deployMethod.send({ from: NO_FROM, fee: { gasSettings: { maxFeesPerGas } } });
      console.log(`  account deploy tx ${receipt.txHash.toString()} (block ${receipt.blockNumber})`);
    } else {
      const claim = await bridgeAndWait(portal, node, deployer.address, deployerBridgeAmount, logger);
      console.log('Deploying deployer account, claiming the bridged juice in the same tx...');
      const { receipt } = await deployMethod.send({
        from: NO_FROM,
        fee: {
          paymentMethod: new FeeJuicePaymentMethodWithClaim(deployer.address, claim),
          gasSettings: { maxFeesPerGas },
        },
      });
      console.log(`  account deploy tx ${receipt.txHash.toString()} (block ${receipt.blockNumber})`);
    }
  }
  console.log(`Deployer fee-juice balance: ${await getFeeJuiceBalance(deployer.address, node)}`);

  // --- Step 2: publish the pinned FPC from the deployer (paid from its fee-juice balance) ---
  const existing = await node.getContract(pinnedFpcAddress);
  if (existing && existing.currentContractClassId.equals(localClass.id)) {
    console.log('Pinned SponsoredFPC already published with matching class id — skipping publish.');
  } else {
    const deployer2 = new ContractDeployer(sponsoredFpcArtifact, wallet);
    const fpcDeploy = deployer2.deploy([], { salt: new Fr(PINNED_SPONSORED_FPC_SALT), universalDeploy: true });
    const derived = await fpcDeploy.getInstance();
    if (!derived.address.equals(pinnedFpcAddress)) {
      throw new Error(
        `Derived FPC address ${derived.address.toString()} != pinned ${pinnedFpcAddress.toString()}. ` +
          `Artifact/salt/public-keys do not reproduce the canonical pinned address.`,
      );
    }
    console.log('Publishing pinned SponsoredFPC (class + public instance, paid from deployer balance)...');
    const { receipt } = await fpcDeploy.send({
      from: deployer.address,
      fee: { gasSettings: { maxFeesPerGas } },
      skipInitialization: true,
    });
    console.log(`  publish tx ${receipt.txHash.toString()} (block ${receipt.blockNumber}, status ${receipt.status})`);

    const onChain = await node.getContract(pinnedFpcAddress);
    if (!onChain || !onChain.currentContractClassId.equals(localClass.id)) {
      throw new Error(
        `After publish, node.getContract(${pinnedFpcAddress.toString()}) does not resolve the pinned class.`,
      );
    }
  }

  // --- Step 3: fund the pinned FPC by bridging exactly --fpc-bridge-amount from L1 ---
  const fpcBalance = await getFeeJuiceBalance(pinnedFpcAddress, node);
  console.log(`Pinned FPC fee-juice balance: ${fpcBalance}`);
  if (fpcBalance > 0n && fpcBalance >= minFeeJuice) {
    console.log('Pinned SponsoredFPC already funded — nothing to do.');
  } else {
    if (fpcBridgeAmount === undefined) {
      throw new Error(
        'Pinned FPC needs funding but --fpc-bridge-amount <fee-juice base units> was not provided.',
      );
    }
    const l1Remaining = await portal.getTokenManager().getL1TokenBalance(l1Client.account.address);
    if (l1Remaining < fpcBridgeAmount) {
      throw new Error(
        `L1 fee juice balance ${l1Remaining} < requested --fpc-bridge-amount ${fpcBridgeAmount}. ` +
          `Bridge more to the L1 key, or lower --fpc-bridge-amount.`,
      );
    }
    const claim = await bridgeAndWait(portal, node, pinnedFpcAddress, fpcBridgeAmount, logger);
    const feeJuice = FeeJuiceContract.at(ProtocolContractAddress.FeeJuice, wallet);
    console.log('Claiming bridged fee juice into the pinned FPC public balance...');
    const { receipt } = await feeJuice.methods
      .claim(pinnedFpcAddress, claim.claimAmount, claim.claimSecret, new Fr(claim.messageLeafIndex))
      .send({ from: deployer.address, fee: { gasSettings: { maxFeesPerGas } } });
    console.log(`  claim tx ${receipt.txHash.toString()} (block ${receipt.blockNumber})`);
    const after = await getFeeJuiceBalance(pinnedFpcAddress, node);
    if (after <= fpcBalance) {
      throw new Error(`FPC fee-juice balance did not increase (before=${fpcBalance}, after=${after}).`);
    }
    console.log(`Pinned FPC fee-juice balance: ${after}`);
  }

  console.log('\nBootstrap complete: pinned SponsoredFPC published and funded.');
}

/**
 * Bridge fee juice from L1 to an L2 address and wait for the resulting L1->L2 message to become consumable.
 * The claim details are logged before the wait so a crash mid-flow leaves a recoverable, not lost, deposit.
 */
async function bridgeAndWait(
  portal: L1FeeJuicePortalManager,
  node: AztecNode,
  to: AztecAddress,
  amount: bigint,
  logger: ReturnType<typeof createLogger>,
): Promise<L2AmountClaim> {
  console.log(`Bridging ${amount} fee juice from L1 to ${to.toString()}...`);
  const claim = await portal.bridgeTokensPublic(to, amount, false /* already hold the L1 token */);
  logger.info(`Bridged; claim recoverable via`, {
    messageHash: claim.messageHash,
    claimAmount: claim.claimAmount.toString(),
    messageLeafIndex: claim.messageLeafIndex.toString(),
  });
  console.log('Waiting for the L1->L2 message to become consumable (can take several minutes)...');
  await waitForL1ToL2MessageReady(node, Fr.fromHexString(claim.messageHash), {
    timeoutSeconds: L1_TO_L2_TIMEOUT_SECONDS,
  });
  return claim;
}

/** Parse a `--flag <base units>` bigint arg. Returns undefined if the flag is absent; throws if it has no value. */
function parseAmountArg(flag: string): bigint | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx === -1) {
    return undefined;
  }
  const value = process.argv[idx + 1];
  if (!value || value.startsWith('--')) {
    throw new Error(`${flag} requires a value in fee-juice base units.`);
  }
  return BigInt(value);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
