// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IFeeJuicePortal} from "@aztec/core/interfaces/IFeeJuicePortal.sol";
import {IHaveVersion, IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {IV4Router} from "@uniswap/v4-periphery/src/interfaces/IV4Router.sol";
import {FPCFunderBOLD} from "@periphery/fpc_funder/FPCFunderBOLD.sol";
import {FPCFunderTestnet} from "@periphery/fpc_funder/FPCFunderTestnet.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {Errors} from "@periphery/Errors.sol";
import {MockRegistry} from "@test/fixtures/MockRegistry.sol";
import {MockRollup} from "@test/fixtures/MockRollup.sol";

interface IMintable {
  function mint(address _to, uint256 _amount) external;
}

/// @dev Bare ERC20 with a free mint and no constructor-set storage, so its runtime code can be `vm.etch`ed at
///      fixed addresses (the mainnet token constants, and low/high addresses that pin currency ordering).
contract MintableToken {
  mapping(address account => uint256 balance) public balanceOf;
  mapping(address owner => mapping(address spender => uint256 amount)) public allowance;

  function mint(address _to, uint256 _amount) external {
    balanceOf[_to] += _amount;
  }

  function approve(address _spender, uint256 _amount) external returns (bool) {
    allowance[msg.sender][_spender] = _amount;
    return true;
  }

  function transfer(address _to, uint256 _amount) external returns (bool) {
    balanceOf[msg.sender] -= _amount;
    balanceOf[_to] += _amount;
    return true;
  }

  function transferFrom(address _from, address _to, uint256 _amount) external returns (bool) {
    allowance[_from][msg.sender] -= _amount;
    balanceOf[_from] -= _amount;
    balanceOf[_to] += _amount;
    return true;
  }
}

contract MockCurvePool {
  IERC20 public immutable TOKEN_IN;
  address public immutable TOKEN_OUT;

  constructor(IERC20 _tokenIn, address _tokenOut) {
    TOKEN_IN = _tokenIn;
    TOKEN_OUT = _tokenOut;
  }

  function exchange(int128, int128, uint256 _dx, uint256, address _receiver) external returns (uint256) {
    TOKEN_IN.transferFrom(msg.sender, address(this), _dx);
    IMintable(TOKEN_OUT).mint(_receiver, _dx);
    return _dx;
  }
}

/// @dev Records `execute` calls and mints `TOKEN_OUT` to the caller 1:1 against the input it received — the
///      `TOKEN_IN` balance pre-transferred to it plus the call's ETH value.
contract MockUniversalRouter {
  address public immutable TOKEN_IN;
  address public immutable TOKEN_OUT;
  bytes public lastCommands;
  uint256 public lastValue;
  bytes[] internal $inputs;

  constructor(address _tokenIn, address _tokenOut) {
    TOKEN_IN = _tokenIn;
    TOKEN_OUT = _tokenOut;
  }

  function inputAt(uint256 _i) external view returns (bytes memory) {
    return $inputs[_i];
  }

  function inputCount() external view returns (uint256) {
    return $inputs.length;
  }

  function execute(bytes calldata _commands, bytes[] calldata _inputs, uint256) external payable {
    lastCommands = _commands;
    lastValue = msg.value;
    delete $inputs;
    for (uint256 i = 0; i < _inputs.length; i++) {
      $inputs.push(_inputs[i]);
    }
    uint256 amountIn = TOKEN_IN == address(0) ? 0 : IERC20(TOKEN_IN).balanceOf(address(this));
    IMintable(TOKEN_OUT).mint(msg.sender, amountIn + msg.value);
  }
}

contract MockPullFeeJuicePortal {
  IERC20 public immutable UNDERLYING;
  bytes32 public lastTo;
  uint256 public lastAmount;
  bytes32 public lastSecretHash;

  constructor(IERC20 _underlying) {
    UNDERLYING = _underlying;
  }

  function depositToAztecPublic(bytes32 _to, uint256 _amount, bytes32 _secretHash) external returns (bytes32, uint256) {
    UNDERLYING.transferFrom(msg.sender, address(this), _amount);
    lastTo = _to;
    lastAmount = _amount;
    lastSecretHash = _secretHash;
    return (bytes32(uint256(0xAB)), 7);
  }
}

abstract contract FPCFunderBase is Test {
  bytes32 internal constant BENEFICIARY = bytes32(uint256(0xFBC));
  uint256 internal constant ROLLUP_VERSION = 7;

  /// @dev Fixed fee-asset address, so tests can pin currency ordering against it.
  address internal constant FEE_ASSET = address(0x2222);

  uint256 internal constant CONTRACT_BALANCE = 1 << 255;

  // Mirrors of FPCFunder's bounty / minimum-balance config.
  uint256 internal constant MIN_FUNDABLE_BALANCE = 100e18;
  uint256 internal constant MIN_BOUNTY_BPS = 50;
  uint256 internal constant MAX_BOUNTY_BPS = 500;
  uint256 internal constant BOUNTY_RAMP_DURATION = 4 hours;

  MintableToken internal feeAsset;
  MockPullFeeJuicePortal internal feeJuicePortal;
  MockRollup internal rollup;
  MockRegistry internal registry;

  event Funded(uint256 feeAssetAmount, uint256 bounty, bytes32 key, uint256 index);

  function setUp() public virtual {
    vm.etch(FEE_ASSET, address(new MintableToken()).code);
    feeAsset = MintableToken(FEE_ASSET);
    feeJuicePortal = new MockPullFeeJuicePortal(IERC20(FEE_ASSET));

    rollup = new MockRollup();
    rollup.setFeeAsset(IERC20(FEE_ASSET));
    rollup.setFeeAssetPortal(IFeeJuicePortal(address(feeJuicePortal)));
    registry = new MockRegistry();
    registry.setRollup(ROLLUP_VERSION, IHaveVersion(address(rollup)));
  }

  /// @dev The v4 leg settles the router's whole `_currencyIn` balance, swaps the open delta, and takes the fee
  ///      asset. Byte values are asserted as literals on purpose — an independent check of the imported constants.
  function _assertV4Input(bytes memory _input, address _currencyIn, uint24 _fee, int24 _tickSpacing, address _hooks)
    internal
    pure
  {
    (bytes memory actions, bytes[] memory params) = abi.decode(_input, (bytes, bytes[]));
    assertEq(actions, abi.encodePacked(uint8(0x0b), uint8(0x06), uint8(0x0f))); // SETTLE, SWAP_EXACT_IN_SINGLE,
      // TAKE_ALL

    (address settleCurrency, uint256 settleAmount, bool payerIsUser) = abi.decode(params[0], (address, uint256, bool));
    assertEq(settleCurrency, _currencyIn);
    assertEq(settleAmount, CONTRACT_BALANCE);
    assertFalse(payerIsUser);

    bool zeroForOne = _currencyIn < FEE_ASSET;
    IV4Router.ExactInputSingleParams memory swapParams = abi.decode(params[1], (IV4Router.ExactInputSingleParams));
    assertEq(Currency.unwrap(swapParams.poolKey.currency0), zeroForOne ? _currencyIn : FEE_ASSET);
    assertEq(Currency.unwrap(swapParams.poolKey.currency1), zeroForOne ? FEE_ASSET : _currencyIn);
    assertEq(swapParams.poolKey.fee, _fee);
    assertEq(swapParams.poolKey.tickSpacing, _tickSpacing);
    assertEq(address(swapParams.poolKey.hooks), _hooks);
    assertEq(swapParams.zeroForOne, zeroForOne);
    assertEq(swapParams.amountIn, 0); // open delta: the credit the settle just created

    (address takeCurrency, uint256 takeMin) = abi.decode(params[2], (address, uint256));
    assertEq(takeCurrency, FEE_ASSET);
    assertEq(takeMin, 0);
  }
}

contract FPCFunderTestnetTest is FPCFunderBase {
  /// @dev Below `FEE_ASSET`, so the default suite covers the `zeroForOne` ordering.
  address internal constant TOKEN_IN = address(0x1111);

  // Mirrors of FPCFunderTestnet's pinned route constants; the router mock is `vm.etch`ed at the Sepolia address.
  address internal constant UNIVERSAL_ROUTER = 0xB0C89059d7190EDb17eFF19829cc009cEe923916;
  uint24 internal constant POOL_FEE = 2500;
  int24 internal constant POOL_TICK_SPACING = 25;

  MintableToken internal tokenIn;
  MockUniversalRouter internal universalRouter;
  FPCFunderTestnet internal funder;

  function setUp() public override {
    super.setUp();
    vm.etch(TOKEN_IN, address(new MintableToken()).code);
    tokenIn = MintableToken(TOKEN_IN);
    vm.etch(UNIVERSAL_ROUTER, address(new MockUniversalRouter(TOKEN_IN, FEE_ASSET)).code);
    universalRouter = MockUniversalRouter(UNIVERSAL_ROUTER);
    funder = _deployFunder(TOKEN_IN);
  }

  function _deployFunder(address _tokenIn) internal returns (FPCFunderTestnet) {
    return new FPCFunderTestnet(IRegistry(address(registry)), ROLLUP_VERSION, BENEFICIARY, IERC20(_tokenIn));
  }

  function test_GivenZeroBeneficiary_WhenConstructed() external {
    vm.expectRevert(Errors.FPCFunder__ZeroBeneficiary.selector);
    new FPCFunderTestnet(IRegistry(address(registry)), ROLLUP_VERSION, bytes32(0), IERC20(TOKEN_IN));
  }

  function test_ConstructorResolvesFeeAssetFromRollup() external view {
    assertEq(address(funder.FEE_ASSET()), FEE_ASSET);
    assertEq(address(funder.FEE_JUICE_PORTAL()), address(feeJuicePortal));
    assertEq(funder.L2_BENEFICIARY(), BENEFICIARY);
  }

  function test_GivenZeroBalances_WhenSwapAndDepositIsCalled() external {
    vm.expectRevert(abi.encodeWithSelector(Errors.FPCFunder__BalanceBelowMinimum.selector, 0, MIN_FUNDABLE_BALANCE));
    funder.swapAndDepositAsFeeJuice();
  }

  function test_GivenBalanceBelowMinimum_WhenSwapAndDepositIsCalled() external {
    tokenIn.mint(address(funder), MIN_FUNDABLE_BALANCE - 1);
    vm.expectRevert(
      abi.encodeWithSelector(
        Errors.FPCFunder__BalanceBelowMinimum.selector, MIN_FUNDABLE_BALANCE - 1, MIN_FUNDABLE_BALANCE
      )
    );
    funder.swapAndDepositAsFeeJuice();
  }

  function test_GivenTokenBalance_WhenSwapAndDepositIsCalled() external {
    uint256 amount = 200e18;
    // Call in the deployment block: the ramp is at its start, so the bounty is the minimum share.
    uint256 bounty = (amount * MIN_BOUNTY_BPS) / 10_000;
    uint256 swapped = amount - bounty;
    tokenIn.mint(address(funder), amount);

    vm.expectEmit(true, true, true, true, address(funder));
    emit Funded(swapped, bounty, bytes32(uint256(0xAB)), 7);

    funder.swapAndDepositAsFeeJuice();

    assertEq(feeAsset.balanceOf(address(feeJuicePortal)), swapped);
    assertEq(feeJuicePortal.lastTo(), BENEFICIARY);
    assertEq(feeJuicePortal.lastSecretHash(), OxideConstants.PORTAL_CONSTANT_SECRET_HASH);
    assertEq(tokenIn.balanceOf(address(this)), bounty);
    // The input token is pre-transferred to the router and settled from its balance, not via Permit2.
    assertEq(tokenIn.balanceOf(address(universalRouter)), swapped);
    assertEq(universalRouter.lastCommands(), abi.encodePacked(uint8(0x10)));
    assertEq(universalRouter.lastValue(), 0);
    _assertV4Input(universalRouter.inputAt(0), TOKEN_IN, POOL_FEE, POOL_TICK_SPACING, address(0));
  }

  function test_GivenElapsedRamp_WhenSwapAndDepositIsCalled() external {
    uint256 amount = 200e18;
    tokenIn.mint(address(funder), amount);
    // Past the end of the ramp the bounty stays capped at the maximum share.
    vm.warp(block.timestamp + 2 * BOUNTY_RAMP_DURATION);

    funder.swapAndDepositAsFeeJuice();

    assertEq(tokenIn.balanceOf(address(this)), (amount * MAX_BOUNTY_BPS) / 10_000);
  }

  function test_GivenHalfRamp_WhenSwapAndDepositIsCalled() external {
    uint256 amount = 200e18;
    tokenIn.mint(address(funder), amount);
    vm.warp(block.timestamp + BOUNTY_RAMP_DURATION / 2);

    funder.swapAndDepositAsFeeJuice();

    uint256 halfRampBps = MIN_BOUNTY_BPS + (MAX_BOUNTY_BPS - MIN_BOUNTY_BPS) / 2;
    assertEq(tokenIn.balanceOf(address(this)), (amount * halfRampBps) / 10_000);
  }

  function test_GivenPreviousSwapAndDeposit_WhenSwapAndDepositIsCalledAgain() external {
    uint256 amount = 200e18;
    tokenIn.mint(address(funder), amount);
    vm.warp(block.timestamp + BOUNTY_RAMP_DURATION);
    funder.swapAndDepositAsFeeJuice();
    uint256 paidAtMax = tokenIn.balanceOf(address(this));

    // The first call resets the ramp: a call in the same block pays the minimum share again.
    tokenIn.mint(address(funder), amount);
    funder.swapAndDepositAsFeeJuice();

    assertEq(tokenIn.balanceOf(address(this)) - paidAtMax, (amount * MIN_BOUNTY_BPS) / 10_000);
  }

  function test_QuoteBountyMatchesThePaidBounty() external {
    assertEq(address(funder.inputToken()), TOKEN_IN);

    tokenIn.mint(address(funder), MIN_FUNDABLE_BALANCE - 1);
    (uint256 balance, uint256 bounty) = funder.quoteBounty();
    assertEq(balance, MIN_FUNDABLE_BALANCE - 1);
    // Below the minimum the call reverts, so the quote is zero.
    assertEq(bounty, 0);

    tokenIn.mint(address(funder), 1 + 100e18);
    vm.warp(block.timestamp + BOUNTY_RAMP_DURATION / 2);
    (balance, bounty) = funder.quoteBounty();
    assertEq(balance, MIN_FUNDABLE_BALANCE + 100e18);

    funder.swapAndDepositAsFeeJuice();
    assertEq(tokenIn.balanceOf(address(this)), bounty);
  }

  function test_GivenTokenAboveFeeAsset_WhenSwapAndDepositIsCalled() external {
    // A token sorting above the fee asset flips the pool key ordering and the swap direction.
    address highToken = address(0x3333);
    vm.etch(highToken, address(new MintableToken()).code);
    vm.etch(UNIVERSAL_ROUTER, address(new MockUniversalRouter(highToken, FEE_ASSET)).code);
    FPCFunderTestnet highFunder = _deployFunder(highToken);
    uint256 amount = 200e18;
    MintableToken(highToken).mint(address(highFunder), amount);

    highFunder.swapAndDepositAsFeeJuice();

    assertEq(feeJuicePortal.lastAmount(), amount - (amount * MIN_BOUNTY_BPS) / 10_000);
    _assertV4Input(universalRouter.inputAt(0), highToken, POOL_FEE, POOL_TICK_SPACING, address(0));
  }
}

contract FPCFunderBOLDTest is FPCFunderBase {
  // Mirrors of FPCFunderBOLD's pinned route constants; mocks are `vm.etch`ed at these addresses.
  address internal constant BOLD = 0x6440f144b7e50D6a8439336510312d2F54beB01D;
  address internal constant USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
  address internal constant WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
  address internal constant BOLD_USDC_POOL = 0xEFc6516323FbD28e80B85A497B65A86243a54B3E;
  address internal constant UNIVERSAL_ROUTER = 0xCb640A86855f1A828c27241bA364348de28abe66;

  // The pinned ETH/AZTEC pool key.
  uint24 internal constant AZTEC_ETH_POOL_FEE = 500;
  int24 internal constant AZTEC_ETH_POOL_TICK_SPACING = 10;
  address internal constant AZTEC_ETH_POOL_HOOKS = 0xd53006d1e3110fD319a79AEEc4c527a0d265E080;

  MockUniversalRouter internal universalRouter;
  FPCFunderBOLD internal funder;

  function setUp() public override {
    super.setUp();

    vm.etch(BOLD, address(new MintableToken()).code);
    vm.etch(USDC, address(new MintableToken()).code);
    vm.etch(BOLD_USDC_POOL, address(new MockCurvePool(IERC20(BOLD), USDC)).code);
    vm.etch(UNIVERSAL_ROUTER, address(new MockUniversalRouter(USDC, FEE_ASSET)).code);
    universalRouter = MockUniversalRouter(UNIVERSAL_ROUTER);

    funder = new FPCFunderBOLD(IRegistry(address(registry)), ROLLUP_VERSION, BENEFICIARY);
  }

  function test_GivenBoldBalance_WhenSwapAndDepositIsCalled() external {
    uint256 amount = 200e18;
    // Call in the deployment block: the ramp is at its start, so the bounty is the minimum share.
    uint256 bounty = (amount * MIN_BOUNTY_BPS) / 10_000;
    uint256 swapped = amount - bounty;
    MintableToken(BOLD).mint(address(funder), amount);

    vm.expectEmit(true, true, true, true, address(funder));
    emit Funded(swapped, bounty, bytes32(uint256(0xAB)), 7);

    funder.swapAndDepositAsFeeJuice();

    assertEq(feeAsset.balanceOf(address(feeJuicePortal)), swapped);
    assertEq(feeJuicePortal.lastTo(), BENEFICIARY);
    assertEq(feeJuicePortal.lastSecretHash(), OxideConstants.PORTAL_CONSTANT_SECRET_HASH);
    assertEq(MintableToken(BOLD).balanceOf(address(funder)), 0);
    assertEq(MintableToken(BOLD).balanceOf(address(this)), bounty);
    // The curve output is pre-transferred to the router; the whole v3 -> unwrap -> v4 chain is one execute call.
    assertEq(MintableToken(USDC).balanceOf(address(universalRouter)), swapped);
    assertEq(universalRouter.lastValue(), 0);
    assertEq(universalRouter.lastCommands(), abi.encodePacked(uint8(0x00), uint8(0x0c), uint8(0x10)));

    (address v3Recipient, uint256 amountIn, uint256 minOut, bytes memory path, bool payerIsUser) =
      abi.decode(universalRouter.inputAt(0), (address, uint256, uint256, bytes, bool));
    assertEq(v3Recipient, address(2)); // maps to the router, so the WETH feeds the unwrap
    assertEq(amountIn, swapped);
    assertEq(minOut, 0);
    assertEq(path, abi.encodePacked(USDC, uint24(500), WETH));
    assertFalse(payerIsUser);

    (address unwrapRecipient, uint256 unwrapMin) = abi.decode(universalRouter.inputAt(1), (address, uint256));
    assertEq(unwrapRecipient, address(2)); // ETH stays in the router for the v4 settle
    assertEq(unwrapMin, 0);

    _assertV4Input(
      universalRouter.inputAt(2), address(0), AZTEC_ETH_POOL_FEE, AZTEC_ETH_POOL_TICK_SPACING, AZTEC_ETH_POOL_HOOKS
    );
  }

  function test_GivenZeroBalances_WhenSwapAndDepositIsCalled() external {
    vm.expectRevert(abi.encodeWithSelector(Errors.FPCFunder__BalanceBelowMinimum.selector, 0, MIN_FUNDABLE_BALANCE));
    funder.swapAndDepositAsFeeJuice();
  }
}
