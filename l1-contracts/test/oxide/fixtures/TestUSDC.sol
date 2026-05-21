// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {ERC20} from "@oz/token/ERC20/ERC20.sol";

/// @notice A 6-decimal ERC20 used as the bridge's underlying L1 asset on dev/testnet, modelling a
///         USDC-style stablecoin. Interface-compatible with the upstream Aztec TestERC20 mock
///         (constructor `(name, symbol, owner)`, owner-gated `mint`, opt-in `setFreeForAll`) so it
///         is a drop-in replacement for it; the only divergence is `decimals()` returning 6 instead
///         of the ERC20 default of 18.
contract TestUSDC is ERC20, Ownable {
  bool public freeForAll;

  modifier ownerOrFreeForAll() {
    if (!freeForAll && owner() != _msgSender()) {
      revert OwnableUnauthorizedAccount(_msgSender());
    }
    _;
  }

  constructor(string memory _name, string memory _symbol, address _owner) ERC20(_name, _symbol) Ownable(_owner) {}

  /// @notice USDC-style 6 decimals, overriding the ERC20 default of 18.
  function decimals() public pure override returns (uint8) {
    return 6;
  }

  function mint(address _to, uint256 _amount) external ownerOrFreeForAll {
    _mint(_to, _amount);
  }

  function setFreeForAll(bool _freeForAll) external onlyOwner {
    freeForAll = _freeForAll;
  }
}
