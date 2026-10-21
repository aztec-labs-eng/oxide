// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {IUniversalRouter} from "@uniswap/universal-router/contracts/interfaces/IUniversalRouter.sol";
import {IWETH9} from "@uniswap/v4-periphery/src/interfaces/external/IWETH9.sol";
import {OxidePortal} from "@core/OxidePortal.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {ICurve3Pool} from "@periphery/interfaces/ICurve3Pool.sol";
import {IMakerPsm} from "@periphery/interfaces/IMakerPsm.sol";
import {OxideAccount} from "@periphery/OxideAccount.sol";
import {OxideAccountFactory} from "@periphery/OxideAccountFactory.sol";
import {RecoveryCommitmentLib} from "@periphery/RecoveryCommitmentLib.sol";
import {MultiStepExecutor} from "@periphery/MultiStepExecutor.sol";
import {CoreAdapter} from "@periphery/adapters/CoreAdapter.sol";
import {CurveAdapter} from "@periphery/adapters/CurveAdapter.sol";
import {MakerPsmAdapter} from "@periphery/adapters/MakerPsmAdapter.sol";
import {UniswapV3Adapter} from "@periphery/adapters/UniswapV3Adapter.sol";
import {WethAdapter} from "@periphery/adapters/WethAdapter.sol";
import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {AccountSignatures} from "@test/helpers/AccountSignatures.sol";
import {MockCurve3Pool} from "@test/mocks/MockCurve3Pool.sol";
import {MockCallTarget} from "@test/mocks/MockCallTarget.sol";
import {MockUniversalRouter} from "@test/mocks/MockUniversalRouter.sol";
import {MockWETH9} from "@test/mocks/MockWETH9.sol";

