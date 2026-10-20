// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

library StakeErrors {
  error StakeEscrow__UnknownRoute(uint8 route);
  error StakeEscrow__ZeroStakeRoute();
  error StakeEscrow__PortalUnderlyingMismatch();
  error StakeEscrow__BuySwapperMismatch();
  error StakeEscrow__SellSwapperMismatch();
  error StakeEscrow__InvalidFinishSettings();
  error StakeEscrow__NothingToMove();
  error StakeEscrow__InsufficientSharesOut(uint256 shares, uint256 minOut);
  error StakeEscrow__InsufficientDaiOut(uint256 daiAmount, uint256 minOut);

  error StakeEscrowFactory__RouteNeedsUserOp(uint8 route);
  error StakeEscrowFactory__RouteTakesNoUserOp(uint8 route);
  error StakeEscrowFactory__NotAFinishRoute(uint8 route);
  error StakeEscrowFactory__WrongAccount(address sender, address receiver);
  error StakeEscrowFactory__LegInProgress();
  error StakeEscrowFactory__NotCurrentLeg(address escrow, address caller);
  error StakeEscrowFactory__LegNotConfirmed(address escrow);

  error FixedRateSwapper__TestnetOnly();
  error FixedRateSwapper__InsufficientOutput(uint256 amountOut, uint256 minAmountOut);

  error FixedRatePriceOracle__TestnetOnly();

  error RollupPriceOracle__ZeroAddress();
  error RollupPriceOracle__FeedDecimals(uint8 decimals);
  error RollupPriceOracle__BadAnswer(int256 answer);
  error RollupPriceOracle__StaleFeed(uint256 updatedAt);

  error OracleRateSwapper__TestnetOnly();
  error OracleRateSwapper__InsufficientOutput(uint256 amountOut, uint256 minAmountOut);
}
