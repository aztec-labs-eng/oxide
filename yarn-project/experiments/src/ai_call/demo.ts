// Demo of the AI-planned call on a mainnet fork: plan a call from a plain request, verify it, and print the review
// and the withdrawal arguments. Build the package first, then run:
//
//   MAINNET_FORK_RPC_URL=<rpc> node dest/ai_call/demo.js "Put my withdrawn DAI into the DAI savings vault"
//
// Set AI_CALL_LLM_URL (for example http://127.0.0.1:8080/v1) to plan with a local OpenAI-compatible model.
// Without it, a fake planner proposes the sDAI deposit.
import { AiCallPortalAbi, AiCallPortalBytecode } from '@oxide/l1-contracts/abis/AiCallPortal.js';
import { CallExecutorAbi, CallExecutorBytecode } from '@oxide/l1-contracts/abis/CallExecutor.js';

import { spawn } from 'node:child_process';
import {
  type Address,
  createTestClient,
  encodeAbiParameters,
  http,
  keccak256,
  parseUnits,
  publicActions,
  toHex,
  walletActions,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { mainnet } from 'viem/chains';

import { buildCallPayload } from './call_payload.js';
import { type CallProposal, FakePlanner, OpenAiCompatiblePlanner, PLACEHOLDERS, type Planner } from './planner.js';
import { MAINNET_REGISTRY, curatedTokenBySymbol } from './registry.js';
import { type VerifyContext, verifyProposal } from './verifier.js';

const DAI = curatedTokenBySymbol(MAINNET_REGISTRY, 'DAI').address;
/** DAI's `balanceOf` mapping is in storage slot 2. */
const DAI_BALANCE_SLOT = 2n;
/** Anvil's first dev account. */
const DEPLOYER = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const USER_L1: Address = '0x000000000000000000000000000000000000bEEF';

async function startForkAnvil(rpc: string): Promise<{ url: string; stop: () => void }> {
  const child = spawn(process.env.ANVIL_BIN ?? 'aztec-anvil', ['--fork-url', rpc, '--port', '0', '--chain-id', '1']);
  const url = await new Promise<string>((resolve, reject) => {
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
      const match = /Listening on ([\d.]+:\d+)/.exec(output);
      if (match) {
        resolve(`http://${match[1]}`);
      }
    });
    child.on('exit', code => reject(new Error(`anvil exited with ${code}: ${output}`)));
  });
  return { url, stop: () => child.kill() };
}

const SDAI_DEPOSIT: CallProposal = {
  protocol: 'sdai',
  functionSignature: 'deposit(uint256,address)',
  args: [PLACEHOLDERS.spendable, PLACEHOLDERS.recipient],
  explanation: 'Deposit the spendable DAI into sDAI and send the shares to the recipient.',
};

async function main() {
  const rpc = process.env.MAINNET_FORK_RPC_URL;
  if (!rpc) {
    throw new Error('Set MAINNET_FORK_RPC_URL.');
  }
  const request = process.argv[2] ?? 'Put my withdrawn DAI into the DAI savings vault (sDAI).';
  const anvil = await startForkAnvil(rpc);
  try {
    const client = createTestClient({ chain: mainnet, mode: 'anvil', transport: http(anvil.url) })
      .extend(publicActions)
      .extend(walletActions);

    const portalHash = await client.deployContract({
      account: DEPLOYER,
      abi: AiCallPortalAbi,
      bytecode: AiCallPortalBytecode,
      args: [DAI],
    });
    const portal = (await client.waitForTransactionReceipt({ hash: portalHash })).contractAddress!;
    const executorHash = await client.deployContract({
      account: DEPLOYER,
      abi: CallExecutorAbi,
      bytecode: CallExecutorBytecode,
      args: [portal],
    });
    const executor = (await client.waitForTransactionReceipt({ hash: executorHash })).contractAddress!;
    const amount = parseUnits('1000', 18);
    const slot = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [portal, DAI_BALANCE_SLOT]));
    await client.setStorageAt({ address: DAI, index: slot, value: toHex(amount, { size: 32 }) });

    const block = await client.getBlock();
    const ctx: VerifyContext = {
      registry: MAINNET_REGISTRY,
      executor,
      asset: curatedTokenBySymbol(MAINNET_REGISTRY, 'DAI'),
      executorAmount: amount,
      outcome: { token: curatedTokenBySymbol(MAINNET_REGISTRY, 'sDAI'), recipient: USER_L1 },
      relayerTip: parseUnits('2', 18),
      fallbackRelayerTip: parseUnits('1', 18),
      fallbackRecipientCommitment: keccak256(toHex('demo-fallback-commitment')),
      postFreezeFallbackRecipient: USER_L1,
      deadline: block.timestamp + 3600n,
      minGas: 500_000n,
    };
    const planner: Planner = process.env.AI_CALL_LLM_URL
      ? new OpenAiCompatiblePlanner({ baseUrl: process.env.AI_CALL_LLM_URL, model: process.env.AI_CALL_LLM_MODEL })
      : new FakePlanner(() => SDAI_DEPOSIT);

    const proposal = await planner.plan({
      request,
      registry: MAINNET_REGISTRY,
      asset: ctx.asset,
      spendable: amount - ctx.relayerTip,
    });
    console.log(`Request: ${request}`);
    console.log(`Proposal: ${JSON.stringify(proposal)}`);

    const verdict = await verifyProposal(client, proposal, ctx);
    console.log(verdict.approved ? '\nAPPROVED. Review:' : '\nREFUSED. Review so far:');
    verdict.review.forEach(line => console.log(`  ${line}`));
    verdict.problems.forEach(line => console.log(`  Problem: ${line}`));
    if (verdict.payload) {
      const built = buildCallPayload(verdict.payload, amount);
      console.log('\nWithdrawal arguments for the client (buildCallWithdrawal):');
      console.log(`  executor: ${executor}`);
      console.log(`  userPayloadHash: ${built.userPayloadHash.toString()}`);
      console.log(`  userPayload: ${built.userPayload.length} bytes, broadcast in the finalization request`);
      console.log(`  simulated gas for execute: ${verdict.simulation?.gasUsed}`);
    }

    const stolen: CallProposal = {
      ...SDAI_DEPOSIT,
      args: [PLACEHOLDERS.spendable, '0x000000000000000000000000000000000000dEaD'],
    };
    const refused = await verifyProposal(client, stolen, ctx);
    console.log(`\nA proposal that writes its own receiver address: ${refused.approved ? 'APPROVED' : 'REFUSED'}`);
    refused.problems.forEach(line => console.log(`  Problem: ${line}`));
  } finally {
    anvil.stop();
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