abstract contract MultiStepExecutorHelpers is OxidePortalBase {
  uint256 internal constant MAX = type(uint256).max;
  uint24 internal constant POOL_FEE_500 = 500;

  uint256 internal withdrawalCount;

  function _transfers(uint256 _amount, address _recipient)
    internal
    pure
    returns (MultiStepExecutor.Transfer[] memory transfers)
  {
    transfers = new MultiStepExecutor.Transfer[](1);
    transfers[0] = MultiStepExecutor.Transfer({amount: _amount, recipient: _recipient});
  }

  function _transfers(uint256 _amount0, address _recipient0, uint256 _amount1, address _recipient1)
    internal
    pure
    returns (MultiStepExecutor.Transfer[] memory transfers)
  {
    transfers = new MultiStepExecutor.Transfer[](2);
    transfers[0] = MultiStepExecutor.Transfer({amount: _amount0, recipient: _recipient0});
    transfers[1] = MultiStepExecutor.Transfer({amount: _amount1, recipient: _recipient1});
  }

  function _noSteps() internal pure returns (MultiStepExecutor.Step[] memory) {
    return new MultiStepExecutor.Step[](0);
  }

  function _steps(MultiStepExecutor.Step memory _step0) internal pure returns (MultiStepExecutor.Step[] memory steps) {
    steps = new MultiStepExecutor.Step[](1);
    steps[0] = _step0;
  }

  function _steps(MultiStepExecutor.Step memory _step0, MultiStepExecutor.Step memory _step1)
    internal
    pure
    returns (MultiStepExecutor.Step[] memory steps)
  {
    steps = new MultiStepExecutor.Step[](2);
    steps[0] = _step0;
    steps[1] = _step1;
  }

  function _steps(
    MultiStepExecutor.Step memory _step0,
    MultiStepExecutor.Step memory _step1,
    MultiStepExecutor.Step memory _step2
  ) internal pure returns (MultiStepExecutor.Step[] memory steps) {
    steps = new MultiStepExecutor.Step[](3);
    steps[0] = _step0;
    steps[1] = _step1;
    steps[2] = _step2;
  }

  function _steps(
    MultiStepExecutor.Step memory _step0,
    MultiStepExecutor.Step memory _step1,
    MultiStepExecutor.Step memory _step2,
    MultiStepExecutor.Step memory _step3
  ) internal pure returns (MultiStepExecutor.Step[] memory steps) {
    steps = new MultiStepExecutor.Step[](4);
    steps[0] = _step0;
    steps[1] = _step1;
    steps[2] = _step2;
    steps[3] = _step3;
  }

  function _payload(
    uint256 _relayerTip,
    bytes32 _recoveryCommitment,
    MultiStepExecutor.Transfer[] memory _transferList,
    MultiStepExecutor.Step[] memory _stepList
  ) internal pure returns (MultiStepExecutor.UserPayload memory) {
    return MultiStepExecutor.UserPayload({
      relayerTip: _relayerTip, recoveryCommitment: _recoveryCommitment, transfers: _transferList, steps: _stepList
    });
  }

  function _encode(MultiStepExecutor.UserPayload memory _userPayload) internal pure returns (bytes memory) {
    return abi.encode(_userPayload);
  }

  function _curveStep(
    CurveAdapter _adapter,
    ICurve3Pool _pool,
    int128 _i,
    int128 _j,
    uint256 _amountIn,
    uint256 _minOut,
    address _recipient
  ) internal pure returns (MultiStepExecutor.Step memory) {
    return MultiStepExecutor.Step({
      target: address(_adapter),
      data: abi.encodeCall(CurveAdapter.curveExchange, (_pool, _i, _j, _amountIn, _minOut, _recipient))
    });
  }

  function _psmBuyGemStep(
    MakerPsmAdapter _adapter,
    IMakerPsm _psm,
    IERC20 _tokenIn,
    uint256 _amountIn,
    uint256 _minOut,
    address _recipient
  ) internal pure returns (MultiStepExecutor.Step memory) {
    return MultiStepExecutor.Step({
      target: address(_adapter),
      data: abi.encodeCall(MakerPsmAdapter.psmBuyGem, (_psm, _tokenIn, _amountIn, _minOut, _recipient))
    });
  }

  function _uniswapV3ExactInStep(
    UniswapV3Adapter _adapter,
    bytes memory _path,
    uint256 _amountIn,
    uint256 _minOut,
    address _recipient
  ) internal pure returns (MultiStepExecutor.Step memory) {
    return MultiStepExecutor.Step({
      target: address(_adapter),
      data: abi.encodeCall(UniswapV3Adapter.uniswapV3ExactIn, (_path, _amountIn, _minOut, _recipient))
    });
  }

  function _unwrapStep(WethAdapter _adapter, uint256 _amount, address _recipient)
    internal
    pure
    returns (MultiStepExecutor.Step memory)
  {
    return MultiStepExecutor.Step({
      target: address(_adapter), data: abi.encodeCall(WethAdapter.unwrapWeth, (_amount, _recipient))
    });
  }

  function _erc20TransferStep(CoreAdapter _adapter, IERC20 _token, uint256 _amount, address _recipient)
    internal
    pure
    returns (MultiStepExecutor.Step memory)
  {
    return MultiStepExecutor.Step({
      target: address(_adapter), data: abi.encodeCall(CoreAdapter.erc20Transfer, (_token, _amount, _recipient))
    });
  }

  function _v3Path(address _tokenIn, uint24 _fee, address _tokenOut) internal pure returns (bytes memory) {
    return abi.encodePacked(_tokenIn, _fee, _tokenOut);
  }

  function _withdrawArgsFor(
    OxidePortal _portal,
    address _executor,
    uint256 _amount,
    uint256 _proverTip,
    bytes memory _userPayload,
    bytes memory _relayerPayload
  ) internal returns (IOxidePortal.WithdrawArgs memory args) {
    bytes32 withdrawalId = keccak256(abi.encode("multi-step-withdrawal", withdrawalCount++));
    IOxidePortal.WithdrawContent memory content = IOxidePortal.WithdrawContent({
      executor: _executor,
      userPayloadHash: Hash.sha256ToField(_userPayload),
      amount: _amount,
      proverTip: _proverTip,
      randomness: uint256(withdrawalId)
    });
    DataStructures.L2ToL1Msg memory message = DataStructures.L2ToL1Msg({
      sender: DataStructures.L2Actor({actor: L2_TOKEN, version: ROLLUP_VERSION}),
      recipient: DataStructures.L1Actor({actor: address(_portal), chainId: block.chainid}),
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
  }
}

abstract contract MultiStepExecutorTestBase is MultiStepExecutorHelpers {
  uint256 internal constant AMOUNT = 2500e18;
  uint256 internal constant TIP = 25e18;
  uint256 internal constant FEE = 3e18;
  uint256 internal constant NET = AMOUNT - FEE - TIP;

  uint256 internal constant USDC_RATE = 99e16;
  uint256 internal constant USDT_RATE = 98e16;
  uint256 internal constant WETH_RATE = 4e14;

  uint256 internal constant STABLE_MIN_OUT = 2400e18;
  uint256 internal constant WETH_MIN_OUT = 0.9e18;
  uint256 internal constant GAS_DAI = 20e18;
  uint256 internal constant GAS_WETH_MIN_OUT = 0.007e18;

  bytes32 internal constant RECOVERY_SALT = keccak256("recovery-salt");
  uint256 internal constant PASSKEY_INDEX = 0;

  TestERC20 internal dai;
  TestERC20 internal usdc;
  TestERC20 internal usdt;
  MockWETH9 internal weth;
  MockCurve3Pool internal threePool;
  MockUniversalRouter internal router;
  MockCallTarget internal callTarget;

  CurveAdapter internal curveAdapter;
  UniswapV3Adapter internal uniswapV3Adapter;
  WethAdapter internal wethAdapter;
  MultiStepExecutor internal executor;

  OxideAccount internal recoveryAccount;
  uint256 internal passkey;

  address internal relayer = makeAddr("relayer");
  address internal feeBeneficiary = makeAddr("fee-beneficiary");
  address internal alice = makeAddr("alice");
  address internal bob = makeAddr("bob");

  function setUp() public virtual override {
    super.setUp();
    _registerSigner();

    dai = underlying;
    usdc = new TestERC20("USDC", "USDC", address(this));
    usdt = new TestERC20("USDT", "USDT", address(this));
    weth = new MockWETH9();

    threePool = new MockCurve3Pool();
    threePool.setCoins(address(dai), address(usdc), address(usdt));
    threePool.setRate(address(usdc), USDC_RATE);
    threePool.setRate(address(usdt), USDT_RATE);
    usdc.mint(address(threePool), 1_000_000e18);
    usdt.mint(address(threePool), 1_000_000e18);

    router = new MockUniversalRouter();
    router.setRate(address(weth), WETH_RATE);
    vm.deal(address(this), 1000 ether);
    weth.deposit{value: 1000 ether}();
    weth.transfer(address(router), 1000 ether);

    callTarget = new MockCallTarget();

    curveAdapter = new CurveAdapter();
    uniswapV3Adapter = new UniswapV3Adapter(IUniversalRouter(address(router)));
    wethAdapter = new WethAdapter(IWETH9(address(weth)));
    executor = new MultiStepExecutor(address(portal), FEE, feeBeneficiary);

    OxideAccountFactory recoveryAccountFactory = new OxideAccountFactory();
    recoveryAccount = OxideAccount(payable(recoveryAccountFactory.deploy(makeAddr("bootstrap"))));
    passkey = uint256(keccak256("passkey")) % AccountSignatures.P256_N;
    (uint256 qx, uint256 qy) = vm.publicKeyP256(passkey);
    vm.prank(address(recoveryAccount.entryPoint()));
    recoveryAccount.addAuthKey(OxideAccount.R1Key({qx: bytes32(qx), qy: bytes32(qy)}), "passkey:recovery");
  }

  function _commitment() internal view returns (bytes32) {
    return RecoveryCommitmentLib.deriveRecoveryCommitment(RECOVERY_SALT, address(recoveryAccount));
  }

  function _plainPayload(address _recipient) internal view returns (MultiStepExecutor.UserPayload memory) {
    return _payload(TIP, _commitment(), _transfers(MAX, _recipient), _noSteps());
  }

  function _transfersPayload(MultiStepExecutor.Transfer[] memory _transferList)
    internal
    view
    returns (MultiStepExecutor.UserPayload memory)
  {
    return _payload(TIP, _commitment(), _transferList, _noSteps());
  }

  function _stepsPayload(MultiStepExecutor.Step[] memory _stepList)
    internal
    view
    returns (MultiStepExecutor.UserPayload memory)
  {
    return _payload(TIP, _commitment(), _transfers(MAX, address(callTarget)), _stepList);
  }

  function _usdcPayload(uint256 _minOut) internal view returns (MultiStepExecutor.UserPayload memory) {
    return _payload(
      TIP,
      _commitment(),
      _transfers(MAX, address(curveAdapter)),
      _steps(_curveStep(curveAdapter, threePool, 0, 1, MAX, _minOut, alice))
    );
  }

  function _ethPayload(uint256 _wethMinOut) internal view returns (MultiStepExecutor.UserPayload memory) {
    return _payload(
      TIP,
      _commitment(),
      _transfers(MAX, address(curveAdapter)),
      _steps(
        _curveStep(curveAdapter, threePool, 0, 1, MAX, STABLE_MIN_OUT, address(uniswapV3Adapter)),
        _uniswapV3ExactInStep(
          uniswapV3Adapter, _v3Path(address(usdc), POOL_FEE_500, address(weth)), MAX, _wethMinOut, address(wethAdapter)
        ),
        _unwrapStep(wethAdapter, MAX, alice)
      )
    );
  }

  function _gasTopUpPayload(uint256 _gasDai) internal view returns (MultiStepExecutor.UserPayload memory) {
    return _payload(
      TIP,
      _commitment(),
      _transfers(_gasDai, address(uniswapV3Adapter), MAX, address(curveAdapter)),
      _steps(
        _uniswapV3ExactInStep(
          uniswapV3Adapter,
          _v3Path(address(dai), POOL_FEE_500, address(weth)),
          MAX,
          GAS_WETH_MIN_OUT,
          address(wethAdapter)
        ),
        _curveStep(curveAdapter, threePool, 0, 1, MAX, STABLE_MIN_OUT, address(uniswapV3Adapter)),
        _uniswapV3ExactInStep(
          uniswapV3Adapter, _v3Path(address(usdc), POOL_FEE_500, address(weth)), MAX, WETH_MIN_OUT, address(wethAdapter)
        ),
        _unwrapStep(wethAdapter, MAX, alice)
      )
    );
  }

  function _withdrawArgs(uint256 _amount, uint256 _proverTip, bytes memory _userPayload, bytes memory _relayerPayload)
    internal
    returns (IOxidePortal.WithdrawArgs memory args)
  {
    args = _withdrawArgsFor(portal, address(executor), _amount, _proverTip, _userPayload, _relayerPayload);
    dai.mint(address(portal), _amount);
  }

  function _relayArgs(MultiStepExecutor.UserPayload memory _userPayload, uint256 _amount)
    internal
    returns (IOxidePortal.WithdrawArgs memory)
  {
    return _withdrawArgs(_amount, 0, _encode(_userPayload), abi.encodePacked(relayer));
  }

  function _relay(MultiStepExecutor.UserPayload memory _userPayload, uint256 _amount)
    internal
    returns (IOxidePortal.WithdrawArgs memory args)
  {
    args = _relayArgs(_userPayload, _amount);
    vm.prank(relayer);
    portal.withdraw(args);
  }

  function _assertRelayReverts(
    MultiStepExecutor.UserPayload memory _userPayload,
    uint256 _amount,
    bytes memory _revertData
  ) internal {
    _assertRelayReverts(_relayArgs(_userPayload, _amount), _revertData);
  }

  function _assertRelayReverts(IOxidePortal.WithdrawArgs memory _args, bytes memory _revertData) internal {
    uint256 portalBalance = dai.balanceOf(address(portal));

    vm.prank(relayer);
    vm.expectRevert(_revertData);
    portal.withdraw(_args);

    assertFalse(portal.$isWithdrawalSpent(_args.withdrawalId), "the withdrawal stays pending");
    assertEq(dai.balanceOf(address(portal)), portalBalance, "the portal keeps the funds");
  }

  function _recoveryDigest(bytes32 _withdrawalId, address _recipient, uint256 _deadline)
    internal
    view
    returns (bytes32)
  {
    return keccak256(abi.encode(address(executor), block.chainid, _withdrawalId, _recipient, _deadline));
  }

  function _signWithPasskey(bytes32 _digest) internal view returns (bytes memory) {
    return AccountSignatures.r1(
      PASSKEY_INDEX, passkey, AccountSignatures.personalSignDigest(address(recoveryAccount), _digest)
    );
  }

  function _signWithEoa(uint256 _privateKey, bytes32 _digest) internal pure returns (bytes memory) {
    return AccountSignatures.k1(_privateKey, MessageHashUtils.toEthSignedMessageHash(_digest));
  }

  function _usdcOut(uint256 _daiIn) internal pure returns (uint256) {
    return (_daiIn * USDC_RATE) / 1e18;
  }

  function _ethOut(uint256 _daiIn) internal pure returns (uint256) {
    return (_usdcOut(_daiIn) * WETH_RATE) / 1e18;
  }

  function _assertNothingSticks() internal view {
    address[4] memory holders =
      [address(executor), address(curveAdapter), address(uniswapV3Adapter), address(wethAdapter)];
    for (uint256 i = 0; i < holders.length; i++) {
      assertEq(dai.balanceOf(holders[i]), 0, "no DAI sticks");
      assertEq(usdc.balanceOf(holders[i]), 0, "no USDC sticks");
      assertEq(usdt.balanceOf(holders[i]), 0, "no USDT sticks");
      assertEq(weth.balanceOf(holders[i]), 0, "no WETH sticks");
      assertEq(holders[i].balance, 0, "no ETH sticks");
    }
  }
}
