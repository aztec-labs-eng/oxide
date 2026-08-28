// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Pool} from "@periphery/Pool.sol";
import {ProverClaimLib} from "@periphery/ProverClaimLib.sol";
import {IWithdrawalSubsidyManager} from "@periphery/interfaces/IWithdrawalSubsidyManager.sol";

import {ProverClaimBase} from "@test/periphery/ProverClaimBase.t.sol";
import {EchoSubsidyManager} from "@test/fixtures/EchoSubsidyManager.sol";

/// @notice Coverage for the gas value that Pool gives the legacy subsidy manager.
contract PoolGasMeasurementTest is ProverClaimBase {
  address internal constant PROCESSOR = address(0xC0FFEE);
  address internal constant RECIPIENT = address(0xA1);

  uint256 internal constant TAIL_ALLOWANCE = 120_000;

  IWithdrawalSubsidyManager internal echoGas;
  IWithdrawalSubsidyManager internal echoCount;
  IWithdrawalSubsidyManager internal echoZero;

  function setUp() public virtual override {
    super.setUp();
    echoGas = IWithdrawalSubsidyManager(address(new EchoSubsidyManager(EchoSubsidyManager.Mode.MeasuredGas)));
    echoCount = IWithdrawalSubsidyManager(address(new EchoSubsidyManager(EchoSubsidyManager.Mode.Count)));
    echoZero = IWithdrawalSubsidyManager(address(new EchoSubsidyManager(EchoSubsidyManager.Mode.Zero)));
    underlying.mint(address(echoGas), 1 ether);
    underlying.mint(address(echoCount), 1 ether);
  }

  function test_GivenExit_ThenMeasuredGasCoversExecutionBeforeSettlement()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-measure-exit")
  {
    Pool.ProcessWithdrawalRequest memory request =
      _buildWithdrawal(RECIPIENT, 100 ether, 2 ether, 0, bytes32(uint256(0xA1A)), 1);
    underlying.mint(address(portal), 100 ether);

    vm.prank(PROCESSOR);
    uint256 before = gasleft();
    uint256 measured = pool.relayExit(address(portal), echoGas, request);
    uint256 usedByCall = before - gasleft();

    assertLe(measured, usedByCall, "measured gas exceeds the complete call");
    assertGe(measured, usedByCall - TAIL_ALLOWANCE, "measured gas excludes exit execution");
  }

  function test_GivenExit_ThenManagerReceivesOneOperationAndSettlementMatches()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-measure-settle")
  {
    Pool.ProcessWithdrawalRequest memory request =
      _buildWithdrawal(RECIPIENT, 100 ether, 2 ether, 0, bytes32(uint256(0xA1A)), 1);
    underlying.mint(address(portal), 100 ether);

    uint256 processorBefore = underlying.balanceOf(PROCESSOR);
    uint256 managerBefore = underlying.balanceOf(address(echoCount));

    vm.prank(PROCESSOR);
    uint256 subsidy = pool.relayExit(address(portal), echoCount, request);

    assertEq(subsidy, 1, "legacy manager must receive one successful operation");
    assertEq(underlying.balanceOf(PROCESSOR) - processorBefore, 2 ether + subsidy);
    assertEq(managerBefore - underlying.balanceOf(address(echoCount)), subsidy);
  }

  function test_GivenZeroQuote_ThenExitStillSettles()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-measure-zero")
  {
    Pool.ProcessWithdrawalRequest memory request =
      _buildWithdrawal(RECIPIENT, 100 ether, 2 ether, 0, bytes32(uint256(0xA1A)), 1);
    underlying.mint(address(portal), 100 ether);

    vm.prank(PROCESSOR);
    uint256 subsidy = pool.relayExit(address(portal), echoZero, request);

    assertEq(subsidy, 0);
    assertEq(underlying.balanceOf(PROCESSOR), 2 ether);
  }

  function test_GivenProverBatch_ThenManagerReceivesTheClaimCount()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-measure-prover")
  {
    (ProverClaimLib.ProverClaim memory claim,) = _seedClaim(4 ether, 0x1);
    underlying.mint(address(portal), 4 ether);

    ProverClaimLib.ProverClaim[] memory claims = new ProverClaimLib.ProverClaim[](1);
    claims[0] = claim;

    vm.prank(PROVER);
    uint256 subsidy = pool.processProverClaims(portal, echoCount, claims);

    assertEq(subsidy, 1, "subsidy must equal the claim count");
  }
}
