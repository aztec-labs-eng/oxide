// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {DepositSIPA} from "@periphery/DepositSIPA.sol";
import {RegistrationSIPA} from "@periphery/RegistrationSIPA.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {DepositSubsidyManager} from "@periphery/DepositSubsidyManager.sol";
import {IDepositFeeStore} from "@periphery/interfaces/IDepositFeeStore.sol";
import {IDepositPool} from "@periphery/interfaces/IDepositPool.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Create2} from "@openzeppelin/contracts/utils/Create2.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";
import {Errors} from "@periphery/Errors.sol";

/// @dev The canonical store's fee is a nonzero constant; the Pool's zero-fee branch stays reachable through
///      third-party stores like this one.
contract ZeroFeeStore is IDepositFeeStore {
  function depositFee(IERC20) external pure returns (uint256) {
    return 0;
  }
}

/// @dev Stand-in for a hypothetical second create2 target embedded in the SIPAFactory: right deployer, but not
///      a clone of the SIPA implementation.
contract FactoryDeployedNonSIPA {
  function deposit(
    IDepositPool _pool,
    IERC20 _token,
    address _relayer,
    uint256 _amount,
    bytes32 _recipientCommitment,
    address _feeStore
  ) external {
    _token.approve(address(_pool), _amount);
    _pool.relayedDeposit(address(_token), _relayer, _amount, _recipientCommitment, _feeStore);
  }
}

