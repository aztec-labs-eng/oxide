// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {PlainWithdrawalExecutor} from "@periphery/PlainWithdrawalExecutor.sol";
import {IWithdrawalSubsidy} from "@periphery/interfaces/IWithdrawalSubsidy.sol";
import {Errors} from "@periphery/Errors.sol";

contract PlainWithdrawalExecutorTest is Test {
  TestERC20 internal asset;
  PlainWithdrawalExecutor internal executor;
  address internal constant PORTAL = address(0xA11CE);
  address internal constant RECIPIENT = address(0xBEEF);
  address internal constant TIP_RECIPIENT = address(0xCAFE);

  function setUp() external {
    asset = new TestERC20("Test", "TST", address(this));
    vm.etch(PORTAL, hex"00");
    executor = new PlainWithdrawalExecutor(PORTAL, IERC20(address(asset)));
  }

  function testExecutesCanonicalPayload() external {
    asset.mint(address(executor), 10 ether);
    vm.prank(PORTAL);
    executor.execute(10 ether, abi.encode(RECIPIENT, 3 ether), abi.encode(TIP_RECIPIENT, address(0)));
    assertEq(asset.balanceOf(RECIPIENT), 7 ether);
    assertEq(asset.balanceOf(TIP_RECIPIENT), 3 ether);
  }

  function testPreservesDonation() external {
    asset.mint(address(executor), 12 ether);
    vm.prank(PORTAL);
    executor.execute(10 ether, abi.encode(RECIPIENT, 0), abi.encode(address(0), address(0)));
    assertEq(asset.balanceOf(address(executor)), 2 ether);
  }

  function testPaysSubsidyToTipRecipient() external {
    TestWithdrawalSubsidy subsidy = new TestWithdrawalSubsidy(IERC20(address(asset)), 2 ether);
    asset.mint(address(executor), 10 ether);
    asset.mint(address(subsidy), 2 ether);

    vm.prank(PORTAL);
    executor.execute(10 ether, abi.encode(RECIPIENT, 3 ether), abi.encode(TIP_RECIPIENT, address(subsidy)));

    assertEq(asset.balanceOf(RECIPIENT), 7 ether);
    assertEq(asset.balanceOf(TIP_RECIPIENT), 5 ether);
  }

  function testRejectsNonCanonicalUserPayload() external {
    vm.prank(PORTAL);
    vm.expectRevert(Errors.PlainWithdrawalExecutor__InvalidUserPayload.selector);
    executor.execute(0, hex"00", abi.encode(address(0), address(0)));
  }

  function testRejectsDirtyAddressPadding() external {
    bytes memory userPayload = abi.encode(bytes32(uint256(uint160(RECIPIENT)) | (uint256(1) << 160)), uint256(0));
    vm.prank(PORTAL);
    vm.expectRevert(Errors.PlainWithdrawalExecutor__InvalidUserPayload.selector);
    executor.execute(0, userPayload, abi.encode(address(0), address(0)));
  }

  function testIncompatibleSubsidyManagerRollsBack() external {
    asset.mint(address(executor), 10 ether);
    vm.prank(PORTAL);
    vm.expectRevert();
    executor.execute(10 ether, abi.encode(RECIPIENT, 1 ether), abi.encode(TIP_RECIPIENT, PORTAL));
    assertEq(asset.balanceOf(address(executor)), 10 ether);
    assertEq(asset.balanceOf(RECIPIENT), 0);
    assertEq(asset.balanceOf(TIP_RECIPIENT), 0);
  }

  function testRejectsNonPortalCaller() external {
    vm.expectRevert(Errors.PlainWithdrawalExecutor__UnauthorizedCaller.selector);
    executor.execute(0, abi.encode(RECIPIENT, 0), abi.encode(address(0), address(0)));
  }

  function testRejectsInvalidConstructorTargets() external {
    vm.expectRevert(Errors.PlainWithdrawalExecutor__InvalidPortal.selector);
    new PlainWithdrawalExecutor(address(0), IERC20(address(asset)));
    vm.expectRevert(Errors.PlainWithdrawalExecutor__InvalidAsset.selector);
    new PlainWithdrawalExecutor(PORTAL, IERC20(address(0)));
  }
}

contract TestWithdrawalSubsidy is IWithdrawalSubsidy {
  IERC20 internal immutable ASSET;
  uint256 internal immutable SUBSIDY;

  constructor(IERC20 _asset, uint256 _subsidy) {
    ASSET = _asset;
    SUBSIDY = _subsidy;
  }

  function payWithdrawalSubsidy(address _tipRecipient) external returns (uint256) {
    ASSET.transfer(_tipRecipient, SUBSIDY);
    return SUBSIDY;
  }
}
