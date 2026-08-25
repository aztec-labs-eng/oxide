// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";

import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {Clones} from "@oz/proxy/Clones.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";

import {SIPABase} from "@periphery/SIPABase.sol";
import {IDepositPool} from "@periphery/interfaces/IDepositPool.sol";
import {Errors} from "@periphery/Errors.sol";
import {MockDepositPool, MockDepositPortal} from "./DepositSIPA.t.sol";

contract FeeRoutingSIPA is SIPABase {
  function _execute(address, bytes calldata intentData, bytes calldata)
    internal
    pure
    override
    returns (Routing memory)
  {
    return abi.decode(intentData, (Routing));
  }
}

contract SIPABaseTest is Test {
  uint256 internal constant ROLLUP_VERSION = 7;
  bytes32 internal constant REMAINDER_RECIPIENT = keccak256("remainderRecipient");
  uint256 internal constant BALANCE = 1000;

  TestERC20 internal token;
  MockDepositPool internal pool;
  MockDepositPortal internal portal;
  FeeRoutingSIPA internal implementation;

  address internal relayer = makeAddr("relayer");
  address internal subsidyManager = makeAddr("subsidyManager");
  address internal feeRecipient = makeAddr("feeRecipient");

  function setUp() public {
    token = new TestERC20("Test", "TST", address(this));
    portal = new MockDepositPortal(IERC20(address(token)));
    pool = new MockDepositPool(portal, ROLLUP_VERSION);
    implementation = new FeeRoutingSIPA();
  }

  function _intentData(uint256 fee) internal view returns (bytes memory) {
    return abi.encode(SIPABase.Routing({feeRecipient: feeRecipient, fee: fee, remainderRecipient: REMAINDER_RECIPIENT}));
  }

  function _deployAndFund(bytes memory intentData) internal returns (FeeRoutingSIPA sipa) {
    bytes memory args = abi.encode(
      SIPABase.Args({
        intentHash: keccak256(intentData),
        recoveryAddress: makeAddr("recovery"),
        rollupVersion: ROLLUP_VERSION,
        depositPool: IDepositPool(address(pool)),
        depositFeeStore: makeAddr("feeStore"),
        resweepable: true
      })
    );
    sipa = FeeRoutingSIPA(Clones.cloneWithImmutableArgs(address(implementation), args));
    token.mint(address(sipa), BALANCE);
  }

  function _sweep(FeeRoutingSIPA sipa, bytes memory intentData) internal {
    sipa.sweep(address(token), relayer, subsidyManager, intentData, "");
  }

  function test_sweepTransfersFeeAndBridgesRemainder() public {
    bytes memory intentData = _intentData(100);
    FeeRoutingSIPA sipa = _deployAndFund(intentData);

    _sweep(sipa, intentData);

    assertEq(token.balanceOf(feeRecipient), 100);
    assertEq(portal.escrowed(), BALANCE - 100);
    assertEq(portal.lastRecipientCommitment(), REMAINDER_RECIPIENT);
    assertEq(token.balanceOf(address(sipa)), 0);
  }

  function test_sweepRevertsWhenFeeEqualsBalance() public {
    bytes memory intentData = _intentData(BALANCE);
    FeeRoutingSIPA sipa = _deployAndFund(intentData);

    vm.expectRevert(abi.encodeWithSelector(Errors.SIPA__FeeExceedsBalance.selector, BALANCE, BALANCE));
    _sweep(sipa, intentData);
  }

  function test_sweepRevertsWhenFeeExceedsBalance() public {
    bytes memory intentData = _intentData(BALANCE + 1);
    FeeRoutingSIPA sipa = _deployAndFund(intentData);

    vm.expectRevert(abi.encodeWithSelector(Errors.SIPA__FeeExceedsBalance.selector, BALANCE + 1, BALANCE));
    _sweep(sipa, intentData);
  }
}
