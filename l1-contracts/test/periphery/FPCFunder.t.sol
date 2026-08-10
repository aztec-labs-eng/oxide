// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {Ownable} from "@oz/access/Ownable.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {IFeeJuicePortal} from "@aztec/core/interfaces/IFeeJuicePortal.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {FPCFunder} from "@periphery/FPCFunder.sol";
import {IFPCFunder} from "@periphery/interfaces/IFPCFunder.sol";
import {Currency, IHooks, IUniversalRouter, PathKey} from "@periphery/interfaces/uniswap/V4Types.sol";
import {Errors} from "@periphery/Errors.sol";

/// @dev Simulates the UniversalRouter's externally-visible effect on a V4_SWAP: pull the input token from the
///     caller (standing approval) and pay out a configured amount of the output token.
contract MockUniversalRouter {
  IERC20 public immutable TOKEN_IN;
  IERC20 public immutable TOKEN_OUT;
  uint256 public $amountOut;
  bytes public $lastCommands;
  uint256 public $pulledIn;

  constructor(IERC20 _tokenIn, IERC20 _tokenOut) {
    TOKEN_IN = _tokenIn;
    TOKEN_OUT = _tokenOut;
  }

  function setAmountOut(uint256 _amountOut) external {
    $amountOut = _amountOut;
  }

  function execute(bytes calldata commands, bytes[] calldata inputs, uint256) external payable {
    $lastCommands = commands;
    // Decode the single V4_SWAP input's ExactInputParams amountIn via the settle param (params[1]).
    (, bytes[] memory params) = abi.decode(inputs[0], (bytes, bytes[]));
    (, uint256 amountIn) = abi.decode(params[1], (Currency, uint256));
    $pulledIn = amountIn;
    TOKEN_IN.transferFrom(msg.sender, address(this), amountIn);
    TOKEN_OUT.transfer(msg.sender, $amountOut);
  }
}

/// @dev Records the Fee Juice deposit and pulls the deposited AZTEC like the real portal.
contract MockFeeJuicePortal {
  IERC20 public immutable TOKEN;
  bytes32 public $to;
  uint256 public $amount;
  bytes32 public $secretHash;
  uint256 public $calls;

  constructor(IERC20 _token) {
    TOKEN = _token;
  }

  function depositToAztecPublic(bytes32 _to, uint256 _amount, bytes32 _secretHash) external returns (bytes32, uint256) {
    $to = _to;
    $amount = _amount;
    $secretHash = _secretHash;
    $calls++;
    TOKEN.transferFrom(msg.sender, address(this), _amount);
    return (bytes32(uint256(0xFEE)), 7);
  }
}

