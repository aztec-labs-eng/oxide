import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Logger } from '@aztec-labs/foundation/log';

import { depositPayoutTokenFor, depositTokensFor } from '@oxide/l1-contracts';
import { addressKey } from '@oxide/watcher-lib/address-key';

import { type PublicClient, erc20Abi } from 'viem';

/** What an L1-operations worker needs: whether it accepts a payout token. The answer can change while it runs. */
export interface PayoutTokenFilter {
  accepts(token: EthAddress): boolean;
}

type ReadOnlyClient = Pick<PublicClient, 'readContract'>;

export class PayoutTokenRegistry implements PayoutTokenFilter {
  /** The accepted tokens, by `addressKey`. */
  private readonly tokens = new Set<string>();
  /** True when the tokens are a configured list: `addDeployment` then adds no deployment tokens. */
  private ignoresDeploymentTokens = false;

  private constructor(
    private readonly client: ReadOnlyClient,
    private readonly chainId: bigint,
    private readonly log: Logger,
  ) {}

  /**
   * Creates the registry.
   * @param `configuredTokens` If given, it is the fixed set of payout tokens and no more tokens will be added. When
   * it is undefined, the registry starts empty and every deployment's token should be added with `addDeployment`.
   */
  static async create(
    client: ReadOnlyClient,
    configuredTokens: EthAddress[] | undefined,
    context: { chainId: bigint; log: Logger },
  ): Promise<PayoutTokenRegistry> {
    const registry = new PayoutTokenRegistry(client, context.chainId, context.log);
    if (configuredTokens) {
      if (configuredTokens.length === 0) {
        throw new Error('the configured payout tokens must contain at least one token');
      }
      await Promise.all(configuredTokens.map(token => assertPriceable(client, token)));
      configuredTokens.forEach(token => registry.tokens.add(addressKey(token)));
      registry.ignoresDeploymentTokens = true;
    }
    return registry;
  }

  /**
   * Registers a deployment's token and the tokens that its deposit sweeps pay out in. Throws when a new token is not
   * priceable. Does nothing when a configured list is given.
   */
  async addDeployment(deployment: { label: string; token: EthAddress }): Promise<void> {
    if (this.ignoresDeploymentTokens) {
      return;
    }

    const added = this.tokensOf(deployment.token).filter(token => !this.accepts(token));
    await Promise.all(
      added.map(token =>
        assertPriceable(this.client, token).catch((error: unknown) => {
          throw new Error(`deployment ${deployment.label}: ${error instanceof Error ? error.message : String(error)}`);
        }),
      ),
    );
    for (const token of added) {
      this.tokens.add(addressKey(token));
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
    return [...this.tokens];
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

/**
 * Each profit floor is `weiToUSD`, an 18-decimal USD amount. The relayer can price only an 18-decimal USD
 * stablecoin right now.
 * TODO: Price each payout token with its own price feed, from its deployment, instead of as 1 USD.
 */
async function assertPriceable(client: ReadOnlyClient, token: EthAddress): Promise<void> {
  const decimals = await client.readContract({ address: token.toString(), abi: erc20Abi, functionName: 'decimals' });
  if (decimals !== 18) {
    throw new Error(
      `payout token ${token.toString()} has ${decimals} decimals; the relayer prices payouts as 18-decimal USD`,
    );
  }
}
