import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Logger } from '@aztec-labs/foundation/log';

import { depositPayoutTokenFor, depositTokensFor, sweepTokensFor } from '@oxide/l1-contracts';
import { addressKey } from '@oxide/watcher-lib/address-key';

import { type TokenPriceSource, assertTokenPriced } from '../price_oracle/price_oracle.js';

/** What an L1-operations worker needs: whether it accepts a payout token. The answer can change while it runs. */
export interface PayoutTokenFilter {
  accepts(token: EthAddress): boolean;
}

type PayoutTokenPricer = Pick<TokenPriceSource, 'supports'>;

export class PayoutTokenRegistry implements PayoutTokenFilter {
  /** The accepted tokens, by `addressKey`, in the order that the registry accepted them. */
  private readonly tokens = new Map<string, EthAddress>();
  /** True when the tokens are a configured list: `addDeployment` then adds no deployment tokens. */
  private ignoresDeploymentTokens = false;
  /** The tokens that {@link addDeployment} skipped, by `addressKey`, so that each is warned about once. */
  private readonly skippedTokens = new Set<string>();

  private constructor(
    private readonly pricer: PayoutTokenPricer,
    private readonly chainId: bigint,
    private readonly log: Logger,
  ) {}

  /**
   * Creates the registry. It accepts only the tokens that `pricer` prices.
   * @param `configuredTokens` If given, it is the fixed set of payout tokens and no more tokens will be added. When
   * it is undefined, the registry starts empty and every deployment's token should be added with `addDeployment`.
   */
  static async create(
    pricer: PayoutTokenPricer,
    configuredTokens: EthAddress[] | undefined,
    context: { chainId: bigint; log: Logger },
  ): Promise<PayoutTokenRegistry> {
    const registry = new PayoutTokenRegistry(pricer, context.chainId, context.log);
    if (configuredTokens) {
      if (configuredTokens.length === 0) {
        throw new Error('the configured payout tokens must contain at least one token');
      }
      await Promise.all(configuredTokens.map(token => assertTokenPriced(pricer, token)));
      configuredTokens.forEach(token => registry.tokens.set(addressKey(token), token));
      registry.ignoresDeploymentTokens = true;
    }
    return registry;
  }

  /**
   * Registers a deployment's token and the tokens that its deposit sweeps pay out in. An unpriced token fails the pinned
   * deployment, and is skipped for any other. Does nothing when a configured list is given.
   */
  async addDeployment(deployment: { label: string; token: EthAddress; pinned: boolean }): Promise<void> {
    if (this.ignoresDeploymentTokens) {
      return;
    }

    const candidates = this.tokensOf(deployment.token).filter(token => !this.accepts(token));
    const supported = await Promise.all(candidates.map(token => this.pricer.supports(token))).catch(
      (error: unknown) => {
        throw new Error(`deployment ${deployment.label}: ${error instanceof Error ? error.message : String(error)}`);
      },
    );
    const unpriced = candidates.filter((_, index) => !supported[index]);
    if (deployment.pinned && unpriced.length > 0) {
      throw new Error(`deployment ${deployment.label}: token ${unpriced[0].toString()} has no price source`);
    }
    for (const token of unpriced.filter(token => !this.skippedTokens.has(addressKey(token)))) {
      this.skippedTokens.add(addressKey(token));
      this.log.warn(
        `skipping ${token.toString()} as a payout token from deployment ${deployment.label}: it has no price source`,
      );
    }
    for (const token of candidates.filter((_, index) => supported[index])) {
      this.tokens.set(addressKey(token), token);
      this.log.info(
        `accepting ${token.toString()} as a payout token for every worker, from deployment ${deployment.label}`,
      );
    }
  }

  accepts(token: EthAddress): boolean {
    return this.tokens.has(addressKey(token));
  }

  /** The accepted tokens as lowercase addresses. */
  list(): string[] {
    return [...this.tokens.keys()];
  }

  /**
   * The tokens of the `Balance` operations that every worker keeps and watches: each token whose sweep pays out in an
   * accepted token. It changes only when the accepted tokens change.
   */
  watchedTokens(): EthAddress[] {
    return sweepTokensFor(this.chainId, [...this.tokens.values()]);
  }

  /** A deployment's token and the tokens that its deposit sweeps pay out in. */
  private tokensOf(token: EthAddress): EthAddress[] {
    const sweeps = depositTokensFor(this.chainId, token).map(sent => depositPayoutTokenFor(this.chainId, sent));
    return unique([token, ...sweeps]);
  }
}

function unique(tokens: EthAddress[]): EthAddress[] {
  return tokens.filter((token, index) => tokens.findIndex(other => other.equals(token)) === index);
}
