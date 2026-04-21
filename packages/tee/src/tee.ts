import type { EthAddress } from "@aztec/foundation/eth-address";

import type { L1Client, L2Client } from "./clients.js";
import type { TeeConfig } from "./digest.js";
import {
  runAfternoon,
  type AfternoonInput,
  type AfternoonOutput,
} from "./phases/afternoon.js";
import {
  runBreakfast,
  type BreakfastInput,
  type BreakfastOutput,
} from "./phases/breakfast.js";
import {
  runEvening,
  type EveningInput,
  type EveningOutput,
  type TeeLogger,
  type TeeStrictness,
} from "./phases/evening.js";
import { LocalSigner } from "./signer.js";

// Chain-aware Phase 5 TEE facade. Each `breakfast`/`afternoon`/`evening`
// method is a thin delegation to a phase module under `./phases/`. Per-call
// inputs are user intent + private material; everything else (inbox leaf
// index, L2 block hash, outbox inclusion, finalized L1 block) is read off
// the injected clients.

export type TeeOpts = {
  signer: LocalSigner;
  l1Client: L1Client;
  l2Client: L2Client;
  config: TeeConfig;
  strictness?: TeeStrictness;
  // Called with a human-readable message when an evening check is
  // downgraded by `strictness`. Default no-op.
  logger?: TeeLogger;
};

const DEFAULT_STRICTNESS: Required<TeeStrictness> = {
  txNullifiersPresent: true,
  txNotesPresent: true,
};

export class TEE {
  private readonly strict: Required<TeeStrictness>;

  constructor(private readonly opts: TeeOpts) {
    this.strict = { ...DEFAULT_STRICTNESS, ...(opts.strictness ?? {}) };
  }

  get ethAddress(): EthAddress {
    return this.opts.signer.ethAddress;
  }

  get config(): TeeConfig {
    return this.opts.config;
  }

  get l1Client(): L1Client {
    return this.opts.l1Client;
  }

  get l2Client(): L2Client {
    return this.opts.l2Client;
  }

  get strictness(): Required<TeeStrictness> {
    return this.strict;
  }

  breakfast(input: BreakfastInput): Promise<BreakfastOutput> {
    return runBreakfast(this.opts, input);
  }

  afternoon(input: AfternoonInput): Promise<AfternoonOutput> {
    return runAfternoon(this.opts, input);
  }

  evening(input: EveningInput): Promise<EveningOutput> {
    const log: TeeLogger = (m) => this.opts.logger?.(m);
    return runEvening({ ...this.opts, strict: this.strict, log }, input);
  }

  static withRandomSigner(opts: Omit<TeeOpts, "signer">): TEE {
    return new TEE({ ...opts, signer: LocalSigner.random() });
  }
}

export type {
  AfternoonInput,
  AfternoonOutput,
  BreakfastInput,
  BreakfastOutput,
  EveningInput,
  EveningOutput,
  TeeLogger,
  TeeStrictness,
};
