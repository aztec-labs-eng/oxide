// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";

import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IUniversalRouter} from "@uniswap/universal-router/contracts/interfaces/IUniversalRouter.sol";

import {ICurve3Pool} from "@periphery/interfaces/ICurve3Pool.sol";
import {SwapEscrow} from "@periphery/swap_on_withdraw_feature/SwapEscrow.sol";
import {SwapEscrowFactory} from "@periphery/swap_on_withdraw_feature/SwapEscrowFactory.sol";
import {MockCurve3Pool} from "@test/mocks/MockCurve3Pool.sol";
import {MockUniversalRouter} from "./MockUniversalRouter.sol";

abstract contract SwapEscrowTestBase is Test {
  uint256 internal constant AMOUNT = 2500e18;
  uint256 internal constant TIP = 25e18;
  bytes32 internal constant NONCE = keccak256("nonce");

  // Mock swap rates: 3pool output units per 1e18 DAI in; router WETH units per 1e18 USDC in.
  uint256 internal constant USDC_RATE = 99e16;
  uint256 internal constant USDT_RATE = 98e16;
  uint256 internal constant WETH_RATE = 4e14;

  TestERC20 internal dai;
  TestERC20 internal usdc;
  TestERC20 internal usdt;
  address internal weth = makeAddr("weth");
  MockCurve3Pool internal threePool;
  MockUniversalRouter internal router;
  SwapEscrowFactory internal factory;
  SwapEscrow internal implementation;

  address internal relayer = makeAddr("relayer");
  address internal alice = makeAddr("alice");

  function setUp() public virtual {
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

    factory = new SwapEscrowFactory(
      IERC20(address(dai)),
      address(usdc),
      address(usdt),
      weth,
      IUniversalRouter(address(router)),
      ICurve3Pool(address(threePool))
    );
    implementation = SwapEscrow(factory.IMPLEMENTATION());
  }

  function _ethOut(uint256 _daiIn) internal pure returns (uint256) {
    return (((_daiIn * USDC_RATE) / 1e18) * WETH_RATE) / 1e18;
  }

  function _args(uint8 _route) internal view returns (SwapEscrow.Args memory) {
    return SwapEscrow.Args({route: _route, recipient: alice, relayerTip: TIP, nonce: NONCE});
  }

  function _fundAndDeploy(SwapEscrow.Args memory _escrowArgs, uint256 _funding) internal returns (address escrow) {
    dai.mint(factory.predictEscrowAddress(_escrowArgs), _funding);
    vm.prank(relayer);
    escrow = factory.deploy(_escrowArgs);
  }
}
