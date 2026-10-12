// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

library StakeErrors {
  error StakeEscrow__UnknownRoute(uint8 route);
  error StakeEscrow__ZeroStakeRoute();
  error StakeEscrow__PortalUnderlyingMismatch();
  error StakeEscrow__BuySwapperMismatch();
  error StakeEscrow__SellSwapperMismatch();
  error StakeEscrow__NothingToMove();
  error StakeEscrow__InsufficientSharesOut(uint256 shares, uint256 minOut);
  error StakeEscrow__InsufficientDaiOut(uint256 daiAmount, uint256 minOut);

  error FixedRateSwapper__TestnetOnly();
  error FixedRateSwapper__InsufficientOutput(uint256 amountOut, uint256 minAmountOut);
}
