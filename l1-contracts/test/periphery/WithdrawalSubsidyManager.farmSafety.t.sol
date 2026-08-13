// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Pool} from "@periphery/Pool.sol";
import {ProverClaimLib} from "@periphery/ProverClaimLib.sol";
import {WithdrawalSubsidyManager} from "@periphery/WithdrawalSubsidyManager.sol";
import {IWithdrawalSubsidyManager} from "@periphery/interfaces/IWithdrawalSubsidyManager.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";

import {ProverClaimBase} from "@test/periphery/ProverClaimBase.t.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";

/**
 * @notice The invariant the deleted gas model's staleness gates used to protect: the manager must never model
 *         more gas than the transaction really costs. If it did, anyone could farm the subsidy by being both
 *         withdrawer and relayer — see the security note on `WithdrawalSubsidyManager`.
 *
 *         Each test submits a real batch through the Pool and rebuilds the operator's true cost from three
 *         parts: the 21,000 intrinsic gas, the EIP-2028 gas of the exact calldata the batch was submitted
 *         with, and the gas the call itself burnt. The manager's modeled total must sit at or below that.
 *
 * @dev    The manager is priced so its quote reads out as a plain gas count: the ETH/USD feed answers $1, the
 *         gas price is 1 wei and every operation type kicks in from zero, which makes
 *         `totalGas * gasPrice * tokenWeiPerEth / 1e18 == totalGas`. The per-operation cap is lifted out of
 *         reach so it never clamps the number under test. The returned subsidy is then the modeled total gas.
 *
 *         A kick-in price of zero is the worst case for this invariant, not a hole in it: it is the only
 *         setting under which the payout rate equals the rate the farmer pays, so the gas model alone decides
 *         whether the farm is profitable. Deployments run a non-zero threshold on top of the margin proved here.
 *
 *         Two small biases, both in the safe direction or negligible: `usedByCall` also counts the test's own
 *         CALL overhead (a few hundred gas the real transaction does not pay), and the mock price feed and
 *         `TestERC20` are cheaper than their mainnet counterparts, so the real settlement tail is larger than
 *         the one measured here.
 */
contract WithdrawalSubsidyManagerFarmSafetyTest is ProverClaimBase {
  address internal constant PROCESSOR = address(0xC0FFEE);
  address internal constant RECIPIENT = address(0xA1);

  WithdrawalSubsidyManager internal fm;

  function setUp() public virtual override {
    super.setUp();
    // $1 per ETH on an 8-decimal feed and an 18-decimal token: tokenWeiPerEth == 1e18.
    MockV3Aggregator feed = new MockV3Aggregator(8, 1e8);
    fm = new WithdrawalSubsidyManager(OWNER, address(portal), AggregatorV3Interface(address(feed)));
    underlying.mint(address(fm), 1_000_000 ether);

    vm.prank(OWNER);
    fm.setPricing(
      WithdrawalSubsidyManager.Pricing({
        withdrawalSubsidyStartPriceWei: 0,
        proverClaimSubsidyStartPriceWei: 0,
        refundSubsidyStartPriceWei: 0,
        // Far past anything a one-batch quote can reach, so the clamp never hides the gas model.
        maxSubsidyPerWithdrawal: type(uint128).max,
        maxSubsidyPerProverClaim: type(uint128).max,
        maxSubsidyPerRefund: type(uint128).max
      })
    );
    vm.txGasPrice(1);

    // Price the CHEAPEST achievable case, the one a farmer operates in. A farmer repeats, so by the second
    // batch every account it credits already holds a non-zero balance and each credit is a 2,900 gas SSTORE
    // instead of a 20,000 gas one. Seeding those balances here removes that first-time cost from the measured
    // floor, exactly as `DepositSubsidyManager` prices the cheapest sweep.
    underlying.mint(PROCESSOR, 1 ether);
    underlying.mint(PROVER, 1 ether);
    underlying.mint(RECIPIENT, 1 ether);
    underlying.mint(L1_RECIPIENT, 1 ether);
  }

  // ─── withdrawals ───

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

  // ─── refunds ───

  // A frozen portal models every operation with `REFUND_OP_BASE_GAS`, so these cases pin that constant under
  // the calldata a real refund ships, exactly as the cases above pin the withdrawal-sized constants. There is
  // deliberately no post-freeze plain-withdrawal case: that population is overmodeled by design — see the security
  // note on `WithdrawalSubsidyManager` for why the invariant carves it out.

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

  // ─── prover claims ───

  // The manager models every claim with `PROVER_CLAIM_OP_BASE_GAS`, so this case pins that constant under the
  // calldata a real claim ships.

  function test_GivenOneProverClaim_ThenModelStaysUnderTheRealCost()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-farm-prover")
  {
    (ProverClaimLib.ProverClaim memory claim,) = _seedClaim(0, 0x1);
    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    bytes memory callData =
      abi.encodeCall(Pool.processProverClaims, (portal, IWithdrawalSubsidyManager(address(fm)), batch));

    (bytes memory ret, uint256 usedByCall) = _submit(callData, PROVER);
    _assertUnder(abi.decode(ret, (uint256)), callData, usedByCall);
  }

  // ─── helpers ───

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

  /// @dev A batch of `_n` frozen-notes refunds, each spending two fresh nullifiers and carrying the real proof
  ///      fixture, so the priced calldata is the size a real refund ships. The mock verifier accepts every
  ///      proof — it cannot hold `_n` expected input sets — which is fair to the invariant: the measured verify
  ///      lands in the real cost and the modeled gas alike, so only the unmeasured parts are under test.
  function _refundBatch(uint256 _n) internal returns (Pool.ProcessWithdrawalRequest[] memory batch) {
    bytes memory proof = vm.parseJsonBytes(vm.readFile("./test/fixtures/frozen_notes_refund_proof.json"), ".proof");
    frozenNotesRefundVerifier.setAcceptAll(true);

    batch = new Pool.ProcessWithdrawalRequest[](_n);
    for (uint256 i = 0; i < _n; i++) {
      bytes32[] memory nullifiers = new bytes32[](2);
      nullifiers[0] = keccak256(abi.encode("refund-nullifier", 2 * i));
      nullifiers[1] = keccak256(abi.encode("refund-nullifier", 2 * i + 1));
      // No tip, as in `_batch`: tips never enter the quote, and a farmer tips itself nothing.
      batch[i] = _buildRefundFrozenNotes(RECIPIENT, 100 ether, 0, nullifiers, proof);
    }
  }

  /// @dev Submit `_callData` verbatim so the calldata that is priced is exactly the calldata that was sent. The
  ///      raw return data goes back to the caller, which knows the entrypoint's return shape and decodes the subsidy
  ///      from it — `abi.decode` fails loudly if that shape ever changes, where a word index would silently
  ///      read the wrong word.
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

  /// @dev EIP-2028 calldata gas: 16 per non-zero byte, 4 per zero byte.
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
      // No tip. Tips never enter the quote, so this is also the farmer's own case: a farmer tips itself
      // nothing and collects the pure gas model.
      batch[i] =
        _buildWithdrawal(RECIPIENT, 100 ether, 0, 0, bytes32(uint256(0xA1A) + i), i + 1, _pathOfLength(_pathLength));
    }
  }
}
