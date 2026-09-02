import type { Wallet } from '@aztec/aztec.js/wallet';
import type { TxProvingResult } from '@aztec/stdlib/tx';

import { PermanentError } from './errors.js';
import type { CollectedAccountingEffects } from './token_operations_collector.js';

/**
 * Binds the enclave-signed operation to the tx that actually gets broadcast.
 *
 * `submit` signs one simulation and then sends a separate tx: the wallet syncs and re-executes the
 * private calls before proving, so the real tx can spend a different set of notes. The published DA
 * still carries the first pass's required nullifiers, TEE notes and per-note signatures, which makes
 * the created notes unspendable forever. `BaseWallet.sendTx` proves the tx before it hands it to the
 * node, so this module checks the proved tx at that seam and fails closed on any mismatch.
 */

/** Describes the accounting effects as deterministic text, for comparison and for error messages. */
export function describeAccountingEffects(effects: CollectedAccountingEffects): string {
  const lines: string[] = [];
  // Order is the contract-walk order, which fixes the per-note signature capsule slots.
  for (const note of effects.nullifiedNotes) {
    lines.push(
      `spend ${note.amount.toString()} ${note.owner.toString()} ${note.randomness.toString()} ` +
        `${note.storageSlot.toString()} ${note.provenNoteHash.toString()}`,
    );
  }
  for (const note of effects.createdNotes) {
    lines.push(`create ${note.amount.toString()} ${note.owner.toString()} ${note.randomness.toString()}`);
  }
  for (const note of effects.squashedTransientNotes) {
    lines.push(`squashed ${note.amount.toString()} ${note.owner.toString()} ${note.randomness.toString()}`);
  }
  for (const withdrawal of effects.withdrawals) {
    lines.push(
      `withdraw ${withdrawal.l1Recipient.toString()} ${withdrawal.amount} ${withdrawal.processorTip} ` +
        `${withdrawal.proverTip} ${withdrawal.randomness.toString()}`,
    );
  }
  for (const deposit of effects.deposits) {
    lines.push(
      `deposit ${deposit.recipient.toString()} ${deposit.amount} ${deposit.sharedSecretSalt.toString()} ` +
        `${deposit.inboxIndex} ${deposit.messageHash.toString()}`,
    );
  }
  return lines.join('\n');
}

type ProveTx = (...args: unknown[]) => Promise<TxProvingResult>;

/** Wraps the PXE so `proveTx` runs `inspect` on the proved tx before the wallet can broadcast it. */
function wrapPxe(pxe: object, inspect: (provenTx: TxProvingResult) => void): object {
  return new Proxy(pxe, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop === 'proveTx' && typeof value === 'function') {
        return async (...args: unknown[]) => {
          const provenTx = await (value as ProveTx).apply(target, args);
          inspect(provenTx);
          return provenTx;
        };
      }
      // The PXE holds JS-private (`#`) fields, so its methods must run against the real receiver.
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/**
 * Returns a wallet that runs `inspect` on every tx it proves, before it broadcasts.
 *
 * Throwing from `inspect` aborts the send: `BaseWallet.sendTx` proves, then converts and broadcasts,
 * so nothing reaches the node. The proof is immutable once made, which is why this check has no race
 * — it reads the exact artifact that goes out, not a re-simulation that stands in for it.
 *
 * Throws if the wallet keeps no `pxe`, rather than sending an unchecked tx.
 */
export function withProvenTxGuard(wallet: Wallet, inspect: (provenTx: TxProvingResult) => void): Wallet {
  const pxe = (wallet as unknown as { pxe?: object }).pxe;
  if (!pxe) {
    throw new PermanentError(
      'withProvenTxGuard: wallet exposes no pxe, so the proved tx cannot be checked before broadcast',
    );
  }
  const wrappedPxe = wrapPxe(pxe, inspect);
  return new Proxy(wallet, {
    // Methods keep the proxy as their receiver, so their own `this.pxe` resolves to the wrapper.
    get(target, prop) {
      return prop === 'pxe' ? wrappedPxe : Reflect.get(target, prop, target);
    },
  }) as Wallet;
}
