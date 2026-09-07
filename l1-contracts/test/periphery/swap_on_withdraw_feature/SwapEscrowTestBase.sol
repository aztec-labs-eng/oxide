// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";

import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {IUniversalRouter} from "@uniswap/universal-router/contracts/interfaces/IUniversalRouter.sol";

import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {ICurve3Pool} from "@periphery/interfaces/ICurve3Pool.sol";
import {SwapEscrow} from "@periphery/swap_on_withdraw_feature/SwapEscrow.sol";
import {SwapEscrowFactory} from "@periphery/swap_on_withdraw_feature/SwapEscrowFactory.sol";
import {MockCurve3Pool} from "@test/mocks/MockCurve3Pool.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";
import {MockUniversalRouter} from "./MockUniversalRouter.sol";

/// @notice Shared fixture for the swap-on-withdraw suites: mock tokens, a `MockCurve3Pool` and a pre-funded
///         `MockUniversalRouter` with distinct per-token rates (so a wrong route or rate lookup shows up in the
///         amounts), a fresh ETH/USD feed stub, and a factory wired against them.
///
///         The mock tokens have 18 decimals while the escrow's stable minOut assumes 6-decimal output, so that
///         minOut sits ~12 orders of magnitude below the 3pool mock's output at the default rates. MinOut-miss
///         tests collapse a rate instead: a 3pool rate below 0.99e6 per 1e18 DAI misses the stable minOut, and a
///         router rate below 3.96e14 per 1e18 USDC misses the ETH minOut (0.98e18 / 2500 = 3.92e14 per 1e18 DAI,
///         reached through the 0.99 3pool hop).
abstract contract SwapEscrowTestBase is Test {
  uint256 internal constant AMOUNT = 2500e18;
  uint256 internal constant TIP = 25e18;
  bytes32 internal constant NONCE = keccak256("nonce");

  // Mock swap rates: 3pool output units per 1e18 DAI in; router WETH units per 1e18 USDC in.
  uint256 internal constant USDC_RATE = 99e16;
  uint256 internal constant USDT_RATE = 98e16;
  uint256 internal constant WETH_RATE = 4e14;

  uint8 internal constant FEED_DECIMALS = 8;
  int256 internal constant ETH_USD_ANSWER = 2500e8;

  TestERC20 internal dai;
  TestERC20 internal usdc;
  TestERC20 internal usdt;
  address internal weth = makeAddr("weth");
  MockCurve3Pool internal threePool;
  MockUniversalRouter internal router;
  MockV3Aggregator internal ethUsdFeed;
  SwapEscrowFactory internal factory;
  SwapEscrow internal implementation;

  address internal relayer = makeAddr("relayer");
  address internal alice = makeAddr("alice");
  address internal recovery;
  uint256 internal recoveryKey;

  function setUp() public virtual {
    (recovery, recoveryKey) = makeAddrAndKey("recovery");
    dai = new TestERC20("DAI", "DAI", address(this));
    usdc = new TestERC20("USDC", "USDC", address(this));
    usdt = new TestERC20("USDT", "USDT", address(this));

    threePool = new MockCurve3Pool();
    threePool.setCoins(address(dai), address(usdc), address(usdt));
    threePool.setRate(address(usdc), USDC_RATE);
    threePool.setRate(address(usdt), USDT_RATE);
    usdc.mint(address(threePool), 1_000_000e18);
    usdt.mint(address(threePool), 1_000_000e18);

    router = new MockUniversalRouter();
    router.setRate(weth, WETH_RATE);
    vm.deal(address(router), 1000 ether);

    ethUsdFeed = new MockV3Aggregator(FEED_DECIMALS, ETH_USD_ANSWER);

    factory = new SwapEscrowFactory(
      IERC20(address(dai)),
      address(usdc),
      address(usdt),
      weth,
      IUniversalRouter(address(router)),
      ICurve3Pool(address(threePool)),
      AggregatorV3Interface(address(ethUsdFeed))
    );
    implementation = SwapEscrow(factory.IMPLEMENTATION());
  }

  function _ethOut(uint256 _daiIn) internal pure returns (uint256) {
    return (((_daiIn * USDC_RATE) / 1e18) * WETH_RATE) / 1e18;
  }

  function _args(uint8 _route) internal view returns (SwapEscrow.Args memory) {
    return SwapEscrow.Args({route: _route, recipient: alice, recoveryAddress: recovery, relayerTip: TIP, nonce: NONCE});
  }

  /// @dev Signature the escrow's `recoverERC20` accepts, mirroring its digest construction.
  function _signRecoverERC20(address _escrow, address _target, address _token, bytes32 _nonce, uint256 _deadline)
    internal
    view
    returns (bytes memory)
  {
    return _sign(recoveryKey, keccak256(abi.encode(_escrow, block.chainid, _target, _token, _nonce, _deadline)));
  }

  /// @dev Signature the escrow's `recoverETH` accepts, mirroring its digest construction.
  function _signRecoverETH(address _escrow, address _target, bytes32 _nonce, uint256 _deadline)
    internal
    view
    returns (bytes memory)
  {
    return _sign(recoveryKey, keccak256(abi.encode(_escrow, block.chainid, _target, _nonce, _deadline)));
  }

  function _sign(uint256 _key, bytes32 _messageHash) internal pure returns (bytes memory) {
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(_key, MessageHashUtils.toEthSignedMessageHash(_messageHash));
    return abi.encodePacked(r, s, v);
  }

  function _fundAndDeploy(SwapEscrow.Args memory _escrowArgs, uint256 _funding) internal returns (address escrow) {
    dai.mint(factory.predictEscrowAddress(_escrowArgs), _funding);
    vm.prank(relayer);
    escrow = factory.deployAndExecute(_escrowArgs);
  }
}
