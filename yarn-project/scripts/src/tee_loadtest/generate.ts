import { Fr } from '@aztec-labs/aztec.js/fields';
import { MAX_L2_TO_L1_MSGS_PER_TX, MAX_NOTE_HASHES_PER_TX } from '@aztec-labs/constants';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { EthAddress } from '@aztec-labs/stdlib/block';
import { BlockHeader } from '@aztec-labs/stdlib/tx';

import { requireDeploymentEnv } from '@oxide/deploy-lib/deployment_env.js';
import { encodeRequest } from '@oxide/oxide-lib/codec.js';
import { MAX_MESSAGE_SIZE } from '@oxide/oxide-lib/framing.js';

import { parseArgs } from 'node:util';

import {
  HISTORY_KIND_FOR_CLASS,
  type HistoryFile,
  type Manifest,
  type OpClass,
  type Variant,
  writeCorpus,
} from './corpus.js';
import { INPUT_UNIT_AMOUNT, buildDepositHistory, buildSpendHistory, globalsFrom } from './history.js';
import { assembleRequest } from './operation.js';
import { hydratePortalEnvFromAws, portalDomainFromEnv } from './portal_domain.js';

/**
 * Fabricates a load-test corpus: K histories (the expensive, shareable part: blob fields, trees, signatures) times
 * M variants each (the cheap per-request part: which notes/deposits to use plus fresh randomness). Requests are
 * assembled and HPKE-sealed at fire time by `tee-loadtest:run`.
 *
 * Portal context comes from PORTAL_ADDRESS / L1_CHAIN_ID / L2_TOKEN_ADDRESS / ROLLUP_VERSION / TEE_REGISTRY_ADDRESS.
 * Enclaves sign whatever context a request names, so point these at the portal the corpus is meant for.
 */
