import { parseAbi } from 'viem';

/**
 * `execute` of the `OperationExecutor` that deployments had before it took `gasToCover` and `tokenWeiPerEth`. It checks
 * only `minPayout`. Use it for those deployments, since the generated ABI no longer encodes their call.
 */
export const LegacyOperationExecutorAbi = parseAbi([
  'function execute(address target, bytes data, address payoutToken, uint256 minPayout) returns (uint256 payout)',
]);
