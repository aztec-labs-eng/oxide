// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

contract MockToken {
  mapping(address => uint256) public balanceOf;
  mapping(address => mapping(address => uint256)) public allowance;

  function decimals() external pure returns (uint8) { return 18; }

  function mint(address to, uint256 amount) external { balanceOf[to] += amount; }

  function approve(address spender, uint256 amount) external returns (bool) {
    allowance[msg.sender][spender] = amount;
    return true;
  }

  function transfer(address to, uint256 amount) external returns (bool) {
    balanceOf[msg.sender] -= amount;
    balanceOf[to] += amount;
    return true;
  }

  function transferFrom(address from, address to, uint256 amount) external returns (bool) {
    if (allowance[from][msg.sender] != type(uint256).max) allowance[from][msg.sender] -= amount;
    balanceOf[from] -= amount;
    balanceOf[to] += amount;
    return true;
  }
}

contract MockFeed {
  function decimals() external pure returns (uint8) { return 8; }

  function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
    return (1, 3000e8, block.timestamp, block.timestamp, 1);
  }
}

interface IMigrationTarget {
  function execute(uint8 flow, uint256 amount, bytes calldata userPayload, bytes calldata relayerPayload) external;
}

contract MockPortal {
  address public immutable UNDERLYING;
  mapping(bytes32 => uint256) public deposited;

  constructor(address underlying) { UNDERLYING = underlying; }

  function deposit(bytes32 recipientCommitment, uint256 amount) external returns (bytes32, uint256, uint256) {
    MockToken(UNDERLYING).transferFrom(msg.sender, address(this), amount);
    deposited[recipientCommitment] += amount;
    return (bytes32(0), 0, amount);
  }

  function withdrawTo(address executor, uint256 amount, bytes32 recipientCommitment) external {
    MockToken(UNDERLYING).transfer(executor, amount);
    IMigrationTarget(executor).execute(0, amount, abi.encode(recipientCommitment, uint256(0)), abi.encodePacked(address(0)));
  }
}
