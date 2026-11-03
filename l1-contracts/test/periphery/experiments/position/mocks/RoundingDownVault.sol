// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {ERC20} from "@oz/token/ERC20/ERC20.sol";
import {ERC4626} from "@oz/token/ERC20/extensions/ERC4626.sol";

contract RoundingDownVault is ERC4626 {
  constructor(IERC20 _asset) ERC20("Rounding Down Vault", "rdVAULT") ERC4626(_asset) {}

  function maxRedeem(address _owner) public view override returns (uint256) {
    uint256 owned = balanceOf(_owner);
    return owned == 0 ? 0 : owned - 1;
  }

  function redeem(uint256 _shares, address _receiver, address _owner) public override returns (uint256 assets) {
    require(_shares <= balanceOf(_owner), ERC4626ExceededMaxRedeem(_owner, _shares, balanceOf(_owner)));
    assets = previewRedeem(_shares);
    _withdraw(_msgSender(), _receiver, _owner, assets, _shares);
  }
}
