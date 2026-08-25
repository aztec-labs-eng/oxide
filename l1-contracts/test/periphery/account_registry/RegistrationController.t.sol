// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {AccountRegistryTestBase} from "./AccountRegistryTestBase.sol";
import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {RegistrationController} from "@periphery/RegistrationController.sol";
import {IAccountRegistry} from "@periphery/interfaces/IAccountRegistry.sol";
import {IDepositPool} from "@periphery/interfaces/IDepositPool.sol";
import {Errors} from "@periphery/Errors.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";

/// @dev Deposit pool stand-in that pulls the deposit like the real Pool and records the forwarded arguments, so
///      the controller's routing can be asserted without the whole portal rail (RegisterByDeposit.t.sol covers
///      that end to end).
contract RecordingDepositPool is IDepositPool {
  address public lastToken;
  address public lastRelayer;
  uint256 public lastAmount;
  bytes32 public lastRecipientCommitment;
  address public lastSubsidyManager;
  address public lastDepositFeeStore;

  function relayedDeposit(
    address token,
    address relayer,
    uint256 amount,
    bytes32 recipientCommitment,
    address subsidyManager,
    address depositFeeStore
  ) external override returns (bytes32, uint256, uint256) {
    IERC20(token).transferFrom(msg.sender, address(this), amount);
    lastToken = token;
    lastRelayer = relayer;
    lastAmount = amount;
    lastRecipientCommitment = recipientCommitment;
    lastSubsidyManager = subsidyManager;
    lastDepositFeeStore = depositFeeStore;
    return (bytes32(0), 0, amount);
  }

  function rollupVersion() external pure override returns (uint256) {
    return 0;
  }
}

