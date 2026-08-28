// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {DepositFeeStore} from "@periphery/DepositFeeStore.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {DepositSIPA} from "@periphery/DepositSIPA.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {DepositSubsidyManager} from "@periphery/DepositSubsidyManager.sol";
import {DepositGateway} from "@periphery/DepositGateway.sol";
import {IDepositSubsidyManager} from "@periphery/interfaces/IDepositSubsidyManager.sol";
import {IDepositFeeStore} from "@periphery/interfaces/IDepositFeeStore.sol";
import {IDepositPool} from "@periphery/interfaces/IDepositPool.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {IDepositSwapAdapter} from "@periphery/interfaces/IDepositSwapAdapter.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";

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

/// @dev The canonical store's fee is a nonzero constant; the Gateway's zero-fee branch stays reachable through
///      third-party stores like this one.
contract ZeroFeeStore is IDepositFeeStore {
  function depositFee(IERC20) external pure returns (uint256) {
    return 0;
  }
}

/// @dev A caller without protocol identity. It can route only tokens that it owns and approves.
contract PermissionlessDepositor {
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

contract StaticSwapAdapter is IDepositSwapAdapter {
  using SafeERC20 for IERC20;
  IERC20 public immutable INPUT_TOKEN;
  IERC20 public immutable OUTPUT_TOKEN;
  uint256 internal immutable OUTPUT_AMOUNT;

  constructor(IERC20 _inputToken, IERC20 _outputToken, uint256 _outputAmount) {
    INPUT_TOKEN = _inputToken;
    OUTPUT_TOKEN = _outputToken;
    OUTPUT_AMOUNT = _outputAmount;
  }

  function swap(uint256) public virtual returns (uint256) {
    OUTPUT_TOKEN.safeTransfer(msg.sender, OUTPUT_AMOUNT);
    return OUTPUT_AMOUNT;
  }
}

contract FalseReturnSwapAdapter is StaticSwapAdapter {
  constructor(IERC20 _inputToken, IERC20 _outputToken, uint256 _outputAmount)
    StaticSwapAdapter(_inputToken, _outputToken, _outputAmount)
  {}

  function swap(uint256 _amount) public override returns (uint256) {
    super.swap(_amount);
    return 0;
  }
}

contract ReenteringSwapAdapter is StaticSwapAdapter {
  bytes internal reentryData;
  bool public reentryRejected;

  constructor(IERC20 _inputToken, IERC20 _outputToken, uint256 _outputAmount)
    StaticSwapAdapter(_inputToken, _outputToken, _outputAmount)
  {}

  function setReentryData(bytes calldata _reentryData) external {
    reentryData = _reentryData;
  }

  function swap(uint256 _amount) public override returns (uint256) {
    (bool ok,) = msg.sender.call(reentryData);
    reentryRejected = !ok;
    return super.swap(_amount);
  }
}

/// @notice Gateway pulls caller-approved funds, deducts the flat fee, forwards the remainder, and pays the relayer.
contract DepositGatewayDepositTest is OxidePortalBase {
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
    // No fee and the unconfigured manager grants no subsidy: relayer unpaid, Gateway keeps nothing.
    assertEq(underlying.balanceOf(address(depositGateway)), 0);
    assertEq(underlying.balanceOf(relayer), 0);
    assertEq(underlying.balanceOf(address(sipa)), 0);
  }

  function test_feePaidEntirelyToRelayerGatewayKeepsNothing() external {
    DepositSIPA sipa = _sipa(address(feeStore));
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    sipa.sweep(address(underlying), relayer, address(depositSubsidyManager), _depositIntent(), "");

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - fee);
    // The whole fee ships to the relayer; the Gateway skims nothing.
    assertEq(underlying.balanceOf(relayer), fee);
    assertEq(underlying.balanceOf(address(depositGateway)), 0);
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
    assertEq(underlying.balanceOf(address(depositGateway)), 0);
    assertEq(underlying.balanceOf(address(funded)), 0);
  }

  function test_realSubsidyManagerPaysGasPricedSubsidy() external {
    DepositSIPA sipa = _sipa(address(feeStore));
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    // 0.4 gwei basefee with the 8-dec 2500e8 feed and 18-dec token makes the gas leg exactly
    // CHEAPEST_PERMISSIONLESS_DEPOSIT_GAS * 1e12; +approximateMinProfit − fee cancels at equal values.
    vm.fee(4e8);
    MockV3Aggregator aggregator = new MockV3Aggregator(8, 2500e8);
    DepositSubsidyManager sm = new DepositSubsidyManager(OWNER, depositGateway, aggregator);
    vm.prank(OWNER);
    sm.setDepositConfig(uint128(fee), type(uint128).max, uint128(fee));
    uint256 subsidy = uint256(OxideConstants.CHEAPEST_PERMISSIONLESS_DEPOSIT_GAS) * 1e12;
    underlying.mint(address(sm), subsidy);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    sipa.sweep(address(underlying), relayer, address(sm), _depositIntent(), "");

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - fee);
    assertEq(underlying.balanceOf(relayer), fee + subsidy);
    assertEq(underlying.balanceOf(address(sm)), 0);
    assertEq(underlying.balanceOf(address(depositGateway)), 0);
  }

  function test_revertsWithoutSubsidyManager() external {
    DepositSIPA sipa = _sipa(address(feeStore));
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);

    vm.expectRevert(Errors.DepositGateway__MissingSubsidyManager.selector);
    sipa.sweep(address(underlying), relayer, address(0), _depositIntent(), "");
  }

  function test_revertsWhenAmountBelowFee() external {
    DepositSIPA sipa = _sipa(address(feeStore));
    underlying.mint(address(sipa), fee - 1);

    vm.expectRevert(abi.encodeWithSelector(Errors.DepositGateway__DepositBelowFee.selector, fee - 1, fee));
    sipa.sweep(address(underlying), relayer, address(depositSubsidyManager), _depositIntent(), "");
  }

  function test_revertsWhenAmountEqualsFee() external {
    DepositSIPA sipa = _sipa(address(feeStore));
    underlying.mint(address(sipa), fee);

    vm.expectRevert(abi.encodeWithSelector(Errors.DepositGateway__DepositBelowFee.selector, fee, fee));
    sipa.sweep(address(underlying), relayer, address(depositSubsidyManager), _depositIntent(), "");
  }

  function test_revertsWithoutDepositFeeStore() external {
    DepositSIPA sipa = _sipa(address(0));
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);

    vm.expectRevert(Errors.DepositGateway__MissingDepositFeeStore.selector);
    sipa.sweep(address(underlying), relayer, address(depositSubsidyManager), _depositIntent(), "");
  }

  function test_relayedDepositRevertsForUnregisteredToken() external {
    DepositSIPA sipa = _sipa(address(feeStore));
    TestERC20 other = new TestERC20("Other", "OTH", address(this));
    other.mint(address(sipa), DEPOSIT_AMOUNT);

    vm.expectRevert(abi.encodeWithSelector(Errors.DepositGateway__UnsupportedToken.selector, address(other)));
    sipa.sweep(address(other), relayer, address(depositSubsidyManager), _depositIntent(), "");
  }

  // ─── permissionless callers ───

  function test_directCallerDepositsApprovedFunds() external {
    underlying.mint(address(this), DEPOSIT_AMOUNT);
    underlying.approve(address(depositGateway), type(uint256).max);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    depositGateway.relayedDeposit(
      address(underlying), relayer, DEPOSIT_AMOUNT, RECIPIENT_HASH, address(depositSubsidyManager), address(feeStore)
    );

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - fee);
    assertEq(underlying.balanceOf(relayer), fee);
    assertEq(underlying.balanceOf(address(depositGateway)), 0);
  }

  function test_eoaCallerDepositsApprovedFunds() external {
    address eoa = makeAddr("eoa");
    underlying.mint(eoa, DEPOSIT_AMOUNT);
    vm.startPrank(eoa);
    underlying.approve(address(depositGateway), type(uint256).max);

    depositGateway.relayedDeposit(
      address(underlying), relayer, DEPOSIT_AMOUNT, RECIPIENT_HASH, address(depositSubsidyManager), address(feeStore)
    );
    vm.stopPrank();

    assertEq(underlying.balanceOf(eoa), 0);
    assertEq(underlying.balanceOf(relayer), fee);
  }

  function test_unrecognizedContractDepositsOnlyItsFunds() external {
    PermissionlessDepositor depositor = new PermissionlessDepositor();
    underlying.mint(address(depositor), DEPOSIT_AMOUNT);

    depositor.deposit(
      IDepositPool(address(depositGateway)),
      IERC20(address(underlying)),
      relayer,
      DEPOSIT_AMOUNT,
      RECIPIENT_HASH,
      address(depositSubsidyManager),
      address(feeStore)
    );

    assertEq(underlying.balanceOf(address(depositor)), 0);
    assertEq(underlying.balanceOf(relayer), fee);
  }

  function test_rollupVersionMatchesPinnedRollup() external view {
    assertEq(depositGateway.rollupVersion(), ROLLUP_VERSION);
  }

  function test_constructorPinsPortalTokenAndRegistry() external view {
    assertEq(depositGateway.PORTAL(), address(portal));
    assertEq(address(depositGateway.TOKEN()), address(underlying));
    assertEq(depositGateway.ACCOUNT_REGISTRY(), address(accountRegistry));
  }

  function test_constructorRejectsZeroPortal() external {
    vm.expectRevert(Errors.DepositGateway__InvalidPortal.selector);
    new DepositGateway(IOxidePortal(address(0)), address(accountRegistry), new IDepositSwapAdapter[](0));
  }

  function test_constructorRejectsZeroRegistry() external {
    vm.expectRevert(Errors.DepositGateway__MissingAccountRegistry.selector);
    new DepositGateway(portal, address(0), new IDepositSwapAdapter[](0));
  }

  function test_constructorRejectsAdapterForDirectToken() external {
    IDepositSwapAdapter[] memory adapters = new IDepositSwapAdapter[](1);
    adapters[0] = new StaticSwapAdapter(IERC20(address(underlying)), IERC20(address(underlying)), 1);

    vm.expectRevert(Errors.DepositGateway__DirectTokenAdapter.selector);
    new DepositGateway(portal, address(accountRegistry), adapters);
  }

  function test_constructorRejectsAdapterWithoutCode() external {
    IDepositSwapAdapter[] memory adapters = new IDepositSwapAdapter[](1);
    adapters[0] = IDepositSwapAdapter(makeAddr("adapter"));

    vm.expectRevert(Errors.DepositGateway__InvalidAdapter.selector);
    new DepositGateway(portal, address(accountRegistry), adapters);
  }

  function test_constructorRejectsAdapterWithWrongOutput() external {
    TestERC20 sentToken = new TestERC20("Sent", "SNT", address(this));
    IDepositSwapAdapter[] memory adapters = new IDepositSwapAdapter[](1);
    adapters[0] = new StaticSwapAdapter(IERC20(address(sentToken)), IERC20(address(sentToken)), 1);

    vm.expectRevert(Errors.DepositGateway__WrongAdapterOutput.selector);
    new DepositGateway(portal, address(accountRegistry), adapters);
  }

  function test_constructorRejectsDuplicateAdapterToken() external {
    TestERC20 sentToken = new TestERC20("Sent", "SNT", address(this));
    IDepositSwapAdapter[] memory adapters = new IDepositSwapAdapter[](2);
    adapters[0] = new StaticSwapAdapter(IERC20(address(sentToken)), IERC20(address(underlying)), 1);
    adapters[1] = new StaticSwapAdapter(IERC20(address(sentToken)), IERC20(address(underlying)), 1);

    vm.expectRevert(Errors.DepositGateway__DuplicateAdapterToken.selector);
    new DepositGateway(portal, address(accountRegistry), adapters);
  }

  function test_constructorStoresImmutableAdapterRoute() external {
    TestERC20 sentToken = new TestERC20("Sent", "SNT", address(this));
    StaticSwapAdapter adapter = new StaticSwapAdapter(IERC20(address(sentToken)), IERC20(address(underlying)), 1);
    IDepositSwapAdapter[] memory adapters = new IDepositSwapAdapter[](1);
    adapters[0] = adapter;

    DepositGateway gateway = new DepositGateway(portal, address(accountRegistry), adapters);

    assertEq(address(gateway.$adapterForToken(address(sentToken))), address(adapter));
  }

  function test_adapterCannotReenterRelayedDeposit() external {
    TestERC20 sentToken = new TestERC20("Sent", "SNT", address(this));
    uint256 amount = 10 ether;
    ReenteringSwapAdapter adapter =
      new ReenteringSwapAdapter(IERC20(address(sentToken)), IERC20(address(underlying)), amount);
    IDepositSwapAdapter[] memory adapters = new IDepositSwapAdapter[](1);
    adapters[0] = adapter;
    DepositGateway gateway = new DepositGateway(portal, address(accountRegistry), adapters);
    sentToken.mint(address(this), amount);
    sentToken.approve(address(gateway), amount);
    underlying.mint(address(adapter), amount);
    adapter.setReentryData(
      abi.encodeCall(
        IDepositPool.relayedDeposit,
        (address(sentToken), relayer, amount, RECIPIENT_HASH, address(depositSubsidyManager), address(feeStore))
      )
    );

    gateway.relayedDeposit(
      address(sentToken), relayer, amount, RECIPIENT_HASH, address(depositSubsidyManager), address(feeStore)
    );

    assertTrue(adapter.reentryRejected());
  }

  function test_adapterCannotUseGatewayTokenDonationAsSwapOutput() external {
    TestERC20 sentToken = new TestERC20("Sent", "SNT", address(this));
    uint256 donation = 100 ether;
    uint256 output = 10 ether;
    StaticSwapAdapter adapter = new StaticSwapAdapter(IERC20(address(sentToken)), IERC20(address(underlying)), output);
    IDepositSwapAdapter[] memory adapters = new IDepositSwapAdapter[](1);
    adapters[0] = adapter;
    DepositGateway gateway = new DepositGateway(portal, address(accountRegistry), adapters);
    sentToken.mint(address(this), output);
    sentToken.approve(address(gateway), output);
    underlying.mint(address(gateway), donation);
    underlying.mint(address(adapter), output);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    gateway.relayedDeposit(
      address(sentToken), relayer, output, RECIPIENT_HASH, address(depositSubsidyManager), address(feeStore)
    );

    assertEq(underlying.balanceOf(address(gateway)), donation);
    assertEq(underlying.balanceOf(address(portal)) - portalBefore, output - fee);
  }

  function test_gatewayUsesMeasuredAdapterOutputWhenAdapterReturnsZero() external {
    TestERC20 sentToken = new TestERC20("Sent", "SNT", address(this));
    uint256 output = 10 ether;
    FalseReturnSwapAdapter adapter =
      new FalseReturnSwapAdapter(IERC20(address(sentToken)), IERC20(address(underlying)), output);
    IDepositSwapAdapter[] memory adapters = new IDepositSwapAdapter[](1);
    adapters[0] = adapter;
    DepositGateway gateway = new DepositGateway(portal, address(accountRegistry), adapters);
    sentToken.mint(address(this), output);
    sentToken.approve(address(gateway), output);
    underlying.mint(address(adapter), output);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    gateway.relayedDeposit(
      address(sentToken), relayer, output, RECIPIENT_HASH, address(depositSubsidyManager), address(feeStore)
    );

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, output - fee);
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
        address(depositGateway),
        _feeStore,
        true
      )
    );
  }
}
