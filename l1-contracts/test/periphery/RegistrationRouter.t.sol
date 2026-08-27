// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RegistrationTestBase} from "@test/periphery/account_registry/RegistrationTestBase.sol";
import {RegistrationRouter} from "@periphery/RegistrationRouter.sol";
import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice The permissionless one-transaction registration helper: it pulls the caller's tokens, deploys the
///         registration SIPA through the registry, and sweeps it with the caller as relayer. It holds no authority —
///         the terms contract re-verifies the SIPA and payment policy and the registry re-verifies consent and claim
/// —
///         so these tests confirm the one-tx flow and the caller-as-relayer fee return, and that it adds no bypass.
contract RegistrationRouterTest is RegistrationTestBase {
  uint256 internal constant DEPOSIT = 100 ether;

  RegistrationRouter internal router;
  address internal caller = makeAddr("selfCustodyCaller");

  function setUp() public override {
    super.setUp();
    router = new RegistrationRouter(accountRegistry);
    underlying.mint(caller, DEPOSIT * 10);
    vm.prank(caller);
    underlying.approve(address(router), type(uint256).max);
  }

  function _params(bytes memory registrationData, uint256 amount)
    internal
    returns (RegistrationRouter.RegisterParams memory p)
  {
    p.recoveryAddress = makeAddr("recovery");
    p.rollupVersion = ROLLUP_VERSION;
    p.depositPool = address(pool);
    p.depositFeeStore = address(feeStore);
    p.resweepable = true;
    p.token = address(underlying);
    p.amount = amount;
    p.subsidyManager = address(depositSubsidyManager);
    p.registrationData = registrationData;
    p.consentSig = _consentSig(bootstrapKey, registrationData);
    p.domainAuth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, block.timestamp + 1 days);
    p.signedTerms = _noTerms();
  }

  function test_oneTxRegistrationRegistersAndReturnsRelayerFee() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    RegistrationRouter.RegisterParams memory p = _params(registrationData, DEPOSIT);

    uint256 depositFee = feeStore.depositFee(underlying);
    uint256 callerBefore = underlying.balanceOf(caller);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    vm.prank(caller);
    address sipa = router.register(p);

    // Name registered to the owner from the signed record.
    assertEq(accountRegistry.userByNameHash(NAME_HASH), defaultOwner);
    // The fee reached the beneficiary; the caller, as relayer, got the deposit fee back; the remainder bridged.
    assertEq(underlying.balanceOf(FEE_BENEFICIARY), REGISTRATION_FEE);
    assertEq(underlying.balanceOf(caller), callerBefore - DEPOSIT + depositFee);
    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT - REGISTRATION_FEE - depositFee);
    assertEq(underlying.balanceOf(sipa), 0);
  }

  function test_routerHoldsNoTokensAfterRegistration() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    RegistrationRouter.RegisterParams memory p = _params(registrationData, DEPOSIT);

    vm.prank(caller);
    router.register(p);

    assertEq(underlying.balanceOf(address(router)), 0);
  }

  function test_zeroAmountReverts() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    RegistrationRouter.RegisterParams memory p = _params(registrationData, 0);

    vm.prank(caller);
    vm.expectRevert(Errors.RegistrationRouter__ZeroAmount.selector);
    router.register(p);
  }

  function test_routerDoesNotBypassConsent() external {
    // A forged consent still fails inside register, even though the router deployed the SIPA.
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    RegistrationRouter.RegisterParams memory p = _params(registrationData, DEPOSIT);
    (, uint256 attackerKey) = makeAddrAndKey("attacker");
    p.consentSig = _consentSig(attackerKey, registrationData);

    vm.prank(caller);
    vm.expectRevert();
    router.register(p);
  }

  function test_routerCommitsSIPAToRegistrationData() external {
    // The router derives the intent commitment from the registrationData itself, so the deployed SIPA is bound to the
    // exact record it sweeps — the terms contract authenticates it on that basis.
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    RegistrationRouter.RegisterParams memory p = _params(registrationData, DEPOSIT);

    vm.prank(caller);
    address sipa = router.register(p);

    assertEq(SIPABase(sipa).intentHash(), keccak256(registrationData));
  }
}
