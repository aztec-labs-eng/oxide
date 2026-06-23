// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IDepositFeeStore} from "./interfaces/IDepositFeeStore.sol";

/// @notice Resolver-owned per-token deposit fee policy for SIPA sweeps.
contract DepositFeeStore is Ownable, IDepositFeeStore {
  /// @notice Per-token sender-funded fee paid to the relayer that sweeps a SIPA.
  mapping(IERC20 token => uint256 fee) public $depositFee;

  /// @notice Emitted when the resolver updates a token's deposit fee.
  event DepositFeeSet(address indexed token, uint256 fee);

  constructor(address _owner) Ownable(_owner) {}

  /// @inheritdoc IDepositFeeStore
  function depositFee(IERC20 _token) external view override returns (uint256) {
    return $depositFee[_token];
  }

  /// @notice Set the per-token deposit fee. Resolver-owner only.
  function setDepositFee(IERC20 _token, uint256 _fee) external onlyOwner {
    $depositFee[_token] = _fee;
    emit DepositFeeSet(address(_token), _fee);
  }
}
