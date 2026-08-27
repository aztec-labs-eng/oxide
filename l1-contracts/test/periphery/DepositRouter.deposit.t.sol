// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {DepositSIPA} from "@periphery/DepositSIPA.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {FeeLib} from "@periphery/FeeLib.sol";
import {DepositRouter} from "@periphery/DepositRouter.sol";
import {IDepositRouter} from "@periphery/interfaces/IDepositRouter.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Create2} from "@openzeppelin/contracts/utils/Create2.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {Errors} from "@periphery/Errors.sol";

/// @dev Stand-in for a hypothetical second create2 target embedded in the SIPAFactory: right deployer, but not
///      a clone of the SIPA implementation.
contract FactoryDeployedNonSIPA {
  function deposit(
    IDepositRouter _depositRouter,
    IERC20 _token,
    address _relayer,
    uint256 _amount,
    bytes32 _recipientCommitment
  ) external {
    _token.approve(address(_depositRouter), _amount);
    _depositRouter.relayedDeposit(address(_token), _relayer, _amount, _recipientCommitment);
  }
}

/// @notice DepositRouter's deposit entrypoint: admits only SIPAs the AccountRegistry deployed, deducts the flat fee,
///         forwards the remainder into the registered Portal, and pays the relayer the sender-funded fee — the
///         DepositRouter keeps nothing. Exercises the real `OxidePortal.deposit` rail end to end.
contract DepositRouterDepositTest is OxidePortalBase {
  address internal relayer = makeAddr("relayer");
  bytes32 internal constant RECIPIENT_HASH = keccak256("recipient");
  uint256 internal constant DEPOSIT_AMOUNT = 100 ether;
  uint256 internal fee;

  function setUp() public override {
    super.setUp();
    _initialize();
    fee = FeeLib.DEPOSIT_FEE;
  }

  function test_depositFeeIsFlatQuarterOfDai() external view {
    assertEq(fee, 25e16);
  }

  function test_feePaidEntirelyToRelayerPoolKeepsNothing() external {
    DepositSIPA sipa = _sipa();
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    sipa.sweep(address(underlying), relayer, address(0), _depositIntent(), "");

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - fee);
    // The whole fee ships to the relayer; the DepositRouter skims nothing.
    assertEq(underlying.balanceOf(relayer), fee);
    assertEq(underlying.balanceOf(address(depositRouter)), 0);
  }

  function test_GivenNonDefaultFee_WhenSwept_ThenConfiguredFeeIsPaid() external {
    uint256 customFee = 7 ether;
    DepositRouter customRouter =
      new DepositRouter(IRollup(address(rollup)), address(accountRegistry), IOxidePortal(address(portal)), customFee);
    DepositSIPA sipa = _sipa(customRouter);
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    sipa.sweep(address(underlying), relayer, address(0), _depositIntent(), "");

    assertEq(customRouter.DEPOSIT_FEE(), customFee);
    assertEq(underlying.balanceOf(relayer), customFee);
    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - customFee);
  }

  function test_GivenZeroFee_WhenSwept_ThenEntireAmountIsDeposited() external {
    DepositRouter customRouter =
      new DepositRouter(IRollup(address(rollup)), address(accountRegistry), IOxidePortal(address(portal)), 0);
    DepositSIPA sipa = _sipa(customRouter);
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    sipa.sweep(address(underlying), relayer, address(0), _depositIntent(), "");

    assertEq(underlying.balanceOf(relayer), 0);
    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT);
  }

  function test_revertsWhenAmountBelowFee() external {
    DepositSIPA sipa = _sipa();
    underlying.mint(address(sipa), fee - 1);

    vm.expectRevert(abi.encodeWithSelector(Errors.DepositRouter__DepositBelowFee.selector, fee - 1, fee));
    sipa.sweep(address(underlying), relayer, address(0), _depositIntent(), "");
  }

  function test_revertsWhenAmountEqualsFee() external {
    DepositSIPA sipa = _sipa();
    underlying.mint(address(sipa), fee);

    vm.expectRevert(abi.encodeWithSelector(Errors.DepositRouter__DepositBelowFee.selector, fee, fee));
    sipa.sweep(address(underlying), relayer, address(0), _depositIntent(), "");
  }

  function test_relayedDepositRevertsForUnregisteredToken() external {
    DepositSIPA sipa = _sipa();
    TestERC20 other = new TestERC20("Other", "OTH", address(this));
    other.mint(address(sipa), DEPOSIT_AMOUNT);

    vm.expectRevert(abi.encodeWithSelector(Errors.DepositRouter__NoPortalForToken.selector, address(other)));
    sipa.sweep(address(other), relayer, address(0), _depositIntent(), "");
  }

  // ─── only a factory-deployed SIPA may deposit ───

  function test_revertsForCallerThatIsNotASIPA() external {
    underlying.mint(address(this), DEPOSIT_AMOUNT);
    underlying.approve(address(depositRouter), type(uint256).max);

    vm.expectRevert(abi.encodeWithSelector(Errors.DepositRouter__CallerNotSIPA.selector, address(this)));
    depositRouter.relayedDeposit(address(underlying), relayer, DEPOSIT_AMOUNT, RECIPIENT_HASH);
  }

  /// @dev An impostor picks its own code but not its own address: a byte-identical clone from another deployer
  ///      lands somewhere else, which is why re-deriving the address from the caller's code cannot be faked.
  function test_revertsForIdenticalCloneNotDeployedByTheFactory() external {
    bytes memory args = abi.encode(
      SIPABase.Args({
        intentHash: keccak256(_depositIntent()),
        recoveryAddress: makeAddr("recovery"),
        rollupVersion: ROLLUP_VERSION,
        depositRouter: IDepositRouter(address(depositRouter)),
        resweepable: true
      })
    );
    DepositSIPA impostor = DepositSIPA(
      Clones.cloneDeterministicWithImmutableArgs(sipaFactory.depositSIPAImplementation(), args, bytes32(0))
    );
    underlying.mint(address(impostor), DEPOSIT_AMOUNT);

    assertEq(address(impostor).code, address(_sipa()).code, "clone code must be identical");
    vm.expectRevert(abi.encodeWithSelector(Errors.DepositRouter__CallerNotSIPA.selector, address(impostor)));
    impostor.sweep(address(underlying), relayer, address(0), _depositIntent(), "");
  }

  function test_revertsForEOACaller() external {
    address eoa = makeAddr("eoa");
    underlying.mint(eoa, DEPOSIT_AMOUNT);
    vm.startPrank(eoa);
    underlying.approve(address(depositRouter), type(uint256).max);

    vm.expectRevert(abi.encodeWithSelector(Errors.DepositRouter__CallerNotSIPA.selector, eoa));
    depositRouter.relayedDeposit(address(underlying), relayer, DEPOSIT_AMOUNT, RECIPIENT_HASH);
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

    vm.expectRevert(abi.encodeWithSelector(Errors.DepositRouter__CallerNotSIPA.selector, caller));
    FactoryDeployedNonSIPA(caller)
      .deposit(
        IDepositRouter(address(depositRouter)), IERC20(address(underlying)), relayer, DEPOSIT_AMOUNT, RECIPIENT_HASH
      );
  }

  function test_rollupVersionMatchesPinnedRollup() external view {
    assertEq(depositRouter.rollupVersion(), ROLLUP_VERSION);
  }

  /// @dev A deposit intent commits to its recipient: intentData is the recipient commitment, intentHash its keccak.
  function _depositIntent() internal pure returns (bytes memory) {
    return abi.encode(RECIPIENT_HASH);
  }

  /// @dev A factory-deployed deposit SIPA for this DepositRouter.
  function _sipa() internal returns (DepositSIPA) {
    return _sipa(depositRouter);
  }

  function _sipa(DepositRouter router) internal returns (DepositSIPA) {
    return DepositSIPA(
      sipaFactory.deploySIPA(
        sipaFactory.depositSIPAImplementation(),
        keccak256(_depositIntent()),
        makeAddr("recovery"),
        ROLLUP_VERSION,
        address(router),
        true
      )
    );
  }
}
