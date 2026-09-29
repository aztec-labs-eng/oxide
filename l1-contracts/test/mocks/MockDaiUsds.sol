// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {DAI, USDS} from "@periphery/ThreePoolLib.sol";
import {IDaiUsds} from "@periphery/interfaces/IDaiUsds.sol";
import {MintableToken} from "@test/mocks/MintableToken.sol";

contract MockDaiUsds is IDaiUsds {
  uint256 public callCount;
  address public lastUsr;
  uint256 public lastWad;

  function usdsToDai(address _usr, uint256 _wad) external {
    callCount++;
    lastUsr = _usr;
    lastWad = _wad;
    USDS.transferFrom(msg.sender, address(this), _wad);
    MintableToken(address(DAI)).mint(_usr, _wad);
  }
}
