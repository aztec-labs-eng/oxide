// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {Vm} from "forge-std/Vm.sol";
import {console2} from "forge-std/console2.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";

import {DepositSIPA, DEPOSIT_FEE} from "@periphery/DepositSIPA.sol";
import {DepositSubsidy} from "@periphery/DepositSubsidy.sol";
import {OperationExecutor} from "@periphery/OperationExecutor.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {IOperationExecutor} from "@periphery/interfaces/IOperationExecutor.sol";
import {ISIPA} from "@periphery/interfaces/ISIPA.sol";

import {SweepGasFixture} from "@test/periphery/SweepGasFixture.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";

interface VmCooling {
  function cool(address) external;
}

contract RelayingContract {
  function relay(OperationExecutor _executor, bytes calldata _call) external returns (uint256 payout) {
    (bool ok, bytes memory ret) = address(_executor).call(_call);
    require(ok, "relay reverted");
    payout = abi.decode(ret, (uint256));
  }
}

abstract contract DepositSubsidyExecutorPathFixture is SweepGasFixture {
  uint256 internal constant DEPOSIT = 100 ether;
  uint256 internal constant UNDERPAY_TOLERANCE = 2000;
  uint256 internal constant HARNESS_TO_CHAIN_RELAY = 33_453;

  DepositSubsidy internal sm;
  MockV3Aggregator internal feed;
  TestERC20 internal otherToken;
  address internal payer;
  address internal freshPayer;
  RelayingContract internal relayingContract;

  bytes internal resweepIntent;
  DepositSIPA internal resweepSipa;
  bytes internal firstIntent;
  address internal firstSipa;

  function setUp() public virtual override {
    super.setUp();
    feed = new MockV3Aggregator(8, PRICED_FEED_ANSWER);
    sm = new DepositSubsidy(
      OWNER,
      address(portal),
      IOperationExecutor(address(operationExecutor)),
      AggregatorV3Interface(address(feed)),
      sipaFactory
    );
    underlying.mint(address(sm), 1_000_000 ether);
    vm.prank(OWNER);
    sm.setDepositConfig(PRICED_MIN_PROFIT, type(uint128).max, 0);
    vm.fee(PRICED_BASEFEE);
    vm.txGasPrice(PRICED_BASEFEE);

    otherToken = new TestERC20("Other", "OTH", address(this));
    payer = makeAddr("payer");
    underlying.mint(payer, 1);
    freshPayer = makeAddr("freshPayer");
    relayingContract = new RelayingContract();
    underlying.mint(address(relayingContract), 1);

    _warmInbox(8);

    resweepIntent = _depositIntent("resweep");
    resweepSipa = _depositSIPA(resweepIntent);
    underlying.mint(address(resweepSipa), DEPOSIT);
    resweepSipa.sweep(address(underlying), payer, resweepIntent, "");
    underlying.mint(address(resweepSipa), DEPOSIT);

    firstIntent = _depositIntent("first");
    firstSipa = _predictDepositSIPA(firstIntent);
    underlying.mint(firstSipa, DEPOSIT);
  }

  function _assertPricedAtTheTransactionGas(uint256 _txGas, uint256 _priced) internal pure {
    assertLe(_priced, _txGas, "the subsidy priced more gas than the transaction used: a self-relay farms it");
    assertGe(_priced + UNDERPAY_TOLERANCE, _txGas, "the subsidy priced well below the transaction gas");
  }

  function _relayFrom(address _from, address _sipa, bytes memory _inner)
    internal
    returns (uint256 txGas, uint256 priced)
  {
    bytes memory outer = _executeCd(_inner, IERC20(address(underlying)));
    _coolAll(_sipa);
    VmCooling(address(vm)).cool(_from);
    vm.prank(_from, _from);
    (bool ok, bytes memory ret) = address(operationExecutor).call(outer);
    require(ok, "relay reverted");
    txGas = _lastTxGas(outer);
    priced = _pricedGas(abi.decode(ret, (uint256)) - DEPOSIT_FEE, DEPOSIT_FEE);
  }

  function _eoaResweepPriced() internal returns (uint256 priced) {
    uint256 snapshot = vm.snapshotState();
    (, priced) = _relayFrom(payer, address(resweepSipa), _resweepCd(address(operationExecutor), ""));
    vm.revertToState(snapshot);
  }

  function _lastTxGas(bytes memory _outer) internal returns (uint256) {
    Vm.Gas memory g = vm.lastCallGas();
    uint256 total = 21_000 + _calldataGas(_outer) + uint256(g.gasTotalUsed);
    uint256 refund = uint256(int256(g.gasRefunded));
    return total - (refund < total / 5 ? refund : total / 5);
  }

  function _executeCd(bytes memory _inner, IERC20 _payoutToken) internal view returns (bytes memory) {
    return abi.encodeCall(OperationExecutor.executeWithGasFloor, (address(sm), _inner, _payoutToken, 0, 0, 0));
  }

  function _resweepCd(address _relayer, bytes memory _proofs) internal view returns (bytes memory) {
    return abi.encodeCall(
      DepositSubsidy.sweepForSubsidy,
      (ISIPA(address(resweepSipa)), address(underlying), _relayer, resweepIntent, _proofs)
    );
  }

  function _deployCd(bytes memory _intentData) internal view returns (bytes memory) {
    return _deployCd(_intentData, "");
  }

  function _deployCd(bytes memory _intentData, bytes memory _proofs) internal view returns (bytes memory) {
    return abi.encodeCall(
      DepositSubsidy.deployAndSweepForSubsidy,
      (
        SIPABase.Intent.Deposit,
        _recoveryCommitment("recovery"),
        true,
        address(underlying),
        address(operationExecutor),
        _intentData,
        _proofs
      )
    );
  }

  function _depositIntent(bytes32 _salt) internal pure returns (bytes memory) {
    return abi.encode(_field(_salt));
  }

  function _depositSIPA(bytes memory _intent) internal returns (DepositSIPA) {
    return DepositSIPA(
      sipaFactory.deploySIPA(
        address(depositSIPAImplementation), keccak256(_intent), _recoveryCommitment("recovery"), ROLLUP_VERSION, true
      )
    );
  }

  function _predictDepositSIPA(bytes memory _intent) internal view returns (address) {
    return sipaFactory.predictSIPA(
      address(depositSIPAImplementation), keccak256(_intent), _recoveryCommitment("recovery"), ROLLUP_VERSION, true
    );
  }

  function _warmInbox(uint256 _n) internal {
    DepositSIPA s = _depositSIPA(_depositIntent("inboxWarm"));
    for (uint256 i = 0; i < _n; i++) {
      underlying.mint(address(s), DEPOSIT);
      s.sweep(address(underlying), payer, _depositIntent("inboxWarm"), "");
    }
  }

  function _coolAll(address _sipa) internal {
    address[12] memory a = [
      _sipa,
      address(sipaFactory),
      address(depositSIPAImplementation),
      address(portal),
      address(wiredInbox),
      address(rollup),
      address(registry),
      address(underlying),
      address(otherToken),
      address(sm),
      address(feed),
      address(operationExecutor)
    ];
    for (uint256 i = 0; i < a.length; i++) {
      VmCooling(address(vm)).cool(a[i]);
    }
  }
}

