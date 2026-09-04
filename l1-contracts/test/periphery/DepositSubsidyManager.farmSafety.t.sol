// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Vm} from "forge-std/Vm.sol";
import {console2} from "forge-std/console2.sol";

import {DepositSIPA} from "@periphery/DepositSIPA.sol";
import {DepositSubsidyManager} from "@periphery/DepositSubsidyManager.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {ISIPA} from "@periphery/interfaces/ISIPA.sol";
import {DomainAuth} from "@periphery/interfaces/INameRegistry.sol";

import {RegistrationTestBase} from "@test/periphery/registration/RegistrationTestBase.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";

/**
 * @notice The invariant the whole measured-gas model rests on: the manager must never price more gas than the sweep
 *         really costs. If it did, anyone could farm the subsidy by being both depositor and relayer — see the
 *         security note on `DepositSubsidyManager`.
 *
 *         Each test sweeps for real through `sweepForSubsidy` and rebuilds the farmer's true cost from three
 *         parts: the EIP-2028 gas of the exact calldata the sweep was submitted with, the gas the call burnt, and
 *         the EIP-3529 refund it earns back (capped at a fifth of what it burnt). The intrinsic 21,000 is
 *         deliberately left out: a farmer batches sweeps through Multicall3 until it amortizes to nothing, and the
 *         invariant has to hold there.
 *
 * @dev    The manager is priced so its quote reads out as a plain gas count: the ETH/USD feed answers $1, the
 *         basefee is 1 wei, and the profit target equals the deposit fee so the two cancel. The cap is lifted out
 *         of reach so it never clamps the number under test.
 *
 *         Biases, all in the strict direction: the harness's mock Inbox and rollup reads are cheaper than the real
 *         ones, and the refund is subtracted in full at the cap rather than at the smaller amount a batch of mixed
 *         work would realize.
 */
contract DepositSubsidyManagerFarmSafetyTest is RegistrationTestBase {
  uint256 internal constant DEPOSIT = 100 ether;

  DepositSubsidyManager internal fm;

  function setUp() public virtual override {
    super.setUp();
    // $1 per ETH on an 8-decimal feed and an 18-decimal token: the quote reads out as gas.
    MockV3Aggregator feed = new MockV3Aggregator(8, 1e8);
    fm = new DepositSubsidyManager(OWNER, address(portal), AggregatorV3Interface(address(feed)));
    underlying.mint(address(fm), 1_000_000 ether);

    uint128 fee = uint128(feeStore.depositFee(underlying));
    vm.prank(OWNER);
    fm.setDepositConfig(fee, type(uint128).max, fee);
    vm.fee(1);
  }

  function _depositIntent(bytes32 _salt) internal pure returns (bytes memory) {
    return abi.encode(_salt);
  }

  function _depositSIPA(bytes memory _intent) internal returns (DepositSIPA) {
    return DepositSIPA(
      sipaFactory.deploySIPA(
        sipaFactory.depositSIPAImplementation(),
        keccak256(_intent),
        makeAddr("recovery"),
        ROLLUP_VERSION,
        address(pool),
        address(feeStore),
        true
      )
    );
  }

  // ─── plain deposits ───

  function test_GivenFirstDepositSweep_ThenModelStaysUnderTheRealCost() external {
    DepositSIPA sipa = _depositSIPA(_depositIntent("first"));
    underlying.mint(address(sipa), DEPOSIT);
    _assertUnderRealCost(_sweepCalldata(address(sipa), _depositIntent("first"), ""), "first deposit sweep");
  }

  function test_GivenWarmResweep_ThenModelStaysUnderTheRealCost() external {
    // The regime a farmer operates in: SIPA already deployed, every slot the sweep touches already warmed by an
    // earlier sweep of the same shape, so nothing is paid for the first time.
    DepositSIPA sipa = _depositSIPA(_depositIntent("warm"));
    bytes memory callData = _sweepCalldata(address(sipa), _depositIntent("warm"), "");

    underlying.mint(address(sipa), DEPOSIT);
    _submit(callData);
    underlying.mint(address(sipa), DEPOSIT);
    _submit(callData);

    underlying.mint(address(sipa), DEPOSIT);
    _assertUnderRealCost(callData, "warm re-sweep");
  }

  function test_GivenRevertedSweep_ThenNothingIsPaidOut() external {
    // A sweep below the deposit fee reverts inside the Pool, after the token pull. Nothing settles: the quote and
    // the release unwind with everything else, so gas burnt on a doomed attempt buys the relayer nothing.
    bytes memory intent = _depositIntent("reverting");
    DepositSIPA sipa = _depositSIPA(intent);
    underlying.mint(address(sipa), feeStore.depositFee(underlying) - 1);
    uint256 managerBefore = underlying.balanceOf(address(fm));
    uint256 relayerBefore = underlying.balanceOf(relayer);

    vm.prank(relayer);
    (bool ok,) = address(fm).call(_sweepCalldata(address(sipa), intent, ""));

    assertFalse(ok, "the below-fee sweep must fail");
    assertEq(underlying.balanceOf(address(fm)), managerBefore, "a failed sweep must draw nothing");
    assertEq(underlying.balanceOf(relayer), relayerBefore, "a failed sweep must pay nothing");
  }

  // ─── registrations ───

  function test_GivenRegistrationSweep_ThenModelStaysUnderTheRealCost() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, block.timestamp + 1 days);

    _assertUnderRealCost(
      _sweepCalldata(address(sipa), registrationData, _regProofs(consent, auth, _noTerms())), "registration sweep"
    );
  }

  // ─── helpers ───

  function _sweepCalldata(address _sipa, bytes memory _intentData, bytes memory _proofs)
    internal
    view
    returns (bytes memory)
  {
    return abi.encodeCall(
      DepositSubsidyManager.sweepForSubsidy, (ISIPA(_sipa), address(underlying), relayer, _intentData, _proofs)
    );
  }

  /// @dev Submit `_callData` verbatim so the calldata that is priced is exactly the calldata that was sent.
  function _submit(bytes memory _callData) internal returns (uint256 subsidy) {
    vm.prank(relayer);
    (bool ok, bytes memory ret) = address(fm).call(_callData);
    require(ok, "sweep reverted");
    subsidy = abi.decode(ret, (uint256));
  }

  function _assertUnderRealCost(bytes memory _callData, string memory _label) internal {
    uint256 modeledGas = _submit(_callData);
    Vm.Gas memory g = vm.lastCallGas();

    uint256 burnt = uint256(g.gasTotalUsed);
    uint256 refund = uint256(int256(g.gasRefunded));
    uint256 capped = refund < burnt / 5 ? refund : burnt / 5;
    uint256 realCost = _calldataGas(_callData) + burnt - capped;

    console2.log(_label);
    console2.log("  modeled", modeledGas, "burnt", burnt);
    console2.log("  refund", refund, "real cost", realCost);

    assertGt(modeledGas, 0, "the manager must have quoted something to compare against");
    assertLe(modeledGas, realCost, "the manager models more gas than the sweep really costs");
  }

  /// @dev EIP-2028 calldata gas: 16 per non-zero byte, 4 per zero byte.
  function _calldataGas(bytes memory _data) internal pure returns (uint256 total) {
    for (uint256 i = 0; i < _data.length; i++) {
      total += _data[i] == 0 ? 4 : 16;
    }
  }
}
