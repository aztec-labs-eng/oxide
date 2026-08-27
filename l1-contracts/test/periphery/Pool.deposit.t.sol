// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {DepositFeeStore} from "@periphery/DepositFeeStore.sol";
import {Resolver} from "@periphery/Resolver.sol";
import {SIPAFactory} from "@periphery/SIPAFactory.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {DepositSIPA} from "@periphery/DepositSIPA.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {DepositSubsidyManager} from "@periphery/DepositSubsidyManager.sol";
import {IDepositSubsidyManager} from "@periphery/interfaces/IDepositSubsidyManager.sol";
import {IDepositFeeStore} from "@periphery/interfaces/IDepositFeeStore.sol";
import {IDepositPool} from "@periphery/interfaces/IDepositPool.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Create2} from "@openzeppelin/contracts/utils/Create2.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {Errors} from "@periphery/Errors.sol";

/// @dev Deposit subsidy manager that grants a fixed top-up and actually pays it out, so the subsidy path can
///      be exercised without configuring the production manager.
contract FundedSubsidyManager is IDepositSubsidyManager {
  uint256 internal immutable SUBSIDY;

  constructor(uint256 _subsidy) {
    SUBSIDY = _subsidy;
  }

  function depositSubsidy(address, IERC20, uint256) external view returns (uint256) {
    return SUBSIDY;
  }

  function release(IERC20 _token, uint256 _amount, address _to) external {
    _token.transfer(_to, _amount);
  }
}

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
    address _subsidyManager,
    address _feeStore
  ) external {
    _token.approve(address(_pool), _amount);
    _pool.relayedDeposit(address(_token), _relayer, _amount, _recipientCommitment, _subsidyManager, _feeStore);
  }
}

