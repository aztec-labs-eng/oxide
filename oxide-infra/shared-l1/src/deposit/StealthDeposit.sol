// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IDepositPool} from "./IDepositPool.sol";

contract StealthDeposit {
  bytes32 public immutable recipientHash;
  address public immutable recoveryAddress;
  uint32 public immutable rollupVersion;
  IDepositPool public immutable depositPool;
  address public immutable subsidyManager;
  // mapping(bytes32 => bool) usedNonces;

  constructor(
    bytes32 _recipientHash,
    address _recoveryAddress,
    uint32 _rollupVersion,
    address _depositPool,
    address _subsidyManager
  ) {
    recipientHash = _recipientHash;
    rollupVersion = _rollupVersion;
    recoveryAddress = _recoveryAddress;
    depositPool = IDepositPool(_depositPool);
    subsidyManager = _subsidyManager;
  }

  function sweep(address token, address relayer) public {
    token;
    relayer;
    // uint256 balance = ERC20(token).balanceOf(this);
    // assert(balance > 0);

    // assert(depositPool.rollupVersion() == rollupVersion);

    // depositPool.tippedDeposit(token, relayer, balance, recipientHash, subsidyManager);
  }

  function recover(bytes calldata signature, address target, address token, bytes32 nonce) public {
    signature;
    target;
    token;
    nonce;
    // uint256 balance = ERC20(token).balanceOf(this);
    // assert(balance > 0);
    // assert(!usedNonces[nonce]);

    // assert(
    //     this.recoveryAddress ==
    //         recover_signer(signature, target, token, nonce)
    // );
    // usedNonces[nonce] = true;

    // token.transfer(target, balance);
  }
}
