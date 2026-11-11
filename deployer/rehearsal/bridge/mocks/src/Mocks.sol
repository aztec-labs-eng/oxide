// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

contract MockToken {
  mapping(address => mapping(address => uint256)) public allowance;

  function decimals() external pure returns (uint8) { return 18; }

  function approve(address spender, uint256 amount) external returns (bool) {
    allowance[msg.sender][spender] = amount;
    return true;
  }
}

contract MockFeed {
  function decimals() external pure returns (uint8) { return 8; }
}

contract MockTeeRegistry {}

contract MockRollup {
  address public getFeeAsset;
  address public getFeeAssetPortal;

  constructor(address feeAsset, address feeAssetPortal) {
    getFeeAsset = feeAsset;
    getFeeAssetPortal = feeAssetPortal;
  }
}

contract MockRegistry {
  address internal immutable ROLLUP;

  constructor(address rollup) { ROLLUP = rollup; }

  function getRollup(uint256) external view returns (address) { return ROLLUP; }
}

contract MockPortalFactory {
  address public TEE_REGISTRY;
  address public REGISTRY;
  uint256 public ROLLUP_VERSION;
  address public FROZEN_NOTES_REFUND_VERIFIER;
  address public FROZEN_DEPOSITS_REFUND_VERIFIER;
  address public UNPROCESSED_DEPOSIT_REFUND_VERIFIER;

  constructor(address teeRegistry, address registry, uint256 rollupVersion, address[3] memory verifiers) {
    TEE_REGISTRY = teeRegistry;
    REGISTRY = registry;
    ROLLUP_VERSION = rollupVersion;
    FROZEN_NOTES_REFUND_VERIFIER = verifiers[0];
    FROZEN_DEPOSITS_REFUND_VERIFIER = verifiers[1];
    UNPROCESSED_DEPOSIT_REFUND_VERIFIER = verifiers[2];
  }
}

contract MockPortal {
  address public UNDERLYING;
  address public REGISTRY;
  address public ROLLUP;
  address public INBOX;
  address public OUTBOX;
  uint256 public ROLLUP_VERSION;
  address public TEE_REGISTRY;
  address public FROZEN_NOTES_REFUND_VERIFIER;
  address public FROZEN_DEPOSITS_REFUND_VERIFIER;
  address public UNPROCESSED_DEPOSIT_REFUND_VERIFIER;
  bytes32 public L2_TOKEN;
  uint128 public TX_AMOUNT_CAP;
  uint256 public RATE;
  uint256 public GLOBAL_LIMIT;

  constructor(
    address[5] memory core,
    uint256 rollupVersion,
    address teeRegistry,
    address[3] memory verifiers,
    bytes32 l2Token,
    uint256[3] memory caps
  ) {
    UNDERLYING = core[0];
    REGISTRY = core[1];
    ROLLUP = core[2];
    INBOX = core[3];
    OUTBOX = core[4];
    ROLLUP_VERSION = rollupVersion;
    TEE_REGISTRY = teeRegistry;
    FROZEN_NOTES_REFUND_VERIFIER = verifiers[0];
    FROZEN_DEPOSITS_REFUND_VERIFIER = verifiers[1];
    UNPROCESSED_DEPOSIT_REFUND_VERIFIER = verifiers[2];
    L2_TOKEN = l2Token;
    TX_AMOUNT_CAP = uint128(caps[0]);
    RATE = caps[1];
    GLOBAL_LIMIT = caps[2];
  }
}