contract DepositSubsidyExecutorPathTest is DepositSubsidyExecutorPathFixture {
  function test_GivenAResweepRelayedByAnEOA_ThenItIsPricedAtTheTransactionGas() external {
    (uint256 txGas, uint256 priced) =
      _relayFrom(payer, address(resweepSipa), _resweepCd(address(operationExecutor), ""));
    console2.log("resweep through the executor: tx gas", txGas, "priced", priced);
    _assertPricedAtTheTransactionGas(txGas, priced);
  }

  function test_GivenAFirstSweepRelayedByAnEOA_ThenItIsPricedAtTheTransactionGas() external {
    (uint256 txGas, uint256 priced) = _relayFrom(payer, firstSipa, _deployCd(firstIntent));
    console2.log("first sweep through the executor: tx gas", txGas, "priced", priced);
    _assertPricedAtTheTransactionGas(txGas, priced);
  }

  function test_GivenATypicalResweepRelay_ThenTheDepositCeilingSitsAtOrAboveIt() external {
    (uint256 txGas,) = _relayFrom(payer, address(resweepSipa), _resweepCd(address(operationExecutor), ""));
    uint256 chainCost = txGas + HARNESS_TO_CHAIN_RELAY;
    uint256 ceiling = sm.SWEEP_GAS_DEPOSIT_CEILING();
    console2.log("deposit resweep relay (chain)", chainCost, "ceiling", ceiling);
    assertGe(ceiling, chainCost, "SWEEP_GAS_DEPOSIT_CEILING sits under a typical resweep relay: it is clipped");
    assertLe(ceiling, (chainCost * 110) / 100, "SWEEP_GAS_DEPOSIT_CEILING has drifted well above a resweep relay");
  }

  function test_GivenATypicalFirstSweepRelay_ThenTheCeilingWithTheDeployAllowanceSitsAtOrAboveIt() external {
    (uint256 txGas,) = _relayFrom(payer, firstSipa, _deployCd(firstIntent));
    uint256 chainCost = txGas + HARNESS_TO_CHAIN_RELAY;
    uint256 ceiling = sm.SWEEP_GAS_DEPOSIT_CEILING() + sm.SWEEP_GAS_DEPLOY_ALLOWANCE();
    console2.log("deposit first sweep relay (chain)", chainCost, "ceiling", ceiling);
    assertGe(ceiling, chainCost, "the deploy allowance sits under a typical first sweep relay: it is clipped");
    assertLe(ceiling, (chainCost * 110) / 100, "the deploy allowance has drifted well above a first sweep relay");
  }

  function test_GivenAPayerWithNoBalance_ThenTheFreshBalanceIsPriced() external {
    (uint256 txGas, uint256 priced) =
      _relayFrom(freshPayer, address(resweepSipa), _resweepCd(address(operationExecutor), ""));
    console2.log("resweep to a fresh payer: tx gas", txGas, "priced", priced);
    _assertPricedAtTheTransactionGas(txGas, priced);
  }

  function test_GivenAClippedFirstSweepToAPayerWithNoBalance_ThenTheFreshBalanceIsPaidOnTopOfTheCeiling() external {
    bytes memory padded = _deployCd(firstIntent, new bytes(8192));
    uint256 ceiling = sm.SWEEP_GAS_DEPOSIT_CEILING() + sm.SWEEP_GAS_DEPLOY_ALLOWANCE();
    uint256 snapshot = vm.snapshotState();
    (, uint256 pricedForHolder) = _relayFrom(payer, firstSipa, padded);
    vm.revertToState(snapshot);
    (, uint256 pricedForFresh) = _relayFrom(freshPayer, firstSipa, padded);

    assertEq(pricedForHolder, ceiling, "the padded first sweep must reach the ceiling for the case to show anything");
    assertEq(pricedForFresh, ceiling + sm.FRESH_BALANCE_GAS(), "the ceiling clipped the fresh payer's balance write");
  }

  function test_GivenZeroPaddedProofs_ThenThePaddingIsPricedAtWhatItCosts() external {
    (uint256 txGas, uint256 priced) =
      _relayFrom(payer, address(resweepSipa), _resweepCd(address(operationExecutor), new bytes(1024)));
    console2.log("resweep with 1 KiB of zero proofs: tx gas", txGas, "priced", priced);
    _assertPricedAtTheTransactionGas(txGas, priced);
  }

  function test_GivenAContractRelayer_ThenTheExecutorAllowancesAreWithheld() external {
    uint256 eoaPriced = _eoaResweepPriced();
    bytes memory outer = _executeCd(_resweepCd(address(operationExecutor), ""), IERC20(address(underlying)));
    bytes memory relayCall = abi.encodeCall(RelayingContract.relay, (operationExecutor, outer));
    _coolAll(address(resweepSipa));
    vm.prank(payer, payer);
    (bool ok, bytes memory ret) = address(relayingContract).call(relayCall);
    require(ok, "contract relay reverted");
    uint256 txGas = _lastTxGas(relayCall);
    uint256 priced = _pricedGas(abi.decode(ret, (uint256)) - DEPOSIT_FEE, DEPOSIT_FEE);

    assertLe(priced, txGas, "a contract relayer was priced more gas than its transaction used");
    assertLe(priced + sm.TX_INTRINSIC_GAS(), eoaPriced, "a contract relayer drew the executor allowances");
  }

  function test_GivenARelayerOtherThanTheExecutor_ThenTheExecutorAllowancesAreWithheld() external {
    uint256 eoaPriced = _eoaResweepPriced();
    bytes memory outer = _executeCd(_resweepCd(payer, ""), IERC20(address(underlying)));
    _coolAll(address(resweepSipa));
    uint256 before = underlying.balanceOf(payer);
    vm.prank(payer, payer);
    (bool ok,) = address(operationExecutor).call(outer);
    require(ok, "relay reverted");
    uint256 txGas = _lastTxGas(outer);
    uint256 priced = _pricedGas(underlying.balanceOf(payer) - before - DEPOSIT_FEE, DEPOSIT_FEE);

    assertLe(priced, txGas, "a sweep that paid someone else was priced more gas than its transaction used");
    assertLe(priced + sm.TX_INTRINSIC_GAS(), eoaPriced, "a sweep that paid someone else drew the executor allowances");
  }

  function test_GivenAnotherPayoutToken_ThenTheExecutorAllowancesAreWithheld() external {
    uint256 eoaPriced = _eoaResweepPriced();
    bytes memory outer = _executeCd(_resweepCd(address(operationExecutor), ""), IERC20(address(otherToken)));
    _coolAll(address(resweepSipa));
    uint256 before = underlying.balanceOf(address(operationExecutor));
    vm.prank(payer, payer);
    (bool ok,) = address(operationExecutor).call(outer);
    require(ok, "relay reverted");
    uint256 txGas = _lastTxGas(outer);
    uint256 priced = _pricedGas(underlying.balanceOf(address(operationExecutor)) - before - DEPOSIT_FEE, DEPOSIT_FEE);

    assertLe(priced, txGas, "a relay paid in another token was priced more gas than its transaction used");
    assertLe(priced + sm.TX_INTRINSIC_GAS(), eoaPriced, "a relay paid in another token drew the executor allowances");
  }

  function test_GivenADirectSubsidyCall_ThenTheExecutorAllowancesAreWithheld() external {
    uint256 eoaPriced = _eoaResweepPriced();
    bytes memory inner = _resweepCd(payer, "");
    _coolAll(address(resweepSipa));
    vm.prank(payer, payer);
    (bool ok, bytes memory ret) = address(sm).call(inner);
    require(ok, "direct sweep reverted");
    uint256 txGas = _lastTxGas(inner);
    uint256 priced = _pricedGas(abi.decode(ret, (uint256)), DEPOSIT_FEE);

    assertLe(priced, txGas, "a direct sweep was priced more gas than its transaction used");
    assertLe(priced + sm.TX_INTRINSIC_GAS(), eoaPriced, "a direct sweep drew the executor allowances");
  }
}

contract DepositSubsidyDustedExecutorPathTest is DepositSubsidyExecutorPathFixture {
  function setUp() public virtual override {
    super.setUp();
    underlying.mint(address(operationExecutor), 1);
  }

  function test_GivenAnExecutorHoldingDust_ThenItsSmallerRefundIsPriced() external {
    (uint256 txGas, uint256 priced) =
      _relayFrom(payer, address(resweepSipa), _resweepCd(address(operationExecutor), ""));
    console2.log("resweep through a dusted executor: tx gas", txGas, "priced", priced);
    _assertPricedAtTheTransactionGas(txGas, priced);
  }
}
