// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {OxidePortal} from "@core/OxidePortal.sol";
import {PortalFactory} from "@core/PortalFactory.sol";
import {VerifiedOxidePortal} from "@core/VerifiedOxidePortal.sol";
import {VerifiedPortalFactory} from "@core/VerifiedPortalFactory.sol";
import {IPortalFactory} from "@core/interfaces/IPortalFactory.sol";
import {ITeeRegistry} from "@core/interfaces/ITeeRegistry.sol";
import {IVerifiedOxidePortal} from "@core/interfaces/IVerifiedOxidePortal.sol";
import {Errors} from "@core/lib/Errors.sol";
import {Errors as OzErrors} from "@oz/utils/Errors.sol";
import {IPortalUnderTest, OxidePortalBase, PortalHarness} from "@test/core/OxidePortalBase.t.sol";
import {VerifiedOxidePortalBase} from "@test/core/VerifiedOxidePortalBase.t.sol";

abstract contract PortalFactorySuite is PortalHarness {
  IPortalFactory internal factory;

  function setUp() public virtual override {
    super.setUp();
    factory = _newFactory();
  }

  function test_WhenTheTeeRegistryHasAnotherRollupVersion_ThenTheFactoryReverts() external {
    vm.mockCall(address(teeRegistry), abi.encodeCall(ITeeRegistry.ROLLUP_VERSION, ()), abi.encode(ROLLUP_VERSION + 1));

    vm.expectRevert(Errors.PortalFactory__RollupVersionMismatch.selector);
    _newFactory();
  }

  function test_WhenTheOwnerDeploys_ThenThePortalLandsAtThePredictedAddress() external {
    address predicted = _predict(IERC20(address(underlying)));

    vm.prank(OWNER);
    IPortalUnderTest deployed = _deploy(L2_TOKEN);

    assertEq(address(deployed), predicted);
  }

  function test_WhenTheOwnerDeploys_ThenThePortalGetsTheFactoryAndCallParameters() external {
    vm.prank(OWNER);
    IPortalUnderTest deployed = _deploy(L2_TOKEN);

    assertEq(deployed.L2_TOKEN(), L2_TOKEN);
    assertEq(address(deployed.UNDERLYING()), address(underlying));
    assertEq(address(deployed.TEE_REGISTRY()), address(teeRegistry));
    assertEq(deployed.ROLLUP_VERSION(), ROLLUP_VERSION);
    assertEq(deployed.TX_AMOUNT_CAP(), TX_AMOUNT_CAP);
    assertEq(address(deployed.REGISTRY()), address(registry));
    assertEq(address(deployed.FROZEN_NOTES_REFUND_VERIFIER()), address(frozenNotesRefundVerifier));
    assertEq(address(deployed.FROZEN_DEPOSITS_REFUND_VERIFIER()), address(frozenDepositsRefundVerifier));
    assertEq(address(deployed.UNPROCESSED_DEPOSIT_REFUND_VERIFIER()), address(unprocessedDepositRefundVerifier));
    _assertPortalParameters(deployed);
  }

  function test_WhenTheOwnerDeploys_ThenTheFactoryClearsTheL2TokenBeingDeployed() external {
    vm.prank(OWNER);
    _deploy(L2_TOKEN);

    assertEq(factory.pendingL2Token(), bytes32(0));
  }

  function test_WhenTheUnderlyingDiffers_ThenThePredictedAddressDiffers() external view {
    assertNotEq(_predict(IERC20(address(underlying))), _predict(IERC20(address(0xBEEF))));
  }

  function test_WhenAnotherAccountDeploys_ThenItReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, USER));
    vm.prank(USER);
    _deploy(L2_TOKEN);
  }

  function test_WhenTheL2TokenIsZero_ThenItReverts() external {
    vm.expectRevert(Errors.PortalFactory__ZeroL2Token.selector);
    vm.prank(OWNER);
    _deploy(bytes32(0));
  }

  function test_WhenTheSamePortalIsDeployedTwice_ThenTheSecondReverts() external {
    vm.startPrank(OWNER);
    _deploy(L2_TOKEN);

    vm.expectRevert(OzErrors.FailedDeployment.selector);
    _deploy(bytes32(uint256(0xB12D6F)));
    vm.stopPrank();
  }

  function _newFactory() internal virtual returns (IPortalFactory);

  function _predict(IERC20 _underlying) internal view virtual returns (address);

  function _deploy(bytes32 _l2Token) internal virtual returns (IPortalUnderTest);

  function _assertPortalParameters(IPortalUnderTest _deployed) internal view virtual;
}

