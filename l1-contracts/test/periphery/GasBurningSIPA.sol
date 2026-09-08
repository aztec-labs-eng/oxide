// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @dev A "SIPA" whose sweep does nothing but burn a fixed amount of gas, so a test can price padding on its own.
///      The burn is measured from `gasleft()` at entry, so the same instance burns the same amount however much gas
///      the call was given — which is what lets a test hold everything but the padding constant.
contract GasBurningSIPA {
  address internal immutable POOL;
  uint256 internal immutable FEE;
  uint256 internal immutable BURN;

  constructor(address _pool, uint256 _fee, uint256 _burn) {
    POOL = _pool;
    FEE = _fee;
    BURN = _burn;
  }

  function depositPool() external view returns (address) {
    return POOL;
  }

  function depositFee() external view returns (uint256) {
    return FEE;
  }

  function sweep(address, address, bytes calldata, bytes calldata) external view {
    require(gasleft() > BURN + 5000, "not enough gas to burn");
    uint256 stop = gasleft() - BURN;
    while (gasleft() > stop) {}
  }
}
