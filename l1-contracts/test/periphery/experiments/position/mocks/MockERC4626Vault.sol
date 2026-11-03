// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {ERC20} from "@oz/token/ERC20/ERC20.sol";
import {ERC4626} from "@oz/token/ERC20/extensions/ERC4626.sol";
import {Ownable} from "@oz/access/Ownable.sol";
import {Math} from "@oz/utils/math/Math.sol";

contract MockERC4626Vault is ERC4626, Ownable {
  uint256 public liquidity = type(uint256).max;

  constructor(IERC20 _asset, address _owner) ERC20("Mock Vault", "mVAULT") ERC4626(_asset) Ownable(_owner) {}

  function setLiquidity(uint256 _assets) external onlyOwner {
    liquidity = _assets;
  }

  function maxWithdraw(address _owner) public view override returns (uint256) {
    return Math.min(super.maxWithdraw(_owner), liquidity);
  }

  function maxRedeem(address _owner) public view override returns (uint256) {
    uint256 owned = super.maxRedeem(_owner);
    if (liquidity == type(uint256).max) {
      return owned;
    }
    return Math.min(owned, _convertToShares(liquidity, Math.Rounding.Floor));
  }

  function _withdraw(address _caller, address _receiver, address _owner, uint256 _assets, uint256 _shares)
    internal
    override
  {
    if (liquidity != type(uint256).max) {
      liquidity -= _assets;
    }
    super._withdraw(_caller, _receiver, _owner, _assets, _shares);
  }
}