contract PortalFactoryTest is OxidePortalBase, PortalFactorySuite {
  function setUp() public override(PortalHarness, PortalFactorySuite) {
    super.setUp();
  }

  function test_WhenTheOwnerDeploys_ThenTheFactoryEmitsPortalDeployed() external {
    address predicted = _predict(IERC20(address(underlying)));

    vm.expectEmit(true, true, true, true, address(factory));
    emit PortalFactory.PortalDeployed(predicted, IERC20(address(underlying)), L2_TOKEN, _caps());

    vm.prank(OWNER);
    _deploy(L2_TOKEN);
  }

  function test_WhenTheCapsDiffer_ThenThePredictedAddressDiffers() external view {
    PortalFactory.PortalCaps memory other = _caps();
    other.txAmountCap = TX_AMOUNT_CAP - 1;

    assertNotEq(
      _predict(IERC20(address(underlying))), _factory().predictPortalAddress(IERC20(address(underlying)), other)
    );
  }

  function _newFactory() internal override returns (IPortalFactory) {
    return new PortalFactory(
      OWNER,
      teeRegistry,
      IRegistry(address(registry)),
      ROLLUP_VERSION,
      OxidePortal.RefundVerifiers({
        frozenNotes: IVerifier(address(frozenNotesRefundVerifier)),
        frozenDeposits: IVerifier(address(frozenDepositsRefundVerifier)),
        unprocessedDeposit: IVerifier(address(unprocessedDepositRefundVerifier))
      })
    );
  }

  function _predict(IERC20 _underlying) internal view override returns (address) {
    return _factory().predictPortalAddress(_underlying, _caps());
  }

  function _deploy(bytes32 _l2Token) internal override returns (IPortalUnderTest) {
    return IPortalUnderTest(address(_factory().deployPortal(IERC20(address(underlying)), _l2Token, _caps())));
  }

  function _assertPortalParameters(IPortalUnderTest _deployed) internal view override {
    assertEq(OxidePortal(address(_deployed)).RATE(), RATE);
    assertEq(OxidePortal(address(_deployed)).GLOBAL_LIMIT(), GLOBAL_LIMIT);
  }

  function _factory() internal view returns (PortalFactory) {
    return PortalFactory(address(factory));
  }

  function _caps() internal pure returns (PortalFactory.PortalCaps memory) {
    return PortalFactory.PortalCaps({txAmountCap: TX_AMOUNT_CAP, rate: RATE, globalLimit: GLOBAL_LIMIT});
  }
}

contract VerifiedPortalFactoryTest is VerifiedOxidePortalBase, PortalFactorySuite {
  function setUp() public override(PortalHarness, PortalFactorySuite) {
    super.setUp();
  }

  function test_WhenTheOwnerDeploys_ThenTheFactoryEmitsPortalDeployed() external {
    address predicted = _predict(IERC20(address(underlying)));

    vm.expectEmit(true, true, true, true, address(factory));
    emit VerifiedPortalFactory.PortalDeployed(
      predicted, IERC20(address(underlying)), L2_TOKEN, TX_AMOUNT_CAP, DEPOSIT_AUTH
    );

    vm.prank(OWNER);
    _deploy(L2_TOKEN);
  }

  function test_WhenTheTxAmountCapDiffers_ThenThePredictedAddressDiffers() external view {
    assertNotEq(
      _predict(IERC20(address(underlying))),
      _factory().predictPortalAddress(IERC20(address(underlying)), TX_AMOUNT_CAP - 1, DEPOSIT_AUTH)
    );
  }

  function test_WhenTheDepositAuthDiffers_ThenThePredictedAddressDiffers() external view {
    assertNotEq(
      _predict(IERC20(address(underlying))),
      _factory().predictPortalAddress(IERC20(address(underlying)), TX_AMOUNT_CAP, bytes32(uint256(DEPOSIT_AUTH) + 1))
    );
  }

  function _newFactory() internal override returns (IPortalFactory) {
    return new VerifiedPortalFactory(
      OWNER,
      teeRegistry,
      IRegistry(address(registry)),
      ROLLUP_VERSION,
      VerifiedOxidePortal.RefundVerifiers({
        frozenNotes: IVerifier(address(frozenNotesRefundVerifier)),
        frozenDeposits: IVerifier(address(frozenDepositsRefundVerifier)),
        unprocessedDeposit: IVerifier(address(unprocessedDepositRefundVerifier))
      })
    );
  }

  function _predict(IERC20 _underlying) internal view override returns (address) {
    return _factory().predictPortalAddress(_underlying, TX_AMOUNT_CAP, DEPOSIT_AUTH);
  }

  function _deploy(bytes32 _l2Token) internal override returns (IPortalUnderTest) {
    return IPortalUnderTest(
      address(_factory().deployPortal(IERC20(address(underlying)), _l2Token, TX_AMOUNT_CAP, DEPOSIT_AUTH))
    );
  }

  function _assertPortalParameters(IPortalUnderTest _deployed) internal view override {
    assertEq(IVerifiedOxidePortal(address(_deployed)).DEPOSIT_AUTH(), DEPOSIT_AUTH);
  }

  function _factory() internal view returns (VerifiedPortalFactory) {
    return VerifiedPortalFactory(address(factory));
  }
}
