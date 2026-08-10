// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {PathKey} from "./uniswap/V4Types.sol";

/// @notice Accumulates FPC funding fees (portal token) skimmed by the OxidePortal and converts them, permissionlessly,
///         into Fee Juice for the L2 FPC. See engineering-design-docs/fpc_funding.md.
interface IFPCFunder {
  struct SwapArgs {
    /// Multi-hop route from the portal token to AZTEC. Hops only; the input currency is always the portal token.
    PathKey[] path;
    /// Overall output floor for the swap, in AZTEC. Must be at least the on-chain floor derived from
    /// `$minAztecPerBold` when that rate is configured.
    uint128 amountOutMinimum;
    /// Fail-fast floor for the caller: revert before any expensive work when the bounty is below this.
    uint256 minBounty;
  }

  event SwapAndDeposit(
    address indexed caller, uint256 bounty, uint256 swappedIn, uint256 aztecOut, uint256 messageIndex
  );
  event MinAztecPerBoldSet(uint256 rate);

  /// @notice Current bounty in portal-token terms for a call that lands now.
  function getBounty() external view returns (uint256);

  /// @notice Current bounty percentage in bps: a pure function of time since the last successful call.
  function currentBountyBps() external view returns (uint256);

  /// @notice Pay the bounty to the caller, swap the remaining balance to AZTEC, and deposit it to the L2 FPC
  ///         through the Fee Juice Portal.
  function swapToFeeJuiceAndDeposit(SwapArgs calldata _args) external returns (uint256 bounty, uint256 aztecOut);

  /// @notice Owner-set slippage anchor: minimum AZTEC out per 1e18 portal-token in. Zero disables the floor.
  function setMinAztecPerBold(uint256 _rate) external;
}
