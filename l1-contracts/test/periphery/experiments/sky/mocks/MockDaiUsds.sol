// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {IDaiUsds} from "@periphery/experiments/sky/interfaces/IDaiUsds.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";

contract MockDaiUsds is IDaiUsds, Ownable {
  TestERC20 public immutable DAI;
  TestERC20 public immutable USDS;

  address public constant BURNED = address(0xdead);

  bool public broken;

  uint256 public vatDai;

  error MockDaiUsds__Paused();

  constructor(TestERC20 _dai, TestERC20 _usds, address _owner) Ownable(_owner) {
    DAI = _dai;
    USDS = _usds;
  }

  function setBroken(bool _broken) external onlyOwner {
    broken = _broken;
  }

  function daiToUsds(address _usr, uint256 _wad) external override(IDaiUsds) {
    _convert(DAI, USDS, _usr, _wad);
  }

  function usdsToDai(address _usr, uint256 _wad) external override(IDaiUsds) {
    _convert(USDS, DAI, _usr, _wad);
  }

  function _convert(TestERC20 _from, TestERC20 _to, address _usr, uint256 _wad) private {
    require(!broken, MockDaiUsds__Paused());
    _from.transferFrom(msg.sender, address(this), _wad);
    vatDai += _wad;
    _from.transfer(BURNED, _wad);
    vatDai -= _wad;
    _to.mint(_usr, _wad);
  }
}
