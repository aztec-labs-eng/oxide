// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {IUniversalRouter} from "@uniswap/universal-router/contracts/interfaces/IUniversalRouter.sol";
import {IUniswapV2Pair} from "@uniswap/v2-core/contracts/interfaces/IUniswapV2Pair.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {ICurve3Pool} from "@periphery/interfaces/ICurve3Pool.sol";
import {OxideAccount} from "@periphery/OxideAccount.sol";
import {OxideAccountFactory} from "@periphery/OxideAccountFactory.sol";
import {RecoveryCommitmentLib} from "@periphery/RecoveryCommitmentLib.sol";
import {SwapExecutor} from "@periphery/swap_on_withdraw_feature/SwapExecutor.sol";
import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {AccountSignatures} from "@test/helpers/AccountSignatures.sol";
import {MockCurve3Pool} from "@test/mocks/MockCurve3Pool.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";
import {MockUniswapV2Pair} from "./MockUniswapV2Pair.sol";
import {MockUniversalRouter} from "./MockUniversalRouter.sol";
import {MockWETH9} from "./MockWETH9.sol";

abstract contract SwapExecutorTestBase is OxidePortalBase {
  uint256 internal constant AMOUNT = 2500e18;
  uint256 internal constant TIP = 25e18;
  uint256 internal constant FEE = 3e18;

  uint256 internal constant USDC_RATE = 99e16;
  uint256 internal constant USDT_RATE = 98e16;
  uint256 internal constant WETH_RATE = 4e14;

  uint8 internal constant FEED_DECIMALS = 8;
  int256 internal constant ETH_USD_ANSWER = 2500e8;

  address internal constant WETH_ADDRESS = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
  uint256 internal constant PAIR_DAI_RESERVE = 4_000_000e18;
  uint256 internal constant PAIR_WETH_RESERVE = 1600e18;

  bytes32 internal constant RECOVERY_SALT = keccak256("recovery-salt");
  uint256 internal constant PASSKEY_INDEX = 0;

  TestERC20 internal dai;
  TestERC20 internal usdc;
  TestERC20 internal usdt;
  address internal weth;
  MockUniswapV2Pair internal pair;
  MockCurve3Pool internal threePool;
  MockUniversalRouter internal router;
  MockV3Aggregator internal swapFeed;
  SwapExecutor internal swapExecutor;

  OxideAccount internal recoveryAccount;
  uint256 internal passkey;

  address internal relayer = makeAddr("relayer");
  address internal feeBeneficiary = makeAddr("fee-beneficiary");
  address internal alice = makeAddr("alice");
  uint256 internal withdrawalCount;

  function setUp() public virtual override {
    super.setUp();
    _registerSigner();

    dai = underlying;
    usdc = new TestERC20("USDC", "USDC", address(this));
    usdt = new TestERC20("USDT", "USDT", address(this));

    weth = _deployWethAt(WETH_ADDRESS);
    assertLt(uint160(address(dai)), uint160(weth), "DAI must be token0 of the pair, as on mainnet");
    pair = _deployFundedPair(weth);

    threePool = new MockCurve3Pool();
    threePool.setCoins(address(dai), address(usdc), address(usdt));
    threePool.setRate(address(usdc), USDC_RATE);
    threePool.setRate(address(usdt), USDT_RATE);
    usdc.mint(address(threePool), 1_000_000e18);
    usdt.mint(address(threePool), 1_000_000e18);

    router = new MockUniversalRouter();
    router.setRate(weth, WETH_RATE);
    vm.deal(address(router), 1000 ether);

    swapFeed = new MockV3Aggregator(FEED_DECIMALS, ETH_USD_ANSWER);

    swapExecutor = _deployExecutor(weth, pair);

    OxideAccountFactory recoveryAccountFactory = new OxideAccountFactory();
    recoveryAccount = OxideAccount(payable(recoveryAccountFactory.deploy(makeAddr("bootstrap"))));
    passkey = uint256(keccak256("passkey")) % AccountSignatures.P256_N;
    (uint256 qx, uint256 qy) = vm.publicKeyP256(passkey);
    vm.prank(address(recoveryAccount.entryPoint()));
    recoveryAccount.addAuthKey(OxideAccount.R1Key({qx: bytes32(qx), qy: bytes32(qy)}), "passkey:recovery");
  }

  function _deployWethAt(address _at) internal returns (address) {
    vm.etch(_at, address(new MockWETH9()).code);
    return _at;
  }

  function _deployFundedPair(address _weth) internal returns (MockUniswapV2Pair fundedPair) {
    fundedPair = new MockUniswapV2Pair(address(dai), _weth);
    dai.mint(address(fundedPair), PAIR_DAI_RESERVE);
    MockWETH9(payable(_weth)).deposit{value: PAIR_WETH_RESERVE}();
    MockWETH9(payable(_weth)).transfer(address(fundedPair), PAIR_WETH_RESERVE);
    fundedPair.sync();
  }

  function _deployExecutor(address _weth, MockUniswapV2Pair _pair) internal returns (SwapExecutor) {
    return new SwapExecutor(
      address(portal),
      FEE,
      feeBeneficiary,
      address(usdc),
      address(usdt),
      _weth,
      IUniversalRouter(address(router)),
      ICurve3Pool(address(threePool)),
      AggregatorV3Interface(address(swapFeed)),
      IUniswapV2Pair(address(_pair))
    );
  }

  function _swapPayload(uint8 _route) internal view returns (SwapExecutor.UserPayload memory) {
    return SwapExecutor.UserPayload({
      route: _route,
      recipient: alice,
      daiForGas: 0,
      minEthForGas: 0,
      recoveryCommitment: RecoveryCommitmentLib.deriveRecoveryCommitment(RECOVERY_SALT, address(recoveryAccount)),
      relayerTip: TIP
    });
  }

  function _gasSwapPayload(uint8 _route, uint256 _daiForGas)
    internal
    view
    returns (SwapExecutor.UserPayload memory payload)
  {
    payload = _swapPayload(_route);
    payload.daiForGas = _daiForGas;
  }

  function _encode(SwapExecutor.UserPayload memory _payload) internal pure returns (bytes memory) {
    return abi.encodePacked(
      _payload.route,
      _payload.recipient,
      uint128(_payload.daiForGas),
      uint128(_payload.minEthForGas),
      _payload.recoveryCommitment,
      uint128(_payload.relayerTip)
    );
  }

  function _withdrawArgs(
    address _executor,
    uint256 _amount,
    uint256 _proverTip,
    bytes memory _userPayload,
    bytes memory _relayerPayload
  ) internal returns (IOxidePortal.WithdrawArgs memory args) {
    bytes32 withdrawalId = keccak256(abi.encode("swap-withdrawal", withdrawalCount++));
    IOxidePortal.WithdrawContent memory content = IOxidePortal.WithdrawContent({
      executor: _executor,
      userPayloadHash: Hash.sha256ToField(_userPayload),
      amount: _amount,
      proverTip: _proverTip,
      randomness: uint256(withdrawalId)
    });
    DataStructures.L2ToL1Msg memory message = DataStructures.L2ToL1Msg({
      sender: DataStructures.L2Actor({actor: L2_TOKEN, version: ROLLUP_VERSION}),
      recipient: DataStructures.L1Actor({actor: address(portal), chainId: block.chainid}),
      content: Hash.sha256ToField(
        abi.encodeWithSignature(
          "withdraw(address,bytes32,uint256,uint256,uint256)",
          content.executor,
          content.userPayloadHash,
          content.amount,
          content.proverTip,
          content.randomness
        )
      )
    });
    bytes32 digest = _teeWithdrawalFinalDigest(DEFAULT_ARCHIVE_ROOT, withdrawalId, Hash.sha256ToField(message));
    args = IOxidePortal.WithdrawArgs({
      content: content,
      userPayload: _userPayload,
      relayerPayload: _relayerPayload,
      epochNumber: 2,
      numCheckpointsInEpoch: 1,
      leafIndex: 0,
      path: _dummyPath(),
      checkpointNumber: DEFAULT_CHECKPOINT_NUMBER,
      withdrawalId: withdrawalId,
      teeSignature: _signTee(TEST_TEE_PK, digest)
    });
    dai.mint(address(portal), _amount);
  }

  function _swapArgs(SwapExecutor.UserPayload memory _payload, uint256 _amount)
    internal
    returns (IOxidePortal.WithdrawArgs memory)
  {
    return _withdrawArgs(address(swapExecutor), _amount, 0, _encode(_payload), abi.encodePacked(relayer));
  }

  function _relay(SwapExecutor.UserPayload memory _payload, uint256 _amount)
    internal
    returns (IOxidePortal.WithdrawArgs memory args)
  {
    args = _swapArgs(_payload, _amount);
    vm.prank(relayer);
    portal.withdraw(args);
  }

  function _assertRelayReverts(SwapExecutor.UserPayload memory _payload, uint256 _amount, bytes memory _revertData)
    internal
  {
    _assertRelayReverts(_swapArgs(_payload, _amount), _revertData);
  }

  function _assertRelayReverts(IOxidePortal.WithdrawArgs memory _args, bytes memory _revertData) internal {
    uint256 portalBalance = dai.balanceOf(address(portal));

    vm.prank(relayer);
    vm.expectRevert(_revertData);
    portal.withdraw(_args);

    assertFalse(portal.$isWithdrawalSpent(_args.withdrawalId), "the withdrawal stays pending");
    assertEq(dai.balanceOf(address(portal)), portalBalance, "the portal keeps the funds");
  }

  function _recoveryDigest(bytes32 _withdrawalId, address _target, uint256 _deadline) internal view returns (bytes32) {
    return keccak256(abi.encode(address(swapExecutor), block.chainid, _withdrawalId, _target, _deadline));
  }

  function _signWithPasskey(bytes32 _digest) internal view returns (bytes memory) {
    return AccountSignatures.r1(
      PASSKEY_INDEX, passkey, AccountSignatures.personalSignDigest(address(recoveryAccount), _digest)
    );
  }

  function _signWithEoa(uint256 _privateKey, bytes32 _digest) internal pure returns (bytes memory) {
    return AccountSignatures.k1(_privateKey, MessageHashUtils.toEthSignedMessageHash(_digest));
  }

  function _pairEthOut(uint256 _daiIn) internal pure returns (uint256) {
    uint256 amountInAfterFee = _daiIn * 997;
    return (amountInAfterFee * PAIR_WETH_RESERVE) / (PAIR_DAI_RESERVE * 1000 + amountInAfterFee);
  }

  function _ethOut(uint256 _daiIn) internal pure returns (uint256) {
    return (((_daiIn * USDC_RATE) / 1e18) * WETH_RATE) / 1e18;
  }

  function _assertExecutorHoldsNothing() internal view {
    assertEq(dai.balanceOf(address(swapExecutor)), 0, "no DAI sticks");
    assertEq(usdc.balanceOf(address(swapExecutor)), 0, "no USDC sticks");
    assertEq(usdt.balanceOf(address(swapExecutor)), 0, "no USDT sticks");
    assertEq(IERC20(weth).balanceOf(address(swapExecutor)), 0, "no WETH sticks");
    assertEq(address(swapExecutor).balance, 0, "no ETH sticks");
  }
}
