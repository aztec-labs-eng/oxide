// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Errors} from "@periphery/Errors.sol";
import {OxideAccount} from "./OxideAccount.sol";
import {IOxideAccountFactory} from "./interfaces/IOxideAccountFactory.sol";

/// @title OxideAccountFactory
/// @notice Deploys the ERC-4337 account belonging to a bootstrap key. Each account address is fixed by its
///         bootstrap key alone, so it can be handed out before the account exists on chain.
/// @dev Accounts are ERC-1167 clones of one `OxideAccount` implementation deployed here at construction, with the
///      bootstrap address appended to the clone bytecode as an immutable arg and a CREATE2 salt of zero.
contract OxideAccountFactory is IOxideAccountFactory {
  /// @notice The `OxideAccount` every account clones.
  address public immutable implementation;

  event AccountDeployed(address indexed bootstrap, address account);

  constructor() {
    implementation = address(new OxideAccount());
  }

  /// @inheritdoc IOxideAccountFactory
  /// @dev Idempotent by the ERC-4337 factory convention: bundlers call this during simulation and estimation for
  ///      accounts that already exist and must get the address back rather than a revert.
  function deploy(address bootstrap) external override returns (address account) {
    if (bootstrap == address(0)) revert Errors.OxideAccountFactory__InvalidBootstrapOwner();
    account = predictAccountAddress(bootstrap);
    if (account.code.length > 0) {
      return account;
    }
    Clones.cloneDeterministicWithImmutableArgs(implementation, _args(bootstrap), bytes32(0));
    emit AccountDeployed(bootstrap, account);
  }

  /// @inheritdoc IOxideAccountFactory
  function predictAccountAddress(address bootstrap) public view override returns (address) {
    return Clones.predictDeterministicAddressWithImmutableArgs(implementation, _args(bootstrap), bytes32(0));
  }

  /// @dev The immutable-args blob appended to each clone's bytecode; `OxideAccount.bootstrapOwner` decodes it.
  function _args(address bootstrap) private pure returns (bytes memory) {
    return abi.encode(bootstrap);
  }
}
