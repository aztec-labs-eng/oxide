// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";

import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";

import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {PlainWithdrawalExecutor} from "@periphery/PlainWithdrawalExecutor.sol";
import {Errors} from "@periphery/Errors.sol";

contract MockWithdrawalPortal {
  IERC20 public immutable UNDERLYING;

  constructor(IERC20 _underlying) {
    UNDERLYING = _underlying;
  }
}

contract PlainWithdrawalExecutorTest is Test {
  uint256 internal constant AMOUNT = 1000;
  uint256 internal constant TIP = 125;

  address internal constant RECIPIENT = address(0xBEEF);
  address internal constant TIP_RECIPIENT = address(0xCAFE);
  address internal constant SUBSIDY_MANAGER = address(0xD00D);

  TestERC20 internal asset;
  MockWithdrawalPortal internal portal;
  PlainWithdrawalExecutor internal executor;

  function setUp() external {
    asset = new TestERC20("Asset", "AST", address(this));
    portal = new MockWithdrawalPortal(asset);
    executor = new PlainWithdrawalExecutor(IOxidePortal(address(portal)));
  }

  function test_GivenCurrentFunding_WhenExecuted_ThenSplitsTheExactAmount() external {
    _fund(AMOUNT);

    _execute(AMOUNT, _userPayload(RECIPIENT, TIP), _relayerPayload(TIP_RECIPIENT, SUBSIDY_MANAGER));

    assertEq(asset.balanceOf(RECIPIENT), AMOUNT - TIP);
    assertEq(asset.balanceOf(TIP_RECIPIENT), TIP);
    assertEq(asset.balanceOf(SUBSIDY_MANAGER), 0);
    assertEq(asset.balanceOf(address(executor)), 0);
  }

  function test_GivenZeroTipAndManager_WhenExecuted_ThenPaysTheRecipient() external {
    _fund(AMOUNT);

    _execute(AMOUNT, _userPayload(RECIPIENT, 0), _relayerPayload(address(0), address(0)));

    assertEq(asset.balanceOf(RECIPIENT), AMOUNT);
    assertEq(asset.balanceOf(address(executor)), 0);
  }

  function test_GivenZeroTipAndNonzeroManager_WhenExecuted_ThenManagerIsInert() external {
    _fund(AMOUNT);

    _execute(AMOUNT, _userPayload(RECIPIENT, 0), _relayerPayload(TIP_RECIPIENT, SUBSIDY_MANAGER));

    assertEq(asset.balanceOf(RECIPIENT), AMOUNT);
    assertEq(asset.balanceOf(TIP_RECIPIENT), 0);
    assertEq(asset.balanceOf(SUBSIDY_MANAGER), 0);
  }

  function test_GivenDonationAndExactCurrentFunding_WhenExecuted_ThenDonationRemains() external {
    uint256 donation = 7;
    asset.mint(address(executor), donation);
    _fund(AMOUNT);

    _execute(AMOUNT, _userPayload(RECIPIENT, TIP), _relayerPayload(TIP_RECIPIENT, address(0)));

    assertEq(asset.balanceOf(RECIPIENT), AMOUNT - TIP);
    assertEq(asset.balanceOf(TIP_RECIPIENT), TIP);
    assertEq(asset.balanceOf(address(executor)), donation);
  }

  function test_GivenUnauthorizedCaller_WhenExecuted_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Errors.PlainWithdrawalExecutor__UnauthorizedCaller.selector, address(this)));
    executor.execute(asset, 0, _userPayload(RECIPIENT, 0), _relayerPayload(address(0), address(0)));
  }

  function test_GivenWrongAsset_WhenExecuted_ThenReverts() external {
    TestERC20 wrongAsset = new TestERC20("Wrong", "WRG", address(this));

    vm.prank(address(portal));
    vm.expectRevert(abi.encodeWithSelector(Errors.PlainWithdrawalExecutor__WrongAsset.selector, address(wrongAsset)));
    executor.execute(wrongAsset, 0, _userPayload(RECIPIENT, 0), _relayerPayload(address(0), address(0)));
  }

  function test_GivenPortalWithoutCode_WhenConstructed_ThenReverts() external {
    vm.expectRevert(Errors.PlainWithdrawalExecutor__InvalidPortal.selector);
    new PlainWithdrawalExecutor(IOxidePortal(makeAddr("portal")));
  }

  function test_GivenAssetWithoutCode_WhenConstructed_ThenReverts() external {
    MockWithdrawalPortal invalidAssetPortal = new MockWithdrawalPortal(IERC20(makeAddr("asset")));

    vm.expectRevert(Errors.PlainWithdrawalExecutor__InvalidAsset.selector);
    new PlainWithdrawalExecutor(IOxidePortal(address(invalidAssetPortal)));
  }

  function test_GivenZeroRecipient_WhenExecuted_ThenReverts() external {
    vm.prank(address(portal));
    vm.expectRevert(Errors.PlainWithdrawalExecutor__ZeroRecipient.selector);
    executor.execute(asset, 0, _userPayload(address(0), 0), _relayerPayload(address(0), address(0)));
  }

  function test_GivenTipAboveAmount_WhenExecuted_ThenReverts() external {
    vm.prank(address(portal));
    vm.expectRevert(abi.encodeWithSelector(Errors.PlainWithdrawalExecutor__TipExceedsAmount.selector, 1, 0));
    executor.execute(asset, 0, _userPayload(RECIPIENT, 1), _relayerPayload(TIP_RECIPIENT, address(0)));
  }

  function test_GivenTipWithoutRecipient_WhenExecuted_ThenReverts() external {
    vm.prank(address(portal));
    vm.expectRevert(Errors.PlainWithdrawalExecutor__MissingTipRecipient.selector);
    executor.execute(asset, TIP, _userPayload(RECIPIENT, TIP), _relayerPayload(address(0), address(0)));
  }

  function test_GivenManagerWithoutTipRecipient_WhenExecuted_ThenReverts() external {
    vm.prank(address(portal));
    vm.expectRevert(Errors.PlainWithdrawalExecutor__MissingTipRecipient.selector);
    executor.execute(asset, 0, _userPayload(RECIPIENT, 0), _relayerPayload(address(0), SUBSIDY_MANAGER));
  }

  function test_GivenMalformedPayloadLengths_WhenExecuted_ThenReverts() external {
    bytes memory userPayload = new bytes(63);
    bytes memory relayerPayload = new bytes(64);

    vm.prank(address(portal));
    vm.expectRevert(abi.encodeWithSelector(Errors.PlainWithdrawalExecutor__InvalidUserPayloadLength.selector, 63));
    executor.execute(asset, 0, userPayload, relayerPayload);

    vm.prank(address(portal));
    vm.expectRevert(abi.encodeWithSelector(Errors.PlainWithdrawalExecutor__InvalidRelayerPayloadLength.selector, 65));
    executor.execute(asset, 0, _userPayload(RECIPIENT, 0), new bytes(65));
  }

  function test_GivenDirtyUserAddressWord_WhenExecuted_ThenAbiDecoderReverts() external {
    bytes memory dirtyUserPayload = abi.encodePacked(bytes32((uint256(1) << 160) | uint160(RECIPIENT)), bytes32(0));

    vm.prank(address(portal));
    vm.expectRevert();
    executor.execute(asset, 0, dirtyUserPayload, _relayerPayload(address(0), address(0)));
  }

  function test_GivenDirtyRelayerAddressWord_WhenExecuted_ThenAbiDecoderReverts() external {
    bytes memory dirtyRelayerPayload = abi.encodePacked(
      bytes32((uint256(1) << 160) | uint160(TIP_RECIPIENT)), bytes32(uint256(uint160(SUBSIDY_MANAGER)))
    );

    vm.prank(address(portal));
    vm.expectRevert();
    executor.execute(asset, 0, _userPayload(RECIPIENT, 0), dirtyRelayerPayload);
  }

  function test_GivenInsufficientTotalBalance_WhenExecuted_ThenReverts() external {
    _fund(AMOUNT - 1);

    vm.prank(address(portal));
    vm.expectRevert();
    executor.execute(asset, AMOUNT, _userPayload(RECIPIENT, TIP), _relayerPayload(TIP_RECIPIENT, address(0)));

    assertEq(asset.balanceOf(RECIPIENT), 0);
    assertEq(asset.balanceOf(TIP_RECIPIENT), 0);
    assertEq(asset.balanceOf(address(executor)), AMOUNT - 1);
  }

  function _fund(uint256 _amount) internal {
    asset.mint(address(executor), _amount);
  }

  function _execute(uint256 _amount, bytes memory _userData, bytes memory _relayerData) internal {
    vm.prank(address(portal));
    executor.execute(asset, _amount, _userData, _relayerData);
  }

  function _userPayload(address _recipient, uint256 _tip) internal pure returns (bytes memory) {
    return abi.encode(_recipient, _tip);
  }

  function _relayerPayload(address _tipRecipient, address _subsidyManager) internal pure returns (bytes memory) {
    return abi.encode(_tipRecipient, _subsidyManager);
  }
}
