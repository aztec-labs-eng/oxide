// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IMakerPsm} from "@periphery/interfaces/IMakerPsm.sol";

contract MockMakerPsm is IMakerPsm {
  using SafeERC20 for IERC20;

  IERC20 internal $dai;
  IERC20 internal $gem;
  uint256 internal $to18ConversionFactor;
  uint256 internal $tout;

  uint256 public callCount;
  address public lastUsr;
  uint256 public lastGemAmt;

  constructor(address _dai, address _gem, uint8 _gemDecimals) {
    $dai = IERC20(_dai);
    $gem = IERC20(_gem);
    $to18ConversionFactor = 10 ** (18 - _gemDecimals);
  }

  function setTout(uint256 _tout) external {
    $tout = _tout;
  }

  function gem() external view returns (address) {
    return address($gem);
  }

  function tout() external view returns (uint256) {
    return $tout;
  }

  function to18ConversionFactor() external view returns (uint256) {
    return $to18ConversionFactor;
  }

  function buyGem(address _usr, uint256 _gemAmt) external returns (uint256 daiInWad) {
    callCount++;
    lastUsr = _usr;
    lastGemAmt = _gemAmt;
    daiInWad = _gemAmt * $to18ConversionFactor;
    if ($tout > 0) {
      daiInWad += (daiInWad * $tout) / 1e18;
    }
    $dai.safeTransferFrom(msg.sender, address(this), daiInWad);
    $gem.safeTransfer(_usr, _gemAmt);
  }
}