/// @notice Pool's deposit entrypoint: admits only SIPAs the SIPAFactory deployed, deducts the flat fee,
///         forwards the remainder into the registered Portal, and pays the relayer the sender-funded fee plus a
///         subsidy-manager-decided top-up — the Pool keeps nothing. Exercises the real `OxidePortal.deposit`
///         rail end to end.
contract PoolDepositTest is OxidePortalBase {
  address internal relayer = makeAddr("relayer");
  bytes32 internal constant RECIPIENT_HASH = keccak256("recipient");
  uint256 internal constant DEPOSIT_AMOUNT = 100 ether;
  DepositFeeStore internal feeStore;
  uint256 internal fee;

  function setUp() public override {
    super.setUp();
    _initialize();
    feeStore = new DepositFeeStore();
    fee = feeStore.depositFee(IERC20(address(underlying)));
  }

  function test_depositFeeIsFlatQuarterOfDai() external view {
    assertEq(feeStore.depositFee(IERC20(address(underlying))), 25e16);
  }

  function test_zeroFeeStoreForwardsFullBalanceAndPaysNoFee() external {
    DepositSIPA sipa = _sipa(address(new ZeroFeeStore()));
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    vm.expectEmit(true, true, true, true, address(sipa));
    emit SIPABase.Sweep(0, DEPOSIT_AMOUNT);
    sipa.sweep(address(underlying), relayer, address(depositSubsidyManager), _depositIntent(), "");

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT);
    // No fee and the unconfigured manager grants no subsidy: relayer unpaid, Pool keeps nothing.
    assertEq(underlying.balanceOf(address(pool)), 0);
    assertEq(underlying.balanceOf(relayer), 0);
    assertEq(underlying.balanceOf(address(sipa)), 0);
  }

  function test_feePaidEntirelyToRelayerPoolKeepsNothing() external {
    DepositSIPA sipa = _sipa(address(feeStore));
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    sipa.sweep(address(underlying), relayer, address(depositSubsidyManager), _depositIntent(), "");

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - fee);
    // The whole fee ships to the relayer; the Pool skims nothing.
    assertEq(underlying.balanceOf(relayer), fee);
    assertEq(underlying.balanceOf(address(pool)), 0);
  }

  function test_subsidyManagerTopsUpRelayer() external {
    DepositSIPA sipa = _sipa(address(feeStore));
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    FundedSubsidyManager funded = new FundedSubsidyManager(3 ether);
    underlying.mint(address(funded), 3 ether);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    sipa.sweep(address(underlying), relayer, address(funded), _depositIntent(), "");

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - fee);
    assertEq(underlying.balanceOf(relayer), fee + 3 ether);
    assertEq(underlying.balanceOf(address(pool)), 0);
    assertEq(underlying.balanceOf(address(funded)), 0);
  }

  function test_realSubsidyManagerPaysGasPricedSubsidy() external {
    DepositSIPA sipa = _sipa(address(feeStore));
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    // 0.4 gwei basefee with the 8-dec 2500e8 feed and 18-dec token makes the gas leg exactly
    // CHEAPEST_SIPA_SWEEP_GAS * 1e12; +approximateMinProfit − fee cancels at equal values.
    vm.fee(4e8);
    MockV3Aggregator aggregator = new MockV3Aggregator(8, 2500e8);
    DepositSubsidyManager sm = new DepositSubsidyManager(OWNER, address(portal), aggregator);
    vm.prank(OWNER);
    sm.setDepositConfig(uint128(fee), type(uint128).max, uint128(fee));
    uint256 subsidy = uint256(OxideConstants.CHEAPEST_SIPA_SWEEP_GAS) * 1e12;
    underlying.mint(address(sm), subsidy);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    sipa.sweep(address(underlying), relayer, address(sm), _depositIntent(), "");

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - fee);
    assertEq(underlying.balanceOf(relayer), fee + subsidy);
    assertEq(underlying.balanceOf(address(sm)), 0);
    assertEq(underlying.balanceOf(address(pool)), 0);
  }

  function test_revertsWithoutSubsidyManager() external {
    DepositSIPA sipa = _sipa(address(feeStore));
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);

    vm.expectRevert(Errors.Pool__MissingSubsidyManager.selector);
    sipa.sweep(address(underlying), relayer, address(0), _depositIntent(), "");
  }

  function test_revertsWhenAmountBelowFee() external {
    DepositSIPA sipa = _sipa(address(feeStore));
    underlying.mint(address(sipa), fee - 1);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__DepositBelowFee.selector, fee - 1, fee));
    sipa.sweep(address(underlying), relayer, address(depositSubsidyManager), _depositIntent(), "");
  }

  function test_revertsWhenAmountEqualsFee() external {
    DepositSIPA sipa = _sipa(address(feeStore));
    underlying.mint(address(sipa), fee);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__DepositBelowFee.selector, fee, fee));
    sipa.sweep(address(underlying), relayer, address(depositSubsidyManager), _depositIntent(), "");
  }

  function test_revertsWithoutDepositFeeStore() external {
    DepositSIPA sipa = _sipa(address(0));
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);

    vm.expectRevert(Errors.Pool__MissingDepositFeeStore.selector);
    sipa.sweep(address(underlying), relayer, address(depositSubsidyManager), _depositIntent(), "");
  }

  function test_relayedDepositRevertsForUnregisteredToken() external {
    DepositSIPA sipa = _sipa(address(feeStore));
    TestERC20 other = new TestERC20("Other", "OTH", address(this));
    other.mint(address(sipa), DEPOSIT_AMOUNT);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__NoPortalForToken.selector, address(other)));
    sipa.sweep(address(other), relayer, address(depositSubsidyManager), _depositIntent(), "");
  }

  // ─── only a factory-deployed SIPA may deposit ───

  function test_revertsForCallerThatIsNotASIPA() external {
    underlying.mint(address(this), DEPOSIT_AMOUNT);
    underlying.approve(address(pool), type(uint256).max);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__CallerNotSIPA.selector, address(this)));
    pool.relayedDeposit(
      address(underlying), relayer, DEPOSIT_AMOUNT, RECIPIENT_HASH, address(depositSubsidyManager), address(feeStore)
    );
  }

  /// @dev An impostor picks its own code but not its own address: a byte-identical clone from another deployer
  ///      lands somewhere else, which is why re-deriving the address from the caller's code cannot be faked.
  function test_revertsForIdenticalCloneNotDeployedByTheFactory() external {
    bytes memory args = abi.encode(
      SIPABase.Args({
        intentHash: keccak256(_depositIntent()),
        recoveryAddress: makeAddr("recovery"),
        rollupVersion: ROLLUP_VERSION,
        depositPool: IDepositPool(address(pool)),
        depositFeeStore: address(feeStore),
        resweepable: true
      })
    );
    DepositSIPA impostor = DepositSIPA(
      Clones.cloneDeterministicWithImmutableArgs(sipaFactory.depositSIPAImplementation(), args, bytes32(0))
    );
    underlying.mint(address(impostor), DEPOSIT_AMOUNT);

    assertEq(address(impostor).code, address(_sipa(address(feeStore))).code, "clone code must be identical");
    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__CallerNotSIPA.selector, address(impostor)));
    impostor.sweep(address(underlying), relayer, address(depositSubsidyManager), _depositIntent(), "");
  }

  function test_revertsForEOACaller() external {
    address eoa = makeAddr("eoa");
    underlying.mint(eoa, DEPOSIT_AMOUNT);
    vm.startPrank(eoa);
    underlying.approve(address(pool), type(uint256).max);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__CallerNotSIPA.selector, eoa));
    pool.relayedDeposit(
      address(underlying), relayer, DEPOSIT_AMOUNT, RECIPIENT_HASH, address(depositSubsidyManager), address(feeStore)
    );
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
        address(depositSubsidyManager),
        address(feeStore)
      );
  }

  // ─── the gate follows the permanent factory, not the swappable module ───

  /// @dev The registry's module pointer is one owner call away from moving, and a module built against another
  ///      factory authenticates nothing this environment deployed. `updateResolver` now refuses to install one, so
  ///      the pointer is mocked here to assert the other half: the sweep gate never reads it, so no module swap can
  ///      strand a funded SIPA mid-flight.
  function test_sweepIgnoresResolverPointer() external {
    DepositSIPA sipa = _sipa(address(feeStore));
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    Resolver foreign = new Resolver(accountRegistry, new SIPAFactory(OWNER), resolverVerifier);
    vm.mockCall(address(accountRegistry), abi.encodeWithSignature("latestResolver()"), abi.encode(foreign));

    sipa.sweep(address(underlying), relayer, address(depositSubsidyManager), _depositIntent(), "");

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - fee);
  }

  /// @dev A later intent ships as a new implementation blessed on the permanent factory. Its clones sweep even
  ///      though the registry's current module was built before that implementation existed and derives nothing
  ///      against it — the append-only blessed set, not the module, decides.
  function test_newIntentSweepsAfterResolverRotation() external {
    address laterImpl = address(new DepositSIPA());
    vm.prank(OWNER);
    sipaFactory.addSIPAImplementation(laterImpl);

    DepositSIPA sipa = DepositSIPA(
      sipaFactory.deploySIPA(
        laterImpl,
        keccak256(_depositIntent()),
        makeAddr("recovery"),
        ROLLUP_VERSION,
        address(pool),
        address(feeStore),
        true
      )
    );
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    Resolver newModule = new Resolver(accountRegistry, sipaFactory, resolverVerifier);
    vm.prank(OWNER);
    accountRegistry.updateResolver(address(newModule));

    sipa.sweep(address(underlying), relayer, address(depositSubsidyManager), _depositIntent(), "");

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - fee);
  }

  function test_rollupVersionMatchesPinnedRollup() external view {
    assertEq(pool.rollupVersion(), ROLLUP_VERSION);
  }

  /// @dev A deposit intent commits to its recipient: intentData is the recipient commitment, intentHash its keccak.
  function _depositIntent() internal pure returns (bytes memory) {
    return abi.encode(RECIPIENT_HASH);
  }

  /// @dev A factory-deployed deposit SIPA bound to `_feeStore`. Distinct fee stores yield distinct clone addresses,
  ///      so each test gets its own.
  function _sipa(address _feeStore) internal returns (DepositSIPA) {
    return DepositSIPA(
      sipaFactory.deploySIPA(
        sipaFactory.depositSIPAImplementation(),
        keccak256(_depositIntent()),
        makeAddr("recovery"),
        ROLLUP_VERSION,
        address(pool),
        _feeStore,
        true
      )
    );
  }
}
