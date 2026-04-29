import { loadContractArtifact, type NoirCompiledContract } from '@aztec/aztec.js/abi';
import { EthAddress } from '@aztec/aztec.js/addresses';
import { Contract } from '@aztec/aztec.js/contracts';
import { Fr, GrumpkinScalar } from '@aztec/aztec.js/fields';
import { waitForL1ToL2MessageReady } from '@aztec/aztec.js/messaging';
import { Buffer32 } from '@aztec/foundation/buffer';
import { Grumpkin } from '@aztec/foundation/crypto/grumpkin';
import { Secp256k1Signer } from '@aztec/foundation/crypto/secp256k1-signer';

import { type Hex, decodeEventLog } from 'viem';

import TEEPortalArtifact from '../../../../l1-contracts/out/TEEPortal.sol/TEEPortal.json' with { type: 'json' };
import assertedTokenJson from '../../../../noir-projects/asserted_token_contract/target/asserted_token_contract-AssertedTokenContract.json' with { type: 'json' };

import * as env from '../lib/env.js';
import { getOrCreateAccount, setupContext } from '../lib/setup.js';

async function main() {
  const portalAddress = env.portalAddress();
  const l2BridgeAddress = env.l2BridgeAddress();

  // ──────────────────────────────────────────────────────────────────────
  // Step 1: generate TEE keys (secp256k1 + Grumpkin). Print them up-front so
  // they're not lost if a later step fails.
  // ──────────────────────────────────────────────────────────────────────
  const ethPrivKeyBuf = Buffer32.random();
  const ethSigner = new Secp256k1Signer(ethPrivKeyBuf);

  const grumpkinPriv = GrumpkinScalar.random();
  const grumpkinPub = await Grumpkin.mul(Grumpkin.generator, grumpkinPriv);

  console.log('Generated TEE keys:');
  console.log(`  TEE_ETH_ADDRESS=${ethSigner.address.toString()}`);
  console.log(`  TEE_ETH_PRIVATE_KEY=0x${ethPrivKeyBuf.buffer.toString('hex')}`);
  console.log(`  TEE_GRUMPKIN_PRIVATE_KEY=${grumpkinPriv.toString()}`);
  console.log(`  TEE_GRUMPKIN_X=${grumpkinPub.x.toString()}`);
  console.log(`  TEE_GRUMPKIN_Y=${grumpkinPub.y.toString()}`);
  console.log('');

  // ──────────────────────────────────────────────────────────────────────
  // Step 2: connect.
  // ──────────────────────────────────────────────────────────────────────
  const ctx = await setupContext({ l1: true });
  console.log(`L1 sender (portal owner): ${ctx.l1Client.account.address}`);

  // ──────────────────────────────────────────────────────────────────────
  // Step 3: addTee on L1 and decode TeeAdded event.
  // ──────────────────────────────────────────────────────────────────────
  console.log('Calling portal.addTee on L1...');
  const txHash = await ctx.l1Client.writeContract({
    address: portalAddress,
    abi: TEEPortalArtifact.abi,
    functionName: 'addTee',
    args: [
      ethSigner.address.toString() as Hex,
      `0x${grumpkinPub.x.toBuffer().toString('hex')}` as Hex,
      `0x${grumpkinPub.y.toBuffer().toString('hex')}` as Hex,
    ],
  });
  const receipt = await ctx.l1Client.waitForTransactionReceipt({ hash: txHash });
  console.log(`  addTee tx: ${txHash} (block ${receipt.blockNumber})`);

  let messageKey: Fr | undefined;
  let leafIndex: bigint | undefined;
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== portalAddress.toLowerCase()) continue;
    try {
      const decoded = decodeEventLog({ abi: TEEPortalArtifact.abi, data: log.data, topics: log.topics });
      if (decoded.eventName === 'TeeAdded') {
        const args = decoded.args as unknown as { tee: Hex; grumpkinX: Hex; grumpkinY: Hex; key: Hex; index: bigint };
        messageKey = Fr.fromHexString(args.key);
        leafIndex = args.index;
        break;
      }
    } catch {
      // not our event
    }
  }
  if (messageKey === undefined || leafIndex === undefined) {
    throw new Error('Could not locate TeeAdded event in the L1 receipt.');
  }
  console.log(`  TeeAdded: leafIndex=${leafIndex} messageKey=${messageKey.toString()}`);

  // ──────────────────────────────────────────────────────────────────────
  // Step 4: wait for the L1->L2 message to be consumable on L2.
  // ──────────────────────────────────────────────────────────────────────
  console.log('Waiting for L1->L2 message to become consumable...');
  await waitForL1ToL2MessageReady(ctx.node, messageKey, { timeoutSeconds: 30 * 60 });
  console.log('  ready.');

  // ──────────────────────────────────────────────────────────────────────
  // Step 5: load/deploy the deployer alias and call consume_signer_registration.
  // ──────────────────────────────────────────────────────────────────────
  const deployer = await getOrCreateAccount('deployer', ctx.wallet, ctx.paymentMethod);

  const assertedTokenArtifact = loadContractArtifact(assertedTokenJson as NoirCompiledContract);
  const l2BridgeInstance = await ctx.node.getContract(l2BridgeAddress);
  if (!l2BridgeInstance) {
    throw new Error(`L2 bridge instance not registered at ${l2BridgeAddress.toString()}`);
  }
  await ctx.wallet.registerContract(l2BridgeInstance, assertedTokenArtifact);
  const l2Bridge = Contract.at(l2BridgeAddress, assertedTokenArtifact, ctx.wallet);

  console.log('Calling consume_signer_registration on L2 (sponsored fee, real proof, ~10s)...');
  const consumeReceipt = await l2Bridge.methods
    .consume_signer_registration(
      EthAddress.fromString(ethSigner.address.toString()),
      grumpkinPub.x,
      grumpkinPub.y,
      new Fr(leafIndex),
    )
    .send({ from: deployer.address, fee: { paymentMethod: ctx.paymentMethod } });
  console.log(`  consume tx: ${consumeReceipt.receipt.txHash.toString()} (block ${consumeReceipt.receipt.blockNumber})`);

  // ──────────────────────────────────────────────────────────────────────
  // Output
  // ──────────────────────────────────────────────────────────────────────
  console.log('');
  console.log('Done. Add the following to scripts/.env:');
  console.log('');
  console.log(`TEE_ETH_ADDRESS=${ethSigner.address.toString()}`);
  console.log(`TEE_ETH_PRIVATE_KEY=0x${ethPrivKeyBuf.buffer.toString('hex')}`);
  console.log(`TEE_GRUMPKIN_PRIVATE_KEY=${grumpkinPriv.toString()}`);
  console.log(`TEE_GRUMPKIN_X=${grumpkinPub.x.toString()}`);
  console.log(`TEE_GRUMPKIN_Y=${grumpkinPub.y.toString()}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
