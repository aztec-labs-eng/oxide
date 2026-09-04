// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {INameRegistry, DomainAuth} from "@periphery/interfaces/INameRegistry.sol";

/// @dev Name registry stand-in for suites that need only the pointers a SIPA reads: the deposit pool for a rollup
///      version, the fee store, and the registration controller.
contract MockNameRegistry is INameRegistry {
  address public override registrationController;
  address public override accountMetadataRegistry;
  address public override resolver;
  address public override domainOwner;
  address public override depositFeeStore;
  mapping(uint256 => address) public override depositPoolFor;

  mapping(bytes32 => address) public override ownerOf;
  mapping(address => bytes32) public override nameOf;

  function setDepositFeeStore(address feeStore) external {
    depositFeeStore = feeStore;
  }

  function setDepositPool(uint256 rollupVersion, address pool) external {
    depositPoolFor[rollupVersion] = pool;
  }

  function setRegistrationController(address controller) external {
    registrationController = controller;
  }

  function setResolver(address newResolver) external {
    resolver = newResolver;
  }

  function claimName(bytes32, address, DomainAuth calldata) external pure override {
    revert("MockNameRegistry: claimName unused");
  }

  function changeName(address, bytes32, DomainAuth calldata) external pure override {
    revert("MockNameRegistry: changeName unused");
  }
}