contract FPCFunderTest is Test {
  address internal constant OWNER = address(0xA11CE);
  address internal constant CALLER = address(0xCA11);
  bytes32 internal constant L2_FPC = bytes32(uint256(0xF9C2));

  TestERC20 internal bold;
  TestERC20 internal aztec;
  MockUniversalRouter internal router;
  MockFeeJuicePortal internal feeJuicePortal;
  FPCFunder internal funder;

  function setUp() public {
    bold = new TestERC20("BOLD", "BOLD", address(this));
    aztec = new TestERC20("AZTEC", "AZTEC", address(this));
    router = new MockUniversalRouter(IERC20(address(bold)), IERC20(address(aztec)));
    feeJuicePortal = new MockFeeJuicePortal(IERC20(address(aztec)));
    funder = new FPCFunder(
      OWNER,
      IERC20(address(bold)),
      IERC20(address(aztec)),
      IUniversalRouter(address(router)),
      IFeeJuicePortal(address(feeJuicePortal)),
      L2_FPC
    );
    aztec.mint(address(router), 1_000_000 ether);
    // A live funder always has a floor set (the deploy arms it before the portal skims); a minimal rate keeps
    // the non-floor-specific tests exercising their intended paths. Floor-specific tests override it.
    vm.prank(OWNER);
    funder.setMinAztecPerBold(1);
  }

  function _path() internal pure returns (PathKey[] memory path) {
    path = new PathKey[](2);
    path[0] = PathKey({
      intermediateCurrency: Currency.wrap(address(0xEEE)),
      fee: 500,
      tickSpacing: 10,
      hooks: IHooks(address(0)),
      hookData: ""
    });
    path[1] = PathKey({
      intermediateCurrency: Currency.wrap(address(0xA27EC)),
      fee: 3000,
      tickSpacing: 60,
      hooks: IHooks(address(0)),
      hookData: ""
    });
  }

  // ── Bounty ramp ──

  function test_BountyBpsStartsAtFloor() external view {
    assertEq(funder.currentBountyBps(), funder.BOUNTY_FLOOR_BPS());
  }

  function test_BountyBpsRampsLinearly() external {
    vm.warp(block.timestamp + 3600); // half the ramp
      // floor + (cap - floor) / 2 = 100 + 950 = 1050
    assertEq(funder.currentBountyBps(), 1050);
  }

  function test_BountyBpsCapsAtCap() external {
    vm.warp(block.timestamp + 7200);
    assertEq(funder.currentBountyBps(), funder.BOUNTY_CAP_BPS());
    vm.warp(block.timestamp + 30 days);
    assertEq(funder.currentBountyBps(), funder.BOUNTY_CAP_BPS());
  }

  function test_GetBountyTracksBalance() external {
    bold.mint(address(funder), 100 ether);
    assertEq(funder.getBounty(), 1 ether); // floor 1%
    vm.warp(block.timestamp + 7200);
    assertEq(funder.getBounty(), 20 ether); // cap 20%
  }

  // ── swapToFeeJuiceAndDeposit ──

  function test_HappyPath_PaysBountySwapsAndDeposits() external {
    bold.mint(address(funder), 100 ether);
    router.setAmountOut(50 ether);
    vm.warp(block.timestamp + 7200); // cap: bounty 20

    // Floor at the minimal setUp rate (1 wei/1e18) is 80 wei on an 80-ether swap; clear it comfortably.
    vm.prank(CALLER);
    (uint256 bounty, uint256 aztecOut) =
      funder.swapToFeeJuiceAndDeposit(IFPCFunder.SwapArgs({path: _path(), amountOutMinimum: 1 ether, minBounty: 0}));

    assertEq(bounty, 20 ether);
    assertEq(aztecOut, 50 ether);
    assertEq(bold.balanceOf(CALLER), 20 ether);
    assertEq(router.$pulledIn(), 80 ether);
    assertEq(bold.balanceOf(address(funder)), 0);
    assertEq(aztec.balanceOf(address(funder)), 0);
    assertEq(feeJuicePortal.$calls(), 1);
    assertEq(feeJuicePortal.$to(), L2_FPC);
    assertEq(feeJuicePortal.$amount(), 50 ether);
    assertEq(feeJuicePortal.$secretHash(), OxideConstants.PORTAL_CONSTANT_SECRET_HASH);
    // Ramp reset: back to the floor.
    assertEq(funder.currentBountyBps(), funder.BOUNTY_FLOOR_BPS());
  }

  function test_GivenRateUnset_ItReverts() external {
    // A fresh funder with no floor armed must reject swaps — the open-swap-at-zero-floor theft vector.
    FPCFunder fresh = new FPCFunder(
      OWNER,
      IERC20(address(bold)),
      IERC20(address(aztec)),
      IUniversalRouter(address(router)),
      IFeeJuicePortal(address(feeJuicePortal)),
      L2_FPC
    );
    bold.mint(address(fresh), 100 ether);
    vm.expectRevert(Errors.FPCFunder__RateUnset.selector);
    fresh.swapToFeeJuiceAndDeposit(IFPCFunder.SwapArgs({path: _path(), amountOutMinimum: 1 ether, minBounty: 0}));
  }

  function test_GivenZeroTokenAddress_ConstructorReverts() external {
    vm.expectRevert(Errors.FPCFunder__ZeroAddress.selector);
    new FPCFunder(
      OWNER,
      IERC20(address(0)),
      IERC20(address(aztec)),
      IUniversalRouter(address(router)),
      IFeeJuicePortal(address(feeJuicePortal)),
      L2_FPC
    );
  }

  function test_GivenEmptyPath_ItReverts() external {
    bold.mint(address(funder), 100 ether);
    vm.expectRevert(Errors.FPCFunder__EmptyPath.selector);
    funder.swapToFeeJuiceAndDeposit(IFPCFunder.SwapArgs({path: new PathKey[](0), amountOutMinimum: 1, minBounty: 0}));
  }

  function test_GivenEmptyPool_ItReverts() external {
    vm.expectRevert(Errors.FPCFunder__EmptyPool.selector);
    funder.swapToFeeJuiceAndDeposit(IFPCFunder.SwapArgs({path: _path(), amountOutMinimum: 1, minBounty: 0}));
  }

  function test_GivenBountyBelowMin_ItReverts() external {
    bold.mint(address(funder), 100 ether);
    // At the floor the bounty is 1 ether; a front-run caller demanding 2 fails fast.
    vm.expectRevert(abi.encodeWithSelector(Errors.FPCFunder__BountyBelowMin.selector, 1 ether, 2 ether));
    funder.swapToFeeJuiceAndDeposit(IFPCFunder.SwapArgs({path: _path(), amountOutMinimum: 1, minBounty: 2 ether}));
  }

  function test_GivenOutputFloorConfigured_LowMinOutReverts() external {
    bold.mint(address(funder), 100 ether);
    vm.prank(OWNER);
    funder.setMinAztecPerBold(2e18); // demand at least 2 AZTEC per BOLD
      // swappedIn = 99 (floor bounty 1%), floor = 198 ether; a lower caller min-out must revert.
    vm.expectRevert(
      abi.encodeWithSelector(Errors.FPCFunder__OutputBelowFloor.selector, uint256(100 ether), uint256(198 ether))
    );
    funder.swapToFeeJuiceAndDeposit(
      IFPCFunder.SwapArgs({path: _path(), amountOutMinimum: uint128(uint256(100 ether)), minBounty: 0})
    );
  }

  function test_GivenOutputFloorConfigured_SufficientMinOutPasses() external {
    bold.mint(address(funder), 100 ether);
    router.setAmountOut(220 ether);
    vm.prank(OWNER);
    funder.setMinAztecPerBold(2e18);
    funder.swapToFeeJuiceAndDeposit(
      IFPCFunder.SwapArgs({path: _path(), amountOutMinimum: uint128(uint256(220 ether)), minBounty: 0})
    );
    assertEq(feeJuicePortal.$amount(), 220 ether);
  }

  // ── Governance ──

  function test_GivenNonOwner_SetMinAztecPerBoldReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, CALLER));
    vm.prank(CALLER);
    funder.setMinAztecPerBold(1);
  }

  function test_GivenZeroL2Fpc_ConstructorReverts() external {
    vm.expectRevert(Errors.FPCFunder__ZeroL2Fpc.selector);
    new FPCFunder(
      OWNER,
      IERC20(address(bold)),
      IERC20(address(aztec)),
      IUniversalRouter(address(router)),
      IFeeJuicePortal(address(feeJuicePortal)),
      bytes32(0)
    );
  }
}
