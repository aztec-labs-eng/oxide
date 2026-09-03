// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @notice UniversalRouter stand-in for the swap-on-withdraw tests. The existing `test/fixtures/MockSwapRouter.sol`
///         is FPC-funder-coupled (reads `FEE_ASSET()` off its caller) and not reusable here.
contract MockUniversalRouter {
  /// @dev Asserted as a literal on purpose — an independent check of the `Commands` constant the escrow encodes.
  uint8 internal constant UNWRAP_WETH_COMMAND = 0x0c;

  /// @notice Output token units paid per 1e18 input units.
  mapping(address tokenOut => uint256 outPerInputWad) public rate;

  uint256 public callCount;
  bytes public lastCommands;
  bytes[] internal $lastInputs;

  receive() external payable {}

  function setRate(address _tokenOut, uint256 _outPerInputWad) external {
    rate[_tokenOut] = _outPerInputWad;
  }

  function inputAt(uint256 _i) external view returns (bytes memory) {
    return $lastInputs[_i];
  }

  function inputCount() external view returns (uint256) {
    return $lastInputs.length;
  }

  function execute(bytes calldata _commands, bytes[] calldata _inputs, uint256) external payable {
    callCount++;
    lastCommands = _commands;
    delete $lastInputs;
    for (uint256 i = 0; i < _inputs.length; i++) {
      $lastInputs.push(_inputs[i]);
    }

    (address recipient, uint256 amountIn, uint256 amountOutMinimum, bytes memory path,) =
      abi.decode(_inputs[0], (address, uint256, uint256, bytes, bool));
    uint256 amountOut = (amountIn * rate[_lastPathToken(path)]) / 1e18;
    // Enforced like the real router's `V3TooLittleReceived`, so the escrow's minOuts are exercised.
    require(amountOut >= amountOutMinimum, "MockUniversalRouter: too little received");

    if (_hasUnwrapWeth(_commands)) {
      (address ethRecipient, uint256 amountMinimum) = abi.decode(_inputs[1], (address, uint256));
      require(amountOut >= amountMinimum, "MockUniversalRouter: insufficient ETH");
      (bool success,) = ethRecipient.call{value: amountOut}("");
      require(success, "MockUniversalRouter: ETH send failed");
    } else {
      IERC20(_lastPathToken(path)).transfer(recipient, amountOut);
    }
  }

  function _hasUnwrapWeth(bytes calldata _commands) private pure returns (bool) {
    for (uint256 i = 0; i < _commands.length; i++) {
      if (uint8(_commands[i]) == UNWRAP_WETH_COMMAND) {
        return true;
      }
    }
    return false;
  }

  /// @dev The last 20 bytes of a v3 path are the output token.
  function _lastPathToken(bytes memory _path) private pure returns (address token) {
    uint256 length = _path.length;
    require(length >= 20, "MockUniversalRouter: path too short");
    assembly ("memory-safe") {
      token := shr(96, mload(add(add(_path, 0x20), sub(length, 20))))
    }
  }
}
