import type { PublicClient } from 'viem';

export interface ScanLogsInWindowsOptions {
  address: Parameters<PublicClient['getContractEvents']>[0]['address'];
  abi: Parameters<PublicClient['getContractEvents']>[0]['abi'];
  eventName: Parameters<PublicClient['getContractEvents']>[0]['eventName'];
  args?: Parameters<PublicClient['getContractEvents']>[0]['args'];
  fromBlock: bigint;
  toBlock: bigint;
  /** Max blocks per `eth_getLogs` call. */
  window: bigint;
}

/**
 * Scans `getContractEvents` over `[fromBlock, toBlock]` in `window`-sized chunks, calling `onLogs` once per chunk in
 * ascending order. RPC providers cap the block range and/or response size of a single `eth_getLogs` call, so an
 * unwindowed scan over a wide range risks hitting those limits; the caller picks `window` to stay under them.
 */
export async function scanLogsInWindows<TLog>(
  client: PublicClient,
  options: ScanLogsInWindowsOptions,
  onLogs: (logs: TLog[], range: { fromBlock: bigint; toBlock: bigint }) => Promise<void> | void,
): Promise<void> {
  const { address, abi, eventName, args, fromBlock, toBlock, window } = options;
  for (let lo = fromBlock; lo <= toBlock; lo += window) {
    const hi = lo + window - 1n > toBlock ? toBlock : lo + window - 1n;
    const logs = (await client.getContractEvents({
      address,
      abi,
      eventName,
      args,
      fromBlock: lo,
      toBlock: hi,
    } as Parameters<PublicClient['getContractEvents']>[0])) as TLog[];
    await onLogs(logs, { fromBlock: lo, toBlock: hi });
  }
}
