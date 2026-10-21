import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { deriveKeys } from '@aztec-labs/aztec.js/keys';
import type { AztecNode } from '@aztec-labs/aztec.js/node';
import { CompleteAddress } from '@aztec-labs/stdlib/contract';

import {
  PasskeyTestEmbeddedWallet,
  buildPasskeyTestSpendMetadata,
  getPasskeyTestAccountData,
} from '@oxide/deploy-lib/passkey_test_account/index.js';
import { withResilientReads } from '@oxide/deploy-lib/resilient_node.js';
import { l2TokenImmutablesOf } from '@oxide/deploy-lib/setup.js';
import { OxidePortalContract } from '@oxide/l1-contracts';
import {
  buildRefundFrozenDepositCalldata,
  buildRefundFrozenNotesCalldata,
  buildRefundUnprocessedDepositCalldata,
} from '@oxide/oxide-client/atlatl/refund.js';
import { type DepositRefundCandidate, classifyDepositRefund } from '@oxide/oxide-client/deposit_refund_eligibility.js';
import { FleetSigner } from '@oxide/oxide-client/fleet_signer.js';
import { getRefundableFrozenNotes } from '@oxide/oxide-client/frozen_notes.js';
import { registerOxideToken } from '@oxide/oxide-client/token.js';
import type { NullificationEffectData } from '@oxide/oxide-client/token_operations_collector.js';
import type { L1SubmitContext, RegisteredTeeSigner } from '@oxide/oxide-client/types.js';
import { createNodeClient } from '@oxide/oxide-lib/aztec_node_client.js';
import { buildPlainExecutorCall } from '@oxide/oxide-lib/plain_withdrawal_executor.js';

import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { type Hex, type PublicClient, createPublicClient, http } from 'viem';

import { ProbeSkipped, type StepFn } from '../runner.js';
import {
  type ManifestPortal,
  type RefundDryRunConfig,
  SEEDED_DEPOSIT_KINDS,
  type SeededDepositKind,
  findDeposit,
  manifestPortals,
} from './config.js';
import type { PortalRefunds, RefundCase } from './probe.js';

type Account = Awaited<ReturnType<typeof getPasskeyTestAccountData>>;

interface Shared {
  l1: PublicClient;
  account: Account;
  config: RefundDryRunConfig;
  nodes: Map<string, Promise<{ node: AztecNode; wallet: PasskeyTestEmbeddedWallet }>>;
}

/** The portals of the configured manifest label, wired to the real L1, Aztec node and TEE fleet. */
export async function loadPortals(config: RefundDryRunConfig): Promise<PortalRefunds[]> {
  const response = await fetch(config.manifestUrl);
  if (!response.ok) {
    throw new Error(`Manifest ${config.manifestUrl} returned HTTP ${response.status}`);
  }
  const portals = manifestPortals(await response.json(), config.label);
  const { secret, salt } = config.account;
  const shared: Shared = {
    l1: createPublicClient({ transport: http(config.l1RpcUrl) }),
    account: await getPasskeyTestAccountData(Fr.fromHexString(secret), Fr.fromHexString(salt)),
    config,
    nodes: new Map(),
  };
  return portals.map(entry => portalRefunds(shared, entry));
}

function portalRefunds(shared: Shared, entry: ManifestPortal): PortalRefunds {
  const portal = new OxidePortalContract(shared.l1, entry.portal as Hex);
  return {
    portal: `${entry.label}:${entry.portal}`,
    isFrozen: () => portal.isFrozen(),
    async prepare(step) {
      const { node, wallet } = await connectNode(shared, entry.rollupVersion);
      const signer = timedSigner(await FleetSigner.connect(entry.enclaveUrl, portal), step);
      const immutables = await l2TokenImmutablesOf(shared.l1, portal, signer.teeRegistry);
      const l2Token = await registerOxideToken(wallet, immutables, AztecAddress.fromStringUnsafe(entry.l2Token));
      const ctx: L1SubmitContext = { portal, chain: node, signer, l2Token: l2Token.address };
      const call = async (data: Hex) => {
        await shared.l1.call({ to: entry.portal as Hex, data });
      };
      const executorCall = buildPlainExecutorCall({
        executor: EthAddress.fromString(entry.plainWithdrawalExecutor),
        recipient: EthAddress.fromString(shared.config.account.l1Recipient),
      });
      const resolveSpendMetadata = (note: NullificationEffectData) =>
        buildPasskeyTestSpendMetadata(shared.account, note.creationTxHash);

      let notes: NullificationEffectData[] = [];
      const frozenNotes: RefundCase = {
        kind: 'frozen_notes',
        async find() {
          const refundable = await getRefundableFrozenNotes(
            portal,
            l2Token,
            node,
            shared.account.address,
            resolveSpendMetadata,
          );
          notes = refundable.slice(0, 1);
          if (notes.length === 0) {
            throw new Error('The probe account has no refundable note');
          }
        },
        build: () =>
          buildRefundFrozenNotesCalldata(ctx, {
            executorCall,
            notesToRefund: notes,
            owner: shared.account.account,
            resolveSpendMetadata,
          }),
        call,
      };
      const deposits = SEEDED_DEPOSIT_KINDS.map(kind => depositCase(shared, { ctx, entry, kind, executorCall, call }));
      return [frozenNotes, ...deposits];
    },
  };
}

