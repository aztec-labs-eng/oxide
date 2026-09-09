// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Pool} from "@periphery/Pool.sol";
import {WithdrawalSubsidyManager} from "@periphery/WithdrawalSubsidyManager.sol";
import {IWithdrawalSubsidyManager} from "@periphery/interfaces/IWithdrawalSubsidyManager.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";

import {ProverClaimBase} from "@test/periphery/ProverClaimBase.t.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";

contract WithdrawalSubsidyManagerFarmSafetyTest is ProverClaimBase {
  address internal constant PROCESSOR = address(0xC0FFEE);
  address internal constant RECIPIENT = address(0xA1);

  WithdrawalSubsidyManager internal fm;

  function setUp() public virtual override {
    super.setUp();
    MockV3Aggregator feed = new MockV3Aggregator(8, 1e8);
    fm = new WithdrawalSubsidyManager(OWNER, address(portal), AggregatorV3Interface(address(feed)));
    underlying.mint(address(fm), 1_000_000 ether);

    vm.prank(OWNER);
    fm.setPricing(
      WithdrawalSubsidyManager.Pricing({
        withdrawalSubsidyStartPriceWei: 0,
        refundSubsidyStartPriceWei: 0,
        maxSubsidyPerWithdrawal: type(uint128).max,
        maxSubsidyPerRefund: type(uint128).max,
        subsidyPerProverClaim: 0
      })
    );
    vm.txGasPrice(1);

    underlying.mint(PROCESSOR, 1 ether);
    underlying.mint(RECIPIENT, 1 ether);
    underlying.mint(L1_RECIPIENT, 1 ether);
  }

  function test_GivenOneShallowWithdrawal_ThenModelStaysUnderTheRealCost()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-farm-1-1")
  {
    _assertModelUnderRealCost(1, 1);
  }

  function test_GivenOneDeepWithdrawal_ThenModelStaysUnderTheRealCost()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-farm-1-17")
  {
    _assertModelUnderRealCost(1, 17);
  }

  function test_GivenThreeShallowWithdrawals_ThenModelStaysUnderTheRealCost()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-farm-3-1")
  {
    _assertModelUnderRealCost(3, 1);
  }

  function test_GivenThreeDeepWithdrawals_ThenModelStaysUnderTheRealCost()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-farm-3-17")
  {
    _assertModelUnderRealCost(3, 17);
  }

  function test_GivenEightDeepWithdrawals_ThenModelStaysUnderTheRealCost()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-farm-8-17")
  {
    _assertModelUnderRealCost(8, 17);
  }

  function test_GivenOneFrozenNotesRefund_ThenModelStaysUnderTheRealCost()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-farm-refund-1")
    givenPortalIsFrozen
  {
    _assertRefundModelUnderRealCost(1);
  }

  function test_GivenThreeFrozenNotesRefunds_ThenModelStaysUnderTheRealCost()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-farm-refund-3")
    givenPortalIsFrozen
  {
    _assertRefundModelUnderRealCost(3);
  }

  function _assertModelUnderRealCost(uint256 _n, uint256 _pathLength) internal {
    Pool.ProcessWithdrawalRequest[] memory batch = _batch(_n, _pathLength);
    underlying.mint(address(portal), _n * 100 ether);

    bytes memory callData =
      abi.encodeCall(Pool.processWithdrawals, (address(portal), IWithdrawalSubsidyManager(address(fm)), batch));

    (bytes memory ret, uint256 usedByCall) = _submit(callData, PROCESSOR);
    (, uint256 modeledGas) = abi.decode(ret, (Pool.ProcessResult[], uint256));
    _assertUnder(modeledGas, callData, usedByCall);
  }

  function _assertRefundModelUnderRealCost(uint256 _n) internal {
    Pool.ProcessWithdrawalRequest[] memory batch = _refundBatch(_n);
    underlying.mint(address(portal), _n * 100 ether);

    bytes memory callData =
      abi.encodeCall(Pool.processWithdrawals, (address(portal), IWithdrawalSubsidyManager(address(fm)), batch));

    (bytes memory ret, uint256 usedByCall) = _submit(callData, PROCESSOR);
    (, uint256 modeledGas) = abi.decode(ret, (Pool.ProcessResult[], uint256));
    _assertUnder(modeledGas, callData, usedByCall);
  }

  function _refundBatch(uint256 _n) internal returns (Pool.ProcessWithdrawalRequest[] memory batch) {
    bytes memory proof = vm.parseJsonBytes(vm.readFile("./test/fixtures/frozen_notes_refund_proof.json"), ".proof");
    frozenNotesRefundVerifier.setAcceptAll(true);

    batch = new Pool.ProcessWithdrawalRequest[](_n);
    for (uint256 i = 0; i < _n; i++) {
      bytes32[] memory nullifiers = new bytes32[](2);
      nullifiers[0] = keccak256(abi.encode("refund-nullifier", 2 * i));
      nullifiers[1] = keccak256(abi.encode("refund-nullifier", 2 * i + 1));
      batch[i] = _buildRefundFrozenNotes(RECIPIENT, 100 ether, 0, nullifiers, proof);
    }
  }

  function _submit(bytes memory _callData, address _sender) internal returns (bytes memory ret, uint256 usedByCall) {
    vm.prank(_sender);
    uint256 before = gasleft();
    bool ok;
    (ok, ret) = address(pool).call(_callData);
    usedByCall = before - gasleft();
    require(ok, "batch reverted");
  }

  function _assertUnder(uint256 _modeledGas, bytes memory _callData, uint256 _usedByCall) internal pure {
    assertGt(_modeledGas, 0, "the manager must have quoted something to compare against");
    uint256 realCost = 21_000 + _calldataGas(_callData) + _usedByCall;
    assertLe(_modeledGas, realCost, "the manager models more gas than the transaction really costs");
  }

  function _calldataGas(bytes memory _data) internal pure returns (uint256 total) {
    for (uint256 i = 0; i < _data.length; i++) {
      total += _data[i] == 0 ? 4 : 16;
    }
  }

  function _batch(uint256 _n, uint256 _pathLength)
    internal
    view
    returns (Pool.ProcessWithdrawalRequest[] memory batch)
  {
    batch = new Pool.ProcessWithdrawalRequest[](_n);
    for (uint256 i = 0; i < _n; i++) {
      batch[i] =
        _buildWithdrawal(RECIPIENT, 100 ether, 0, 0, bytes32(uint256(0xA1A) + i), i + 1, _pathOfLength(_pathLength));
    }
  }
}
