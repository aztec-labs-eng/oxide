// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {console2} from "forge-std/console2.sol";

import {DepositSIPA, DEPOSIT_FEE} from "@periphery/DepositSIPA.sol";
import {DepositSubsidy} from "@periphery/DepositSubsidy.sol";
import {OperationExecutor} from "@periphery/OperationExecutor.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {DAI} from "@periphery/ThreePoolLib.sol";
import {IOperationExecutor} from "@periphery/interfaces/IOperationExecutor.sol";
import {ISIPA} from "@periphery/interfaces/ISIPA.sol";

import {DaiRelayForkFixture} from "@test/fork/DaiRelayForkFixture.sol";
import {RelayerTransaction} from "@test/periphery/RelayerTransaction.sol";

interface VmCooling {
  function cool(address) external;
}

contract DepositSubsidyExecutorPathForkTest is DaiRelayForkFixture {
  uint256 internal constant DEPOSIT = 100 ether;
  uint256 internal constant UNDERPAY_TOLERANCE = 2000;

  DepositSubsidy internal sm;
  address internal payer;

  bytes internal resweepIntent;
  DepositSIPA internal resweepSipa;
  bytes internal firstIntent;
  address internal firstSipa;

  function setUp() public override {
    super.setUp();
    sm = new DepositSubsidy(
      OWNER, address(portal), IOperationExecutor(address(operationExecutor)), CHAINLINK_ETH_USD, sipaFactory
    );
    _dealDai(address(sm), 1_000_000 ether);
    vm.prank(OWNER);
    sm.setDepositConfig(PRICED_MIN_PROFIT, type(uint128).max, 0);
    vm.fee(PRICED_BASEFEE);
    vm.txGasPrice(PRICED_BASEFEE);

    payer = makeAddr("payer");
    _dealDai(payer, 1);

    _warmInbox(8);

    resweepIntent = _depositIntent("resweep");
    resweepSipa = _depositSIPA(resweepIntent);
    _dealDai(address(resweepSipa), DEPOSIT);
    resweepSipa.sweep(address(DAI), payer, resweepIntent, "");
    _dealDai(address(resweepSipa), DEPOSIT);

    firstIntent = _depositIntent("first");
    firstSipa = _predictDepositSIPA(firstIntent);
    _dealDai(firstSipa, DEPOSIT);
  }

  function test_GivenAResweepRelayedByAnEOA_ThenItIsPricedAtTheTransactionGas() external {
    (uint256 txGas, uint256 priced) = _relayFrom(address(resweepSipa), _resweepCd());
    console2.log("resweep on mainnet DAI and Chainlink: tx gas", txGas, "priced", priced);
    _assertPricedAtTheTransactionGas(txGas, priced);
  }

  function test_GivenAFirstSweepRelayedByAnEOA_ThenItIsPricedAtTheTransactionGas() external {
    (uint256 txGas, uint256 priced) = _relayFrom(firstSipa, _deployCd());
    console2.log("first sweep on mainnet DAI and Chainlink: tx gas", txGas, "priced", priced);
    _assertPricedAtTheTransactionGas(txGas, priced);
  }

  function _assertPricedAtTheTransactionGas(uint256 _txGas, uint256 _priced) internal pure {
    assertLe(_priced, _txGas, "the subsidy priced more gas than the transaction used: a self-relay farms it");
    assertGe(_priced + UNDERPAY_TOLERANCE, _txGas, "the subsidy priced well below the transaction gas");
  }

  function _relayFrom(address _sipa, bytes memory _inner) internal returns (uint256 txGas, uint256 priced) {
    bytes memory outer =
      abi.encodeCall(OperationExecutor.executeWithGasFloor, (address(sm), _inner, DAI_TOKEN, 0, 0, 0));
    _coolAll(_sipa);
    VmCooling(address(vm)).cool(payer);
    vm.prank(payer, payer);
    (bool ok, bytes memory ret) = address(operationExecutor).call(outer);
    require(ok, "relay reverted");
    txGas = RelayerTransaction.lastTxGas(outer);
    uint256 subsidy = abi.decode(ret, (uint256)) - DEPOSIT_FEE;
    priced = (subsidy * 1e18) / (PRICED_BASEFEE * _chainlinkTokenWeiPerEth());
  }

  function _resweepCd() internal view returns (bytes memory) {
    return abi.encodeCall(
      DepositSubsidy.sweepForSubsidy,
      (ISIPA(address(resweepSipa)), address(DAI), address(operationExecutor), resweepIntent, "")
    );
  }

  function _deployCd() internal view returns (bytes memory) {
    return abi.encodeCall(
      DepositSubsidy.deployAndSweepForSubsidy,
      (
        SIPABase.Intent.Deposit,
        _recoveryCommitment("recovery"),
        true,
        address(DAI),
        address(operationExecutor),
        firstIntent,
        bytes("")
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
      _dealDai(address(s), DEPOSIT);
      s.sweep(address(DAI), payer, _depositIntent("inboxWarm"), "");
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
      address(DAI),
      address(sm),
      address(CHAINLINK_ETH_USD),
      chainlinkAggregator,
      address(operationExecutor)
    ];
    for (uint256 i = 0; i < a.length; i++) {
      VmCooling(address(vm)).cool(a[i]);
    }
  }
}