/// @notice `RegistrationController` policy: the amount floor, the fee split, the domain-owner-only knobs, and the
///         registry accepting writes only from the CURRENT controller.
contract RegistrationControllerTest is AccountRegistryTestBase {
  uint256 internal constant REGISTRATION_MIN = 10e18;
  uint256 internal constant REGISTRATION_FEE = 1e18;
  uint256 internal constant FLOOR = REGISTRATION_MIN + REGISTRATION_FEE;
  bytes32 internal constant RECIPIENT_COMMITMENT = keccak256("recipient-commitment");

  RecordingDepositPool internal pool;
  TestERC20 internal feeToken;
  RegistrationController internal controller;

  address internal feeRecipient = makeAddr("feeRecipient");
  address internal subsidyManager = makeAddr("subsidyManager");
  address internal feeStore = makeAddr("feeStore");
  address internal depositor = makeAddr("depositor");

  function setUp() public override {
    super.setUp();
    pool = new RecordingDepositPool();
    feeToken = new TestERC20("Mock DAI", "mDAI", address(this));
    controller = _newController();

    vm.prank(domainOwner);
    registry.setRegistrationController(address(controller));

    feeToken.mint(depositor, 100e18);
    vm.prank(depositor);
    feeToken.approve(address(controller), type(uint256).max);
  }

  function _newController() internal returns (RegistrationController) {
    return new RegistrationController(
      IAccountRegistry(address(registry)),
      IDepositPool(address(pool)),
      IERC20(address(feeToken)),
      REGISTRATION_MIN,
      REGISTRATION_FEE,
      subsidyManager,
      feeStore,
      feeRecipient
    );
  }

  function _record() internal view returns (IAccountRegistry.RegistrationRecord memory record) {
    record.nameHash = NAME_HASH;
    record.l2Address = USER_L2_ADDRESS;
    record.rollupVersion = ROLLUP_VERSION;
    record.publicKey = IAccountRegistry.K1Point(USER_PUBLIC_KEY_X, USER_PUBLIC_KEY_Y);
    record.resolver = resolverAddr;
    record.recipientCommitment = RECIPIENT_COMMITMENT;
  }

  function _register(RegistrationController _controller, address _owner, uint256 _amount) internal {
    IAccountRegistry.RegistrationRecord memory record = _record();
    IAccountRegistry.DomainAuth memory domainAuth =
      _domainAuth(record.nameHash, _owner, nextDomainNonce++, block.timestamp + 1 days);
    vm.prank(_owner);
    _controller.registerAndDeposit(_amount, record, domainAuth);
  }

  // ─── registerAndDeposit ───

  function test_registerAtExactFloorWritesRecordAndSplitsFunds() external {
    _register(controller, depositor, FLOOR);

    // Fee to the recipient, the whole remainder into the pool, nothing stuck in the controller.
    assertEq(feeToken.balanceOf(feeRecipient), REGISTRATION_FEE);
    assertEq(feeToken.balanceOf(address(pool)), REGISTRATION_MIN);
    assertEq(feeToken.balanceOf(address(controller)), 0);

    // The deposit rides the controller's pinned routing, with the fee recipient as the relayer.
    assertEq(pool.lastToken(), address(feeToken));
    assertEq(pool.lastRelayer(), feeRecipient);
    assertEq(pool.lastAmount(), REGISTRATION_MIN);
    assertEq(pool.lastRecipientCommitment(), RECIPIENT_COMMITMENT);
    assertEq(pool.lastSubsidyManager(), subsidyManager);
    assertEq(pool.lastDepositFeeStore(), feeStore);

    // The record landed keyed by the caller.
    AccountRegistry.User memory user = registry.getUser(depositor);
    assertEq(user.nameHash, NAME_HASH);
    assertEq(user.l2Address, USER_L2_ADDRESS);
    assertEq(user.rollupVersion, ROLLUP_VERSION);
    assertEq(user.publicKey.x, USER_PUBLIC_KEY_X);
    assertEq(user.publicKey.y, USER_PUBLIC_KEY_Y);
    assertEq(user.resolver, resolverAddr);
    assertEq(registry.userByNameHash(NAME_HASH), depositor);
  }

  function test_registerRevertsOneWeiBelowFloor() external {
    IAccountRegistry.RegistrationRecord memory record = _record();
    IAccountRegistry.DomainAuth memory domainAuth =
      _domainAuth(record.nameHash, depositor, nextDomainNonce++, block.timestamp + 1 days);
    vm.prank(depositor);
    vm.expectRevert(abi.encodeWithSelector(Errors.RegistrationController__BelowFloor.selector, FLOOR - 1, FLOOR));
    controller.registerAndDeposit(FLOOR - 1, record, domainAuth);
  }

  function test_registerRevertsWhenNameAlreadyTaken() external {
    _signupUser(userAddr, _userFixture()); // claims NAME_HASH through the legacy wallet flow

    IAccountRegistry.RegistrationRecord memory record = _record();
    IAccountRegistry.DomainAuth memory domainAuth =
      _domainAuth(record.nameHash, depositor, nextDomainNonce++, block.timestamp + 1 days);
    vm.prank(depositor);
    vm.expectRevert(Errors.AccountRegistry__NameHashAlreadyRegistered.selector);
    controller.registerAndDeposit(FLOOR, record, domainAuth);
  }

  function test_registerRevertsWhenOwnerAlreadyRegistered() external {
    _register(controller, depositor, FLOOR);

    IAccountRegistry.RegistrationRecord memory record = _record();
    record.nameHash = NAME_HASH_2;
    IAccountRegistry.DomainAuth memory domainAuth =
      _domainAuth(record.nameHash, depositor, nextDomainNonce++, block.timestamp + 1 days);
    vm.prank(depositor);
    vm.expectRevert(Errors.AccountRegistry__UserAlreadyExists.selector);
    controller.registerAndDeposit(FLOOR, record, domainAuth);
  }

  // ─── setFeeRecipient ───

  function test_setFeeRecipientRedirectsFee() external {
    address newRecipient = makeAddr("newRecipient");

    vm.expectEmit(address(controller));
    emit RegistrationController.FeeRecipientChange(feeRecipient, newRecipient);
    vm.prank(domainOwner);
    controller.setFeeRecipient(newRecipient);

    _register(controller, depositor, FLOOR);
    assertEq(feeToken.balanceOf(newRecipient), REGISTRATION_FEE);
    assertEq(feeToken.balanceOf(feeRecipient), 0);
  }

  function test_setFeeRecipientRejectsNonDomainOwner() external {
    vm.prank(makeAddr("stranger"));
    vm.expectRevert(Errors.RegistrationController__NotDomainOwner.selector);
    controller.setFeeRecipient(makeAddr("newRecipient"));
  }

  function test_setFeeRecipientRejectsZero() external {
    vm.prank(domainOwner);
    vm.expectRevert(Errors.RegistrationController__ZeroFeeRecipient.selector);
    controller.setFeeRecipient(address(0));
  }

  // ─── registry gate + controller swap ───

  function test_writeRegistrationRejectsNonController() external {
    IAccountRegistry.RegistrationRecord memory record = _record();
    IAccountRegistry.DomainAuth memory domainAuth =
      _domainAuth(record.nameHash, depositor, nextDomainNonce++, block.timestamp + 1 days);

    vm.expectRevert(Errors.AccountRegistry__CallerNotRegistrationController.selector);
    registry.writeRegistration(depositor, record, domainAuth);

    // Not even the domain owner may write directly; only the current controller.
    vm.prank(domainOwner);
    vm.expectRevert(Errors.AccountRegistry__CallerNotRegistrationController.selector);
    registry.writeRegistration(depositor, record, domainAuth);
  }

  function test_controllerSwapRejectsOldAndAcceptsNew() external {
    RegistrationController newController = _newController();

    vm.expectEmit(address(registry));
    emit AccountRegistry.RegistrationControllerChange(address(controller), address(newController));
    vm.prank(domainOwner);
    registry.setRegistrationController(address(newController));

    IAccountRegistry.RegistrationRecord memory record = _record();
    IAccountRegistry.DomainAuth memory domainAuth =
      _domainAuth(record.nameHash, depositor, nextDomainNonce++, block.timestamp + 1 days);
    vm.prank(depositor);
    vm.expectRevert(Errors.AccountRegistry__CallerNotRegistrationController.selector);
    controller.registerAndDeposit(FLOOR, record, domainAuth);

    vm.prank(depositor);
    feeToken.approve(address(newController), type(uint256).max);
    _register(newController, depositor, FLOOR);
    assertEq(registry.userByNameHash(NAME_HASH), depositor);
  }

  function test_setRegistrationControllerRejectsNonDomainOwner() external {
    vm.prank(makeAddr("stranger"));
    vm.expectRevert(Errors.AccountRegistry__NotDomainOwner.selector);
    registry.setRegistrationController(makeAddr("newController"));
  }

  // ─── constructor guards ───

  function test_constructorRejectsZeroWiring() external {
    vm.expectRevert(Errors.RegistrationController__ZeroAddress.selector);
    new RegistrationController(
      IAccountRegistry(address(0)),
      IDepositPool(address(pool)),
      IERC20(address(feeToken)),
      REGISTRATION_MIN,
      REGISTRATION_FEE,
      subsidyManager,
      feeStore,
      feeRecipient
    );

    vm.expectRevert(Errors.RegistrationController__ZeroFeeRecipient.selector);
    new RegistrationController(
      IAccountRegistry(address(registry)),
      IDepositPool(address(pool)),
      IERC20(address(feeToken)),
      REGISTRATION_MIN,
      REGISTRATION_FEE,
      subsidyManager,
      feeStore,
      address(0)
    );
  }
}
