// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Pool} from "@periphery/Pool.sol";
import {WithdrawalSubsidyManager} from "@periphery/WithdrawalSubsidyManager.sol";
import {IWithdrawalSubsidyManager} from "@periphery/interfaces/IWithdrawalSubsidyManager.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";

import {ProverClaimBase} from "@test/periphery/ProverClaimBase.t.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";

/// @notice The legacy subsidy model must not exceed the cost of one real exit transaction.
contract WithdrawalSubsidyManagerFarmSafetyTest is ProverClaimBase {
  address internal constant PROCESSOR = address(0xC0FFEE);
  address internal constant RECIPIENT = address(0xA1);

  WithdrawalSubsidyManager internal manager;

  function setUp() public virtual override {
    super.setUp();
    MockV3Aggregator feed = new MockV3Aggregator(8, 1e8);
    manager = new WithdrawalSubsidyManager(OWNER, address(portal), AggregatorV3Interface(address(feed)));
    underlying.mint(address(manager), 1_000_000 ether);

    vm.prank(OWNER);
    manager.setPricing(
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

  function test_GivenShallowWithdrawal_ThenModelStaysUnderRealCost()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-farm-withdrawal-shallow")
  {
    _assertWithdrawalModelUnderRealCost(1);
  }

  function test_GivenDeepWithdrawal_ThenModelStaysUnderRealCost()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-farm-withdrawal-deep")
  {
    _assertWithdrawalModelUnderRealCost(17);
  }

  function test_GivenFrozenNotesRefund_ThenModelStaysUnderRealCost()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-farm-refund")
    givenPortalIsFrozen
  {
    bytes memory proof = vm.parseJsonBytes(vm.readFile("./test/fixtures/frozen_notes_refund_proof.json"), ".proof");
    frozenNotesRefundVerifier.setAcceptAll(true);
    bytes32[] memory nullifiers = new bytes32[](2);
    nullifiers[0] = keccak256("refund-nullifier-0");
    nullifiers[1] = keccak256("refund-nullifier-1");
    Pool.ProcessWithdrawalRequest memory request = _buildRefundFrozenNotes(RECIPIENT, 100 ether, 0, nullifiers, proof);
    underlying.mint(address(portal), 100 ether);

    _assertUnderRealCost(request);
  }

  function _assertWithdrawalModelUnderRealCost(uint256 _pathLength) internal {
    Pool.ProcessWithdrawalRequest memory request =
      _buildWithdrawal(RECIPIENT, 100 ether, 0, 0, bytes32(uint256(0xA1A)), 1, _pathOfLength(_pathLength));
    underlying.mint(address(portal), 100 ether);
    _assertUnderRealCost(request);
  }

  function _assertUnderRealCost(Pool.ProcessWithdrawalRequest memory _request) internal {
    bytes memory callData =
      abi.encodeCall(Pool.relayExit, (address(portal), IWithdrawalSubsidyManager(address(manager)), _request));

    vm.prank(PROCESSOR);
    uint256 before = gasleft();
    (bool ok, bytes memory ret) = address(pool).call(callData);
    uint256 usedByCall = before - gasleft();
    require(ok, "exit reverted");

    uint256 modeledGas = abi.decode(ret, (uint256));
    uint256 realCost = 21_000 + _calldataGas(callData) + usedByCall;
    assertGt(modeledGas, 0, "manager returned no model");
    assertLe(modeledGas, realCost, "manager models more gas than the transaction costs");
  }

  function _calldataGas(bytes memory _data) internal pure returns (uint256 total) {
    for (uint256 i = 0; i < _data.length; i++) {
      total += _data[i] == 0 ? 4 : 16;
    }
  }
}