/** One seeded deposit refund. A seed that is missing or has another refund kind skips the case. */
function depositCase(
  shared: Shared,
  args: {
    ctx: L1SubmitContext;
    entry: ManifestPortal;
    kind: SeededDepositKind;
    executorCall: ReturnType<typeof buildPlainExecutorCall>;
    call: (data: Hex) => Promise<void>;
  },
): RefundCase {
  const { ctx, entry, kind, executorCall } = args;
  let build: (() => Promise<Hex>) | undefined;
  return {
    kind: kind === 'frozen-deposit' ? 'frozen_deposit' : 'unprocessed_deposit',
    async find() {
      const deposit = findDeposit(shared.config.account, entry.portal, kind);
      if (!deposit) {
        throw new ProbeSkipped(`The probe account has no seeded ${kind} for portal ${entry.portal}`);
      }
      const { masterNullifierHidingSecretKey } = await deriveKeys(shared.account.secret);
      const candidate: DepositRefundCandidate = {
        messageKey: Fr.fromHexString(deposit.messageKey),
        messageLeafIndex: BigInt(deposit.messageLeafIndex),
        sharedSecretSalt: Fr.fromHexString(deposit.sharedSecretSalt),
        amount: BigInt(deposit.amount),
        recipient: await CompleteAddress.fromSecretKeyAndInstance(shared.account.secret, shared.account.instance),
        recipientMasterNullifierHidingKey: masterNullifierHidingSecretKey,
      };
      const { kind: actual } = await classifyDepositRefund(ctx.portal, ctx.chain, candidate);
      if (actual !== kind) {
        throw new ProbeSkipped(`The seeded ${kind} at leaf ${deposit.messageLeafIndex} is now ${actual}`);
      }
      const refund = {
        executorCall,
        amount: candidate.amount,
        sharedSecretSalt: candidate.sharedSecretSalt,
        l2Recipient: shared.account.account,
        l2RecipientMasterNullifierHidingKey: masterNullifierHidingSecretKey,
        messageLeafIndex: candidate.messageLeafIndex,
      };
      build = () =>
        kind === 'frozen-deposit'
          ? buildRefundFrozenDepositCalldata(ctx, { ...refund, messageKey: candidate.messageKey })
          : buildRefundUnprocessedDepositCalldata(ctx, refund);
    },
    build: () => build!(),
    call: args.call,
  };
}

function connectNode(shared: Shared, rollupVersion: string) {
  let connection = shared.nodes.get(rollupVersion);
  if (!connection) {
    connection = (async () => {
      const url = await readNodeUrl(shared.config.deployParameterPrefix, rollupVersion);
      const node = withResilientReads(createNodeClient({ url, apiKey: shared.config.aztecNodeApiKey }));
      const { rollupVersion: actual } = await node.getNodeInfo();
      if (String(actual) !== rollupVersion) {
        throw new Error(`The Aztec node ${url} serves rollup ${actual}, not ${rollupVersion}`);
      }
      const wallet = await PasskeyTestEmbeddedWallet.create(node, { ephemeral: true, pxe: { proverEnabled: false } });
      await wallet.createPasskeyTestAccount(shared.account.secret, shared.account.salt);
      const { sender } = shared.config.account;
      if (sender) {
        await wallet.registerSender(AztecAddress.fromStringUnsafe(sender), 'note-sender');
      }
      return { node, wallet };
    })();
    shared.nodes.set(rollupVersion, connection);
  }
  return connection;
}

async function readNodeUrl(prefix: string, rollupVersion: string): Promise<string> {
  const name = `${prefix}/l2/${rollupVersion}/L2_AZTEC_NODE_URL`;
  const value = (await new SSMClient({}).send(new GetParameterCommand({ Name: name }))).Parameter?.Value;
  if (!value) {
    throw new Error(`The parameter ${name} has no value`);
  }
  return value;
}

const TEE_SIGN_STEPS: Record<string, string> = {
  signFrozenNotesRefundFinalization: 'frozen_notes.tee_sign',
  signFrozenDepositRefundFinalization: 'frozen_deposit.tee_sign',
  signUnprocessedDepositRefundFinalization: 'unprocessed_deposit.tee_sign',
};

/** Times each refund signature of the TEE as its own step. */
function timedSigner(signer: RegisteredTeeSigner, step: StepFn): RegisteredTeeSigner {
  return new Proxy(signer, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop);
      if (typeof value !== 'function') {
        return value;
      }
      const name = typeof prop === 'string' ? TEE_SIGN_STEPS[prop] : undefined;
      const method = value.bind(target) as (...args: unknown[]) => Promise<unknown>;
      return name ? (...args: unknown[]) => step(name, () => method(...args)) : method;
    },
  });
}
