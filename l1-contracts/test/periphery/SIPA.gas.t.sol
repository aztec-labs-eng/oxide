// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {console2} from "forge-std/console2.sol";

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SIPA} from "@periphery/SIPA.sol";
import {Registry} from "@periphery/Registry.sol";
import {DepositFeeStore} from "@periphery/DepositFeeStore.sol";
import {SubsidyManager} from "@periphery/SubsidyManager.sol";

import {Inbox} from "@aztec/core/messagebridge/Inbox.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";
import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {MockInbox} from "@test/fixtures/MockInbox.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";

/// @notice Gas measurement harness for the relayer's deposit path, run against the REAL Aztec Inbox
///         (frontier-tree insert) and the real Registry → SIPAFactory clone deploy. Sources the
///         `SWEEP_GAS` value for the SubsidyManager's deposit subsidy model and the relayer's
///         deposit gas limits.
///
///         The sweep leg includes the full subsidy path: `depositSubsidy` with a live price-feed read
///         plus the `release` transfer. Caveats: the feed here is a single mock contract — mainnet
///         Chainlink routes through an aggregator proxy (one extra cold account + SLOAD, ~3-5k more) —
///         and the production tx is a Multicall3 `aggregate3` of [deploy, sweep] whose dispatch
///         framing is not included; per-call totals below count intrinsic 21k once for the bundle.
///
///         Iteration 1 is the cold regime (fresh registry/pool/portal/inbox/token/manager slots);
///         iterations ≥ 2 are the warm marginal.
contract SIPAGasTest is OxidePortalBase {
  address internal constant RELAYER = address(0xC0FFEE);
  address internal constant RECOVERY = address(0xEC0);
  uint256 internal constant SWEEP_AMOUNT = 1000e18;
  uint256 internal constant N = 4;

  Inbox internal realInbox;
  Registry internal sipaRegistry;
  DepositFeeStore internal feeStore;

  // Measured results, kept in storage so the measure/report split doesn't blow the local stack.
  uint256[] internal deployExec;
  uint256[] internal deployCalldata;
  uint256[] internal sweepExec;
  uint256[] internal sweepCalldata;

  function _setupInbox() internal override {
    // Keep the base `inbox` field populated (unused here) and wire the real Inbox instead.
    inbox = new MockInbox();
    realInbox =
      new Inbox(address(rollup), IERC20(address(underlying)), ROLLUP_VERSION, Constants.L1_TO_L2_MSG_SUBTREE_HEIGHT, 1);
    wiredInbox = IInbox(address(realInbox));
  }

  function test_MeasureSipaDeployAndSweepGas() external givenPortalIsInitialized {
    sipaRegistry = new Registry(IVerifier(address(0)), makeAddr("domainOwner"));
    feeStore = new DepositFeeStore();

    // Live subsidy config so the sweep pays the feed read + release: 400k gas at 1 gwei priced at
    // $2,500/ETH = 1e6 per sweep; approximateMinProfit cancels the fee.
    vm.fee(1 gwei);
    MockV3Aggregator aggregator = new MockV3Aggregator(8, 2500e8);
    SubsidyManager sm = new SubsidyManager(OWNER, address(portal), 400_000, aggregator);
    uint128 approximateMinProfit = uint128(feeStore.depositFee(IERC20(address(underlying))));
    vm.prank(OWNER);
    sm.setDepositConfig(approximateMinProfit, 5e6);
    underlying.mint(address(sm), 50e6);

    // Steady-state slot regime: the portal escrow and the relayer's fee balance are already nonzero.
    underlying.mint(address(portal), 1);
    underlying.mint(RELAYER, 1);

    deployExec = new uint256[](N);
    deployCalldata = new uint256[](N);
    sweepExec = new uint256[](N);
    sweepCalldata = new uint256[](N);

    for (uint256 i = 0; i < N; i++) {
      bytes32 recipientHash = keccak256(abi.encode("gas-recipient", i));
      address predicted =
        sipaRegistry.predictSIPA(recipientHash, RECOVERY, ROLLUP_VERSION, address(pool), address(feeStore));
      underlying.mint(predicted, SWEEP_AMOUNT);

      sipaRegistry.deploySIPAContract(recipientHash, RECOVERY, ROLLUP_VERSION, address(pool), address(feeStore));
      deployExec[i] = vm.lastCallGas().gasTotalUsed;
      deployCalldata[i] = _calldataGas(
        abi.encodeCall(
          Registry.deploySIPAContract, (recipientHash, RECOVERY, ROLLUP_VERSION, address(pool), address(feeStore))
        )
      );

      SIPA(predicted).sweep(address(underlying), RELAYER, address(sm));
      sweepExec[i] = vm.lastCallGas().gasTotalUsed;
      sweepCalldata[i] = _calldataGas(abi.encodeCall(SIPA.sweep, (address(underlying), RELAYER, address(sm))));
    }

    console2.log("=== SIPA deploy+sweep gas (real Inbox, live subsidy path) ===");
    for (uint256 i = 0; i < N; i++) {
      uint256 combined = 21_000 + deployExec[i] + deployCalldata[i] + sweepExec[i] + sweepCalldata[i];
      console2.log("iteration", i + 1);
      console2.log("  deploy exec / calldata", deployExec[i], deployCalldata[i]);
      console2.log("  sweep  exec / calldata", sweepExec[i], sweepCalldata[i]);
      console2.log("  combined single-tx bundle (21k intrinsic, no Multicall3 framing)", combined);
    }
  }

  function _calldataGas(bytes memory _data) internal pure returns (uint256 gas) {
    for (uint256 i = 0; i < _data.length; i++) {
      gas += _data[i] == 0 ? 4 : 16;
    }
  }
}
