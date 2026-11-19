// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {RegistrationTestBase} from "./RegistrationTestBase.sol";
import {AccountMetadataRegistry} from "@periphery/AccountMetadataRegistry.sol";
import {RegistrationController} from "@periphery/RegistrationController.sol";
import {RegistrationSIPAFactory} from "@periphery/RegistrationSIPAFactory.sol";
import {Clones} from "@oz/proxy/Clones.sol";
import {INameRegistry} from "@periphery/interfaces/INameRegistry.sol";
import {INamePortal} from "@periphery/interfaces/INamePortal.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {DomainAuth} from "@periphery/interfaces/INameRegistry.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {Errors} from "@periphery/Errors.sol";

contract RegistrationControllerTest is RegistrationTestBase {
  uint256 internal constant DEPOSIT = 100 ether;

  function _deadline() internal view returns (uint256) {
    return block.timestamp + 1 days;
  }

  function _proofs(bytes memory registrationData) internal returns (bytes memory) {
    return _regProofs(
      _consentSig(bootstrapKey, registrationData),
      _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline()),
      _noTerms()
    );
  }

  function test_registerRejectsASIPAOfAFactoryThatIsNotWhitelisted() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    bytes memory proofs = _proofs(registrationData);
    RegistrationSIPAFactory other = new RegistrationSIPAFactory(INameRegistry(address(nameRegistry)), forwardingTable);
    address sipa = other.deploySIPA(keccak256(registrationData), regRecovery, true);

    vm.prank(sipa);
    vm.expectRevert(abi.encodeWithSelector(Errors.RegistrationController__CallerNotSIPA.selector, sipa));
    registrationController.register(address(underlying), DEPOSIT, registrationData, proofs);
  }

  function test_registerRejectsACloneThatTheWhitelistedFactoryDidNotDeploy() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    bytes memory proofs = _proofs(registrationData);
    bytes memory args = abi.encode(
      SIPABase.Args({intentHash: keccak256(registrationData), recoveryCommitment: regRecovery, resweepable: true})
    );
    address clone = Clones.cloneWithImmutableArgs(registrationSIPAFactory.IMPLEMENTATION(), args);

    vm.prank(clone);
    vm.expectRevert(abi.encodeWithSelector(Errors.RegistrationController__CallerNotSIPA.selector, clone));
    registrationController.register(address(underlying), DEPOSIT, registrationData, proofs);
  }

  function test_setRegistrationFactoryFollowsTheRegistryOwner() external {
    address factory = makeAddr("factory");
    address newOwner = makeAddr("newOwner");
    vm.prank(OWNER);
    nameRegistry.transferOwnership(newOwner);

    vm.prank(OWNER);
    vm.expectRevert(Errors.RegistrationController__NotRegistryOwner.selector);
    registrationController.setRegistrationFactory(factory, true);

    vm.prank(newOwner);
    registrationController.setRegistrationFactory(factory, true);
    assertTrue(registrationController.isRegistrationFactory(factory));
  }

  function test_claimForRejectsNonControllerCaller() external {
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());
    vm.expectRevert(
      abi.encodeWithSelector(Errors.NameRegistry__CallerNotRegistrationController.selector, address(this))
    );
    nameRegistry.claimName(NAME_HASH, defaultOwner, auth);
  }

  function test_setRecordRejectsNonControllerNonUserCaller() external {
    vm.expectRevert(
      abi.encodeWithSelector(Errors.AccountMetadataRegistry__Unauthorized.selector, address(this), defaultOwner)
    );
    metadataRegistry.setUserRecord(
      defaultOwner, _record(AccountMetadataRegistry.K1Point(G_X, G_Y), L2_ADDRESS, resolverOperatorAddr, ROLLUP_VERSION)
    );
  }

  function test_wrongFeeTokenReverts() external {
    TestERC20 other = new TestERC20("Other", "OTH", address(this));
    _listInTable(address(other));
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployRegistrationSIPA(registrationData);
    other.mint(address(sipa), DEPOSIT);
    bytes memory proofs = _proofs(registrationData);

    vm.expectRevert(
      abi.encodeWithSelector(
        Errors.RegistrationController__FeeTokenMismatch.selector, address(other), address(underlying)
      )
    );
    sipa.sweep(address(other), relayer, registrationData, proofs);
  }

  function test_belowFloorReverts() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    uint256 amount = REGISTRATION_MIN + REGISTRATION_FEE - 1;
    SIPABase sipa = _deployAndFund(registrationData, amount);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, _deadline());

    vm.expectRevert(
      abi.encodeWithSelector(
        Errors.RegistrationController__BalanceBelowFloor.selector, amount, REGISTRATION_MIN + REGISTRATION_FEE
      )
    );
    _sweepRegistration(sipa, registrationData, consent, auth, _noTerms());
  }

  function test_constructorRejectsZeroNamePortal() external {
    vm.expectRevert(Errors.RegistrationController__ZeroNamePortal.selector);
    new RegistrationController(
      INameRegistry(address(nameRegistry)),
      accountFactory,
      INamePortal(address(0)),
      IERC20(address(underlying)),
      REGISTRATION_MIN,
      REGISTRATION_FEE
    );
  }
}
