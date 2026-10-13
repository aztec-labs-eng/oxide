// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {console2} from "forge-std/console2.sol";
import {IERC4626} from "@oz/interfaces/IERC4626.sol";
import {OxidePortal} from "@core/OxidePortal.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {CallExecutor} from "@periphery/experiments/ai_call/CallExecutor.sol";
import {DAI} from "@periphery/ThreePoolLib.sol";
import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {CallExecutorHelpers} from "@test/periphery/experiments/ai_call/CallExecutorTestBase.sol";

contract CallExecutorForkTest is CallExecutorHelpers {
  IERC4626 internal constant SDAI = IERC4626(0x83F20F44975D03b1b09e64809B757c47f942BEeA);
  uint256 internal constant DEFAULT_FORK_BLOCK = 25_600_000;
  uint256 internal constant AMOUNT = 1000e18;

  bool internal live;

  OxidePortal internal daiPortal;
  CallExecutor internal executor;

  function setUp() public override(OxidePortalBase) {
    string memory rpc = vm.envOr("MAINNET_FORK_RPC_URL", string(""));
    if (bytes(rpc).length == 0) {
      console2.log("MAINNET_FORK_RPC_URL is not set, so the CallExecutor fork test is skipped.");
      return;
    }
    live = true;

    vm.createSelectFork(rpc, vm.envOr("MAINNET_FORK_BLOCK", DEFAULT_FORK_BLOCK));
    super.setUp();

    daiPortal = _buildPortal(address(DAI));
    vm.startPrank(OWNER);
    daiPortal.initialize(L2_PORTAL);
    daiPortal.approveTeePcr0(keccak256(TEST_TEE_PCR0));
    vm.stopPrank();
    nitroValidator.setRegistrationPtrs(uint64(block.timestamp * 1000), 0, 48);
    daiPortal.registerTee(
      bytes.concat(
        TEST_TEE_PCR0,
        abi.encodePacked(
          _registrationUserData(TEST_TEE_PUBLIC_KEY_X, TEST_TEE_PUBLIC_KEY_Y, TEST_ENC_PUB_KEY_X, TEST_ENC_PUB_KEY_Y)
        )
      ),
      hex"1234",
      TEST_TEE_PUBLIC_KEY_X,
      TEST_TEE_PUBLIC_KEY_Y,
      TEST_ENC_PUB_KEY_X,
      TEST_ENC_PUB_KEY_Y
    );
    executor = new CallExecutor(IOxidePortal(address(daiPortal)));
    deal(address(DAI), address(daiPortal), AMOUNT);
  }

  function test_GivenMainnet_WhenTheCallDepositsIntoSavingsDai_ThenTheRecipientGetsTheShares() external {
    _requireFork();
    uint256 spend = AMOUNT - RELAYER_TIP;
    uint256 shares = SDAI.previewDeposit(spend);
    CallExecutor.UserPayload memory p = _payload(
      address(SDAI),
      abi.encodeCall(IERC4626.deposit, (spend, L1_RECIPIENT)),
      spend,
      _oneCheck(address(SDAI), L1_RECIPIENT, shares)
    );
    IOxidePortal.WithdrawArgs memory args = _callWithdrawArgs(daiPortal, address(executor), AMOUNT, abi.encode(p));

    vm.prank(RELAYER);
    uint256 before = gasleft();
    daiPortal.withdraw(args);
    console2.log("fork: DAI withdraw into sDAI through CallExecutor, gas:", before - gasleft());

    assertEq(SDAI.balanceOf(L1_RECIPIENT), shares, "the recipient gets the shares");
    assertEq(DAI.balanceOf(RELAYER), RELAYER_TIP, "the relayer gets the tip");
    assertEq(DAI.balanceOf(address(executor)), 0, "the executor holds no DAI");
    assertEq(DAI.allowance(address(executor), address(SDAI)), 0, "sDAI keeps no allowance");
  }

  function test_GivenMainnet_WhenTheExpectedSharesAreStale_ThenTheFundsFallBackIntoThePortal() external {
    _requireFork();
    uint256 spend = AMOUNT - RELAYER_TIP;
    uint256 shares = SDAI.previewDeposit(spend);
    CallExecutor.UserPayload memory p = _payload(
      address(SDAI),
      abi.encodeCall(IERC4626.deposit, (spend, L1_RECIPIENT)),
      spend,
      _oneCheck(address(SDAI), L1_RECIPIENT, shares + 1)
    );
    IOxidePortal.WithdrawArgs memory args = _callWithdrawArgs(daiPortal, address(executor), AMOUNT, abi.encode(p));

    vm.prank(RELAYER);
    daiPortal.withdraw(args);

    assertEq(SDAI.balanceOf(L1_RECIPIENT), 0, "the deposit is undone");
    assertEq(DAI.balanceOf(RELAYER), FALLBACK_RELAYER_TIP, "the relayer gets the fallback tip");
    assertEq(DAI.balanceOf(address(daiPortal)), AMOUNT - FALLBACK_RELAYER_TIP, "the portal holds the redeposit");
  }

  function _requireFork() internal {
    if (!live) {
      vm.skip(true, "MAINNET_FORK_RPC_URL is not set");
    }
  }
}