/// @notice Pool's deposit entrypoint: admits only SIPAs the SIPAFactory deployed, deducts the flat fee, forwards
///         the remainder into the registered Portal, and pays the relayer that fee — the Pool keeps nothing.
///         Exercises the real `OxidePortal.deposit` rail end to end.
contract PoolDepositTest is OxidePortalBase {
  address internal relayer = makeAddr("relayer");
  bytes32 internal constant RECIPIENT_HASH = keccak256("recipient");
  uint256 internal constant DEPOSIT_AMOUNT = 100 ether;
  uint256 internal fee;

  function setUp() public override {
    super.setUp();
    _initialize();
    fee = feeStore.depositFee(IERC20(address(underlying)));
  }

  function test_depositFeeIsFlatQuarterOfDai() external view {
    assertEq(feeStore.depositFee(IERC20(address(underlying))), 25e16);
  }

  function test_zeroFeeStoreForwardsFullBalanceAndPaysNoFee() external {
    // A blessed implementation carrying a zero-fee store instead of the canonical one.
    address zeroFee = address(new ZeroFeeStore());
    DepositSIPA zeroFeeImplementation = new DepositSIPA(IDepositPool(address(pool)), zeroFee);
    RegistrationSIPA zeroFeeRegistration = new RegistrationSIPA(IDepositPool(address(pool)), zeroFee);
    vm.startPrank(OWNER);
    sipaFactory.bless(address(zeroFeeImplementation));
    sipaFactory.bless(address(zeroFeeRegistration));
    vm.stopPrank();
    DepositSIPA sipa = _sipaOf(address(zeroFeeImplementation), "zeroFeeRecovery");
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    vm.expectEmit(true, true, true, true, address(sipa));
    emit SIPABase.Sweep(0, DEPOSIT_AMOUNT);
    sipa.sweep(address(underlying), relayer, _depositIntent(), "");

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT);
    // No fee and the unconfigured manager grants no subsidy: relayer unpaid, Pool keeps nothing.
    assertEq(underlying.balanceOf(address(pool)), 0);
    assertEq(underlying.balanceOf(relayer), 0);
    assertEq(underlying.balanceOf(address(sipa)), 0);
  }

  function test_feePaidEntirelyToRelayerPoolKeepsNothing() external {
    DepositSIPA sipa = _sipa();
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    sipa.sweep(address(underlying), relayer, _depositIntent(), "");

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - fee);
    // The whole fee ships to the relayer; the Pool skims nothing.
    assertEq(underlying.balanceOf(relayer), fee);
    assertEq(underlying.balanceOf(address(pool)), 0);
  }

  function test_depositPaysOnlyTheFeeWhateverManagerIsNamed() external {
    // The Pool never reaches for the named manager's reserve. A sweep earns a subsidy by going through
    // `DepositSubsidyManager.sweepForSubsidy`, which is the only thing that measures what the sweep cost.
    DepositSIPA sipa = _sipa();
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    address named = makeAddr("wellFundedManager");
    underlying.mint(named, 3 ether);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    sipa.sweep(address(underlying), relayer, _depositIntent(), "");

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - fee);
    assertEq(underlying.balanceOf(relayer), fee);
    assertEq(underlying.balanceOf(address(pool)), 0);
    assertEq(underlying.balanceOf(named), 3 ether, "the named manager is untouched");
  }

  function test_bareSweepPaysTheFeeAndDrawsNoSubsidy() external {
    // The deposit path pays the fee and stops. Nothing inside it could price a sweep anyway: the intent's work
    // has already run by the time the Pool is reached.
    DepositSIPA sipa = _sipa();
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    vm.fee(4e8);
    MockV3Aggregator aggregator = new MockV3Aggregator(8, 2500e8);
    DepositSubsidyManager sm = new DepositSubsidyManager(OWNER, address(portal), aggregator);
    vm.prank(OWNER);
    sm.setDepositConfig(uint128(fee), type(uint128).max, uint128(fee), 1);
    underlying.mint(address(sm), 100 ether);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    sipa.sweep(address(underlying), relayer, _depositIntent(), "");

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - fee);
    assertEq(underlying.balanceOf(relayer), fee, "a bare sweep pays the fee and nothing more");
    assertEq(underlying.balanceOf(address(sm)), 100 ether, "the budget is untouched");
    assertEq(underlying.balanceOf(address(pool)), 0);
  }

  function test_sweepWithoutASubsidyManagerStillBridges() external {
    // The Pool has no use for the argument, so naming nothing costs the sweep only its subsidy.
    DepositSIPA sipa = _sipa();
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    sipa.sweep(address(underlying), relayer, _depositIntent(), "");

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - fee);
    assertEq(underlying.balanceOf(relayer), fee);
  }

  function test_revertsWhenAmountBelowFee() external {
    DepositSIPA sipa = _sipa();
    underlying.mint(address(sipa), fee - 1);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__DepositBelowFee.selector, fee - 1, fee));
    sipa.sweep(address(underlying), relayer, _depositIntent(), "");
  }

  function test_revertsWhenAmountEqualsFee() external {
    DepositSIPA sipa = _sipa();
    underlying.mint(address(sipa), fee);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__DepositBelowFee.selector, fee, fee));
    sipa.sweep(address(underlying), relayer, _depositIntent(), "");
  }

  /// @dev An implementation refuses a zero fee store at construction, which is what keeps the Pool's own guard
  ///      unreachable in practice.
  function test_implementationRefusesAZeroFeeStore() external {
    vm.expectRevert(Errors.SIPA__ZeroDepositFeeStore.selector);
    new DepositSIPA(IDepositPool(address(pool)), address(0));
  }

  function test_relayedDepositRevertsForUnregisteredToken() external {
    DepositSIPA sipa = _sipa();
    TestERC20 other = new TestERC20("Other", "OTH", address(this));
    other.mint(address(sipa), DEPOSIT_AMOUNT);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__NoPortalForToken.selector, address(other)));
    sipa.sweep(address(other), relayer, _depositIntent(), "");
  }

  // ─── only a factory-deployed SIPA may deposit ───

  function test_revertsForCallerThatIsNotASIPA() external {
    underlying.mint(address(this), DEPOSIT_AMOUNT);
    underlying.approve(address(pool), type(uint256).max);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__CallerNotSIPA.selector, address(this)));
    pool.relayedDeposit(address(underlying), relayer, DEPOSIT_AMOUNT, RECIPIENT_HASH, address(feeStore));
  }

  /// @dev An impostor picks its own code but not its own address: a byte-identical clone from another deployer
  ///      lands somewhere else, which is why re-deriving the address from the caller's code cannot be faked.
  function test_revertsForIdenticalCloneNotDeployedByTheFactory() external {
    bytes memory args = abi.encode(
      SIPABase.Args({
        intentHash: keccak256(_depositIntent()),
        recoveryAddress: makeAddr("recovery"),
        rollupVersion: ROLLUP_VERSION,
        resweepable: true
      })
    );
    DepositSIPA impostor =
      DepositSIPA(Clones.cloneDeterministicWithImmutableArgs(address(depositSIPAImplementation), args, bytes32(0)));
    underlying.mint(address(impostor), DEPOSIT_AMOUNT);

    assertEq(address(impostor).code, address(_sipa()).code, "clone code must be identical");
    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__CallerNotSIPA.selector, address(impostor)));
    impostor.sweep(address(underlying), relayer, _depositIntent(), "");
  }

  function test_revertsForEOACaller() external {
    address eoa = makeAddr("eoa");
    underlying.mint(eoa, DEPOSIT_AMOUNT);
    vm.startPrank(eoa);
    underlying.approve(address(pool), type(uint256).max);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__CallerNotSIPA.selector, eoa));
    pool.relayedDeposit(address(underlying), relayer, DEPOSIT_AMOUNT, RECIPIENT_HASH, address(feeStore));
    vm.stopPrank();
  }

  /// @dev The factory as deployer is not enough: the caller's address is re-derived from the SIPA implementation
  ///      and the args in the caller's own code, so a factory create2 deployment of any other code is rejected.
  function test_revertsForFactoryDeployedNonSIPAContract() external {
    bytes memory code = type(FactoryDeployedNonSIPA).runtimeCode;
    bytes memory initCode = abi.encodePacked(hex"61", uint16(code.length), hex"3d81600a3d39f3", code);
    address caller = Create2.computeAddress(bytes32(0), keccak256(initCode), address(sipaFactory));
    vm.etch(caller, code);
    underlying.mint(caller, DEPOSIT_AMOUNT);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__CallerNotSIPA.selector, caller));
    FactoryDeployedNonSIPA(caller)
      .deposit(
        IDepositPool(address(pool)),
        IERC20(address(underlying)),
        relayer,
        DEPOSIT_AMOUNT,
        RECIPIENT_HASH,
        address(feeStore)
      );
  }

  function test_rollupVersionMatchesPinnedRollup() external view {
    assertEq(pool.rollupVersion(), ROLLUP_VERSION);
  }

  /// @dev A deposit intent commits to its recipient: intentData is the recipient commitment, intentHash its keccak.
  function _depositIntent() internal pure returns (bytes memory) {
    return abi.encode(RECIPIENT_HASH);
  }

  /// @dev A factory-deployed deposit SIPA. The recovery address is the only arg a test varies, so it is what keeps
  ///      clone addresses distinct across calls.
  function _sipa() internal returns (DepositSIPA) {
    return _sipa("recovery");
  }

  function _sipa(string memory _recoveryLabel) internal returns (DepositSIPA) {
    return _sipaOf(address(depositSIPAImplementation), _recoveryLabel);
  }

  function _sipaOf(address _implementation, string memory _recoveryLabel) internal returns (DepositSIPA) {
    return DepositSIPA(
      sipaFactory.deploySIPA(
        _implementation, keccak256(_depositIntent()), makeAddr(_recoveryLabel), ROLLUP_VERSION, true
      )
    );
  }
}