async function main() {
  const { values } = parseArgs({
    options: {
      class: { type: 'string', default: 'spend' },
      out: { type: 'string' },
      histories: { type: 'string', default: '4' },
      variants: { type: 'string', default: '64' },
      spends: { type: 'string', default: '1' },
      'blob-fields': { type: 'string', default: '4096' },
      'notes-per-tx': { type: 'string', default: '64' },
      'creation-txs': { type: 'string', default: '2' },
      deposits: { type: 'string', default: '4' },
      pool: { type: 'string', default: '64' },
      'out-notes': { type: 'string' },
      'out-withdrawals': { type: 'string' },
      'creation-withdrawals': { type: 'string', default: '1' },
      'deployment-env': { type: 'string' },
      version: { type: 'string' },
    },
  });
  const opClass = values.class as OpClass;
  if (!values.out || (values['deployment-env'] !== undefined) !== (values.version !== undefined)) {
    throw new Error(
      'Usage: tee-loadtest:generate --out <dir> --class <spend|deposit|noop|frozen-notes-refund|frozen-deposit-refund|' +
        'unprocessed-deposit-refund|withdrawal-finalization> [--histories K] [--variants M] ' +
        '[--spends S] [--blob-fields F] [--notes-per-tx N] [--creation-txs T] [--deposits D] [--pool P] ' +
        '[--out-notes N] [--out-withdrawals W] [--creation-withdrawals W] ' +
        '[--deployment-env dev|staging|prod --version vN]',
    );
  }
  if (values['deployment-env']) {
    await hydratePortalEnvFromAws(requireDeploymentEnv(values['deployment-env']), values.version!);
  }
  const numHistories = opClass === 'noop' ? 1 : parseInt(values.histories, 10);
  const variantsPerHistory = parseInt(values.variants, 10);
  const spends = parseInt(values.spends, 10);
  const blobFields = parseInt(values['blob-fields'], 10);
  const notesPerTx = parseInt(values['notes-per-tx'], 10);
  const creationTxs = parseInt(values['creation-txs'], 10);
  const deposits = parseInt(values.deposits, 10);
  const pool = parseInt(values.pool, 10);
  // Outputs default to a single created note; `deposit-withdraw` keeps its withdrawal unless overridden.
  const historyKind = HISTORY_KIND_FOR_CLASS[opClass];
  if (!historyKind) {
    throw new Error(`unknown op class ${opClass}`);
  }
  const creationWithdrawals =
    opClass === 'withdrawal-finalization' ? Math.max(1, parseInt(values['creation-withdrawals'], 10)) : 0;
  // Only signTokenOperation classes have outputs; refunds pay out on L1 and have none.
  const hasOutputs = opClass === 'spend' || opClass === 'deposit';
  const outNotes = !hasOutputs ? 0 : values['out-notes'] !== undefined ? parseInt(values['out-notes'], 10) : 1;
  const outWithdrawals =
    !hasOutputs || values['out-withdrawals'] === undefined ? 0 : parseInt(values['out-withdrawals'], 10);
  if (outNotes > MAX_NOTE_HASHES_PER_TX || outWithdrawals > MAX_L2_TO_L1_MSGS_PER_TX) {
    throw new Error(
      `outputs exceed protocol limits: notes ${outNotes} > ${MAX_NOTE_HASHES_PER_TX} or ` +
        `withdrawals ${outWithdrawals} > ${MAX_L2_TO_L1_MSGS_PER_TX}`,
    );
  }
  if (hasOutputs && outNotes + outWithdrawals === 0) {
    throw new Error('need at least one output (--out-notes / --out-withdrawals) to absorb the operation value');
  }

  const { portalDomain, usedDefaults } = portalDomainFromEnv();
  if (usedDefaults) {
    console.warn(
      'WARNING: portal domain env vars missing; using local-dev defaults. Enclaves sign whatever portal link a ' +
        'request names, so replaying this corpus against a real fleet still spends its signature budget.',
    );
  }

  const histories: HistoryFile[] = [];
  const variants: Variant[][] = [];
  // How many inputs a request references: spends, deposits, refunded notes, or a single item to finalize.
  const indexesPerRequest =
    opClass === 'spend' || opClass === 'frozen-notes-refund'
      ? spends
      : opClass === 'deposit'
        ? deposits
        : historyKind === 'noop'
          ? 0
          : 1;
  for (let i = 0; i < numHistories; i++) {
    const t0 = performance.now();
    switch (historyKind) {
      case 'spend':
        histories.push({
          kind: opClass as 'spend' | 'frozen-notes-refund' | 'withdrawal-finalization',
          ...(await buildSpendHistory({
            portalDomain,
            creationTxs,
            notesPerTx,
            targetBlobFields: blobFields,
            withdrawalsInCreationTx: creationWithdrawals,
          })),
        });
        break;
      case 'deposit':
        histories.push({
          kind: opClass as 'deposit' | 'frozen-deposit-refund' | 'unprocessed-deposit-refund',
          ...(await buildDepositHistory({ portalDomain, numDeposits: pool, amount: INPUT_UNIT_AMOUNT })),
        });
        break;
      case 'noop':
        histories.push({
          kind: 'noop',
          portalDomain,
          anchorBlockHeader: BlockHeader.empty({ globalVariables: globalsFrom(portalDomain, 0) }),
        });
        break;
    }
    variants.push(
      await Promise.all(
        Array.from({ length: variantsPerHistory }, async (_, v) => ({
          indexes: Array.from({ length: indexesPerRequest }, (_, k) => v * indexesPerRequest + k),
          noteRandomness: Array.from({ length: outNotes }, () => Fr.random()),
          withdrawalRandomness: Array.from({ length: outWithdrawals }, () => Fr.random()),
          l2Owner: await AztecAddress.random(),
          l1Recipient: EthAddress.random(),
          refundExecutor: EthAddress.random(),
        })),
      ),
    );
    console.log(`history ${i + 1}/${numHistories} fabricated in ${(performance.now() - t0).toFixed(0)}ms`);
  }

  const sample = await assembleRequest(histories[0], variants[0][0]);
  const sampleInner = encodeRequest(sample.method, sample.params as never);
  // HPKE adds the 65-byte KEM encapsulation + 16-byte AEAD tag; base64 in the outer envelope adds ~4/3.
  const approxRequestBytes = Math.ceil(((sampleInner.length + 65 + 16) * 4) / 3) + 64;
  if (approxRequestBytes > 0.9 * MAX_MESSAGE_SIZE) {
    console.warn(`WARNING: approx request size ${approxRequestBytes}B is close to the ${MAX_MESSAGE_SIZE}B frame cap`);
  }

  const manifest: Manifest = {
    opClass,
    histories: numHistories,
    variantsPerHistory,
    portalDomain: {
      l1Portal: portalDomain.l1Portal.toString(),
      l1ChainId: portalDomain.l1ChainId.toString(),
      l2Portal: portalDomain.l2Token.toString(),
      rollupVersion: portalDomain.rollupVersion.toString(),
      teeRegistry: portalDomain.teeRegistry.toString(),
    },
    params: {
      spends,
      blobFields,
      notesPerTx,
      creationTxs,
      deposits,
      pool,
      outNotes,
      outWithdrawals,
      creationWithdrawals,
    },
    approxRequestBytes,
  };
  writeCorpus(values.out, manifest, histories, variants);
  console.log(
    `corpus written to ${values.out}: ${numHistories} histories x ${variantsPerHistory} variants ` +
      `(~${(approxRequestBytes / 1024).toFixed(0)}KB per request)`,
  );
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
