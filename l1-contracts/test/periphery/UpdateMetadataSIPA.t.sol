// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SweepGasFixture} from "@test/periphery/SweepGasFixture.sol";
import {RelayerTransaction} from "@test/periphery/RelayerTransaction.sol";
import {UpdateMetadataSIPA} from "@periphery/UpdateMetadataSIPA.sol";
import {MetadataUpdateIntent} from "@periphery/interfaces/IAccountMetadataController.sol";
import {AccountMetadataRegistry} from "@periphery/AccountMetadataRegistry.sol";
import {INamePortal} from "@periphery/interfaces/INamePortal.sol";
import {INameRegistry} from "@periphery/interfaces/INameRegistry.sol";
import {ISIPA} from "@periphery/interfaces/ISIPA.sol";
import {DepositSubsidy} from "@periphery/DepositSubsidy.sol";
import {IOperationExecutor} from "@periphery/interfaces/IOperationExecutor.sol";
import {OperationExecutor} from "@periphery/OperationExecutor.sol";
import {IERC20 as IPayoutToken} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {DAI, USDC, USDT, THREE_POOL} from "@periphery/ThreePoolLib.sol";
import {OxidePortal} from "@core/OxidePortal.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";
import {StablecoinMocks} from "@test/helpers/StablecoinMocks.sol";
import {MockCurve3Pool} from "@test/mocks/MockCurve3Pool.sol";
import {MintableToken} from "@test/mocks/MintableToken.sol";
import {OxideAccount} from "@periphery/OxideAccount.sol";
import {Errors} from "@periphery/Errors.sol";
import {AccountSignatures} from "@test/helpers/AccountSignatures.sol";
import {console2} from "forge-std/console2.sol";
import {ForwardingTableFixture, METADATA_UPDATE_SWEEP_TIP} from "@test/helpers/ForwardingTableFixture.sol";

abstract contract UpdateMetadataSIPAFixture is SweepGasFixture {
  UpdateMetadataSIPA internal updateImplementation;
  AccountMetadataRegistry internal destination;
  OxideAccount internal account;

  function setUp() public virtual override {
    super.setUp();
    account = OxideAccount(payable(accountFactory.deploy(bootstrap)));
    destination = AccountMetadataRegistry(nameRegistry.accountMetadataRegistry());
    updateImplementation = new UpdateMetadataSIPA(INameRegistry(address(nameRegistry)));
    vm.prank(OWNER);
    sipaFactory.blessImplementation(address(updateImplementation));
    vm.prank(address(registrationController));
    nameRegistry.claimName(
      NAME_HASH, defaultOwner, _domainAuth(NAME_HASH, defaultOwner, nextNonce++, block.timestamp + 1 days)
    );
  }

  function _intent() internal view returns (MetadataUpdateIntent memory) {
    return MetadataUpdateIntent({
      owner: defaultOwner,
      metadataRegistry: address(destination),
      metadata: abi.encode(
        _record(AccountMetadataRegistry.K1Point(G_X, G_Y), L2_ADDRESS, resolverOperatorAddr, ROLLUP_VERSION)
      ),
      expectedStateHash: registrationController.metadataStateHash(defaultOwner),
      rollupVersion: ROLLUP_VERSION,
      namePortal: address(namePortal),
      namePortalRecipient: NAME_PORTAL_RECIPIENT,
      recipientCommitment: RECIPIENT_COMMITMENT
    });
  }

  function _challenge(bytes memory data, address caller) internal view returns (bytes32) {
    return AccountSignatures.personalSignDigest(defaultOwner, registrationController.metadataUpdateDigest(data, caller));
  }

  function _signature(bytes memory data, address caller) internal view returns (bytes memory) {
    return AccountSignatures.k1(bootstrapKey, _challenge(data, caller));
  }

  function _installPasskey(uint256 key) internal {
    (uint256 x, uint256 y) = vm.publicKeyP256(key);
    vm.prank(address(account));
    account.addAuthKey(OxideAccount.R1Key(bytes32(x), bytes32(y)), "");
  }

  function _fund(MetadataUpdateIntent memory intent, uint256 amount)
    internal
    returns (UpdateMetadataSIPA sipa, bytes memory data, bytes memory proofs)
  {
    return _fund(intent, address(underlying), amount);
  }

  function _fund(MetadataUpdateIntent memory intent, address token, uint256 amount)
    internal
    returns (UpdateMetadataSIPA sipa, bytes memory data, bytes memory proofs)
  {
    data = abi.encode(intent);
    sipa = UpdateMetadataSIPA(
      sipaFactory.deploySIPA(
        address(updateImplementation), keccak256(data), regRecovery, ROLLUP_VERSION, false, forwardingTable
      )
    );
    MintableToken(token).mint(address(sipa), amount);
    proofs = abi.encode(_signature(data, address(sipa)));
  }
}

contract UpdateMetadataSIPATest is UpdateMetadataSIPAFixture {
  function test_updateNotifyDeposit() public {
    MetadataUpdateIntent memory intent = _intent();
    (UpdateMetadataSIPA sipa, bytes memory data, bytes memory proofs) = _fund(intent, 10 ether);
    uint256 escrowBefore = underlying.balanceOf(address(portal));
    vm.expectCall(
      address(namePortal), abi.encodeCall(INamePortal.notify, (defaultOwner, NAME_PORTAL_RECIPIENT, ROLLUP_VERSION))
    );
    vm.expectCall(
      address(portal),
      abi.encodeCall(OxidePortal.deposit, (intent.recipientCommitment, 10 ether - METADATA_UPDATE_SWEEP_TIP))
    );
    sipa.sweep(address(underlying), relayer, data, proofs);
    assertTrue(sipa.swept());
    assertTrue(destination.hasUserRecord(defaultOwner));
    assertEq(abi.encode(destination.getUserRecord(defaultOwner)), intent.metadata);
    assertEq(underlying.balanceOf(address(sipa)), 0);
    assertEq(underlying.balanceOf(relayer), METADATA_UPDATE_SWEEP_TIP);
    assertEq(underlying.balanceOf(address(portal)) - escrowBefore, 10 ether - METADATA_UPDATE_SWEEP_TIP);
    assertEq(nameRegistry.nameOf(defaultOwner), NAME_HASH);
  }

  function test_notificationFailureRollsBackRecordAndSweep() public {
    (UpdateMetadataSIPA sipa, bytes memory data, bytes memory proofs) = _fund(_intent(), 10 ether);
    vm.mockCallRevert(address(namePortal), abi.encodeWithSelector(INamePortal.notify.selector), hex"1234");
    vm.expectRevert(bytes(hex"1234"));
    sipa.sweep(address(underlying), relayer, data, proofs);
    assertFalse(destination.hasUserRecord(defaultOwner));
    assertFalse(sipa.swept());
    assertEq(underlying.balanceOf(address(sipa)), 10 ether);
  }

  function test_insufficientDepositRollsBackRecordAndNotification() public {
    (UpdateMetadataSIPA sipa, bytes memory data, bytes memory proofs) = _fund(_intent(), METADATA_UPDATE_SWEEP_TIP);
    vm.expectRevert(
      abi.encodeWithSelector(
        Errors.SIPA__SweepBelowCharges.selector, METADATA_UPDATE_SWEEP_TIP, METADATA_UPDATE_SWEEP_TIP
      )
    );
    sipa.sweep(address(underlying), relayer, data, proofs);
    assertFalse(destination.hasUserRecord(defaultOwner));
    assertFalse(sipa.swept());
    assertEq(underlying.balanceOf(address(sipa)), METADATA_UPDATE_SWEEP_TIP);
  }

  function test_duplicateSweepRejected() public {
    (UpdateMetadataSIPA sipa, bytes memory data, bytes memory proofs) = _fund(_intent(), 10 ether);
    sipa.sweep(address(underlying), relayer, data, proofs);
    underlying.mint(address(sipa), 1 ether);
    vm.expectRevert(Errors.SIPA__AlreadySwept.selector);
    sipa.sweep(address(underlying), relayer, data, proofs);
  }

  function test_aTokenWithoutARowRevertsAndWritesNothing() public {
    TestERC20 unlisted = new TestERC20("Unlisted", "UNL", address(this));
    (UpdateMetadataSIPA sipa, bytes memory data, bytes memory proofs) = _fund(_intent(), address(unlisted), 10 ether);

    vm.expectRevert(abi.encodeWithSelector(Errors.ForwardingTable__TokenNotListed.selector, address(unlisted)));
    sipa.sweep(address(unlisted), relayer, data, proofs);

    assertFalse(destination.hasUserRecord(defaultOwner));
    assertFalse(sipa.swept());
    assertEq(unlisted.balanceOf(address(sipa)), 10 ether, "the unlisted token stays for recovery");
  }

  function test_anIntentForAnotherRollupVersionReverts() public {
    MetadataUpdateIntent memory intent = _intent();
    intent.rollupVersion = ROLLUP_VERSION + 1;
    (UpdateMetadataSIPA sipa, bytes memory data, bytes memory proofs) = _fund(intent, 10 ether);

    vm.expectRevert(Errors.SIPA__RollupVersionMismatch.selector);
    sipa.sweep(address(underlying), relayer, data, proofs);
  }

  function test_changedRegistryRejectsPreparedSweep() public {
    (UpdateMetadataSIPA sipa, bytes memory data, bytes memory proofs) = _fund(_intent(), 10 ether);
    AccountMetadataRegistry replacement = new AccountMetadataRegistry(nameRegistry);
    vm.prank(OWNER);
    nameRegistry.updateAccountMetadataRegistry(address(replacement));
    vm.expectRevert(Errors.MetadataUpdate__WrongRegistry.selector);
    sipa.sweep(address(underlying), relayer, data, proofs);
    assertFalse(sipa.swept());
  }
}

contract UpdateMetadataSIPAStableSettleTest is UpdateMetadataSIPAFixture {
  uint256 internal constant AMOUNT_6DEC = 10e6;
  uint256 internal constant STABLE_TO_DAI_DECIMAL_SCALE = 1e12;

  MockCurve3Pool internal threePool;
  OxidePortal internal daiPortal;

  function setUp() public override {
    vm.chainId(1);
    super.setUp();
    threePool = StablecoinMocks.install();
    threePool.setRate(address(DAI), STABLE_TO_DAI_DECIMAL_SCALE * 1e18);
    MintableToken(address(DAI)).mint(address(THREE_POOL), 1_000_000 ether);

    daiPortal = _buildPortal(address(DAI));
    forwardingTable = ForwardingTableFixture.deploy(OWNER, IOxidePortal(address(daiPortal)), TABLE_BENEFICIARY);
    vm.prank(OWNER);
    sipaFactory.blessTable(forwardingTable);
  }

  function test_usdcSweepUpdatesMetadataAndDepositsDai() public {
    _sweepStable(USDC, 1);
  }

  function test_usdtSweepUpdatesMetadataAndDepositsDai() public {
    _sweepStable(USDT, 2);
  }

  function _sweepStable(IERC20 token, int128 coinIndex) internal {
    MetadataUpdateIntent memory intent = _intent();
    (UpdateMetadataSIPA sipa, bytes memory data, bytes memory proofs) = _fund(intent, address(token), AMOUNT_6DEC);
    uint256 settledAmount = AMOUNT_6DEC * STABLE_TO_DAI_DECIMAL_SCALE;
    uint256 depositAmount = settledAmount - METADATA_UPDATE_SWEEP_TIP;
    uint256 escrowBefore = DAI.balanceOf(address(daiPortal));
    assertEq(DAI.balanceOf(address(sipa)), 0);

    vm.expectCall(
      address(namePortal),
      abi.encodeCall(INamePortal.notify, (intent.owner, intent.namePortalRecipient, intent.rollupVersion))
    );
    vm.expectCall(address(daiPortal), abi.encodeCall(OxidePortal.deposit, (intent.recipientCommitment, depositAmount)));
    sipa.sweep(address(token), relayer, data, proofs);

    assertTrue(sipa.swept());
    assertTrue(destination.hasUserRecord(defaultOwner));
    assertEq(abi.encode(destination.getUserRecord(defaultOwner)), intent.metadata);
    assertEq(nameRegistry.nameOf(defaultOwner), NAME_HASH);
    assertEq(threePool.callCount(), 1);
    assertEq(threePool.lastI(), coinIndex);
    assertEq(threePool.lastJ(), 0);
    assertEq(threePool.lastDx(), AMOUNT_6DEC);
    assertEq(threePool.lastMinDy(), (settledAmount * 9900) / 10_000);
    assertEq(token.balanceOf(address(THREE_POOL)), AMOUNT_6DEC);
    assertEq(DAI.balanceOf(relayer), METADATA_UPDATE_SWEEP_TIP);
    assertEq(DAI.balanceOf(address(daiPortal)) - escrowBefore, depositAmount);
    assertEq(token.balanceOf(address(sipa)), 0);
    assertEq(DAI.balanceOf(address(sipa)), 0);
  }
}

abstract contract UpdateMetadataSIPAGasFixture is UpdateMetadataSIPAFixture {
  DepositSubsidy internal manager;
  UpdateMetadataSIPA internal sipa;
  bytes internal data;
  bytes internal proofs;

  function setUp() public virtual override {
    super.setUp();
    manager = new DepositSubsidy(
      OWNER,
      address(portal),
      IOperationExecutor(address(operationExecutor)),
      AggregatorV3Interface(address(new MockV3Aggregator(8, PRICED_FEED_ANSWER))),
      sipaFactory
    );
    underlying.mint(address(manager), 1000 ether);
    vm.prank(OWNER);
    manager.setDepositConfig(PRICED_MIN_PROFIT, type(uint128).max, 0);
    vm.fee(PRICED_BASEFEE);
    vm.txGasPrice(PRICED_BASEFEE);
  }

  function _prepareSweep(bool passkey) internal {
    if (passkey) _installPasskey(12_345);
    (sipa, data, proofs) = _fund(_intent(), 10 ether);
    if (passkey) proofs = abi.encode(AccountSignatures.r1(0, 12_345, _challenge(data, address(sipa))));
  }

  function _measure() internal {
    bytes memory callData = abi.encodeCall(
      DepositSubsidy.sweepForSubsidy, (ISIPA(address(sipa)), address(underlying), relayer, data, proofs)
    );
    uint256 snapshot = vm.snapshotState();
    vm.prank(relayer);
    (bool ok,) = address(manager).call(callData);
    require(ok, "direct sweep reverted");
    uint256 chainGas = _lastCallChainCost(callData);
    vm.revertToState(snapshot);
    console2.log("metadata sweep chain gas", chainGas);

    (uint256 subsidy,) = RelayerTransaction.send(
      relayer,
      manager,
      abi.encodeCall(
        DepositSubsidy.sweepForSubsidy,
        (ISIPA(address(sipa)), address(underlying), address(operationExecutor), data, proofs)
      )
    );
    uint256 pricedGas = _pricedGas(subsidy, METADATA_UPDATE_SWEEP_TIP);
    assertLe(pricedGas, manager.SWEEP_GAS_METADATA_UPDATE_CEILING(), "metadata pricing must stay within its ceiling");
    assertLe(chainGas, manager.SWEEP_GAS_METADATA_UPDATE_CEILING());
    assertEq(underlying.balanceOf(relayer), METADATA_UPDATE_SWEEP_TIP + subsidy);
  }
}

contract UpdateMetadataSIPABootstrapGasTest is UpdateMetadataSIPAGasFixture {
  function setUp() public override {
    super.setUp();
    _prepareSweep(false);
  }

  function test_bootstrapSweepFitsMetadataGasCeiling() public {
    _measure();
  }
}

contract UpdateMetadataSIPAPasskeyGasTest is UpdateMetadataSIPAGasFixture {
  function setUp() public override {
    super.setUp();
    _prepareSweep(true);
  }

  function test_passkeySweepFitsMetadataGasCeiling() public {
    _measure();
  }
}

contract UpdateMetadataSIPAClearedFieldsTest is UpdateMetadataSIPAGasFixture {
  uint128 internal constant TARGET_RELAYER_PROFIT = 0.1e18;
  uint128 internal constant MAX_SUBSIDY_PER_OPERATION = 12e18;
  uint256 internal constant CLEARABLE_FIELDS = 2;

  address internal payer = makeAddr("payer");
  bytes internal relay;

  function setUp() public override {
    super.setUp();
    underlying.mint(payer, 1);

    (UpdateMetadataSIPA first, bytes memory firstData, bytes memory firstProofs) = _fund(_intent(), 10 ether);
    first.sweep(address(underlying), relayer, firstData, firstProofs);

    MetadataUpdateIntent memory intent = _intent();
    intent.metadata =
      abi.encode(_record(AccountMetadataRegistry.K1Point(G_X, G_Y), bytes32(0), address(0), ROLLUP_VERSION));
    intent.namePortal = address(0);
    intent.namePortalRecipient = bytes32(0);
    (sipa, data, proofs) = _fund(intent, 10 ether);
    relay = abi.encodeCall(
      OperationExecutor.execute,
      (
        address(manager),
        abi.encodeCall(
          DepositSubsidy.sweepForSubsidy,
          (ISIPA(address(sipa)), address(underlying), address(operationExecutor), data, proofs)
        ),
        IPayoutToken(address(underlying)),
        0,
        0,
        0
      )
    );
  }

  function test_GivenAnUpdateThatClearsEveryClearableField_ThenItIsPricedAtMostTheirRefundsAboveItsGas() external {
    (uint256 txGas, uint256 pricedGas) = _relay();
    console2.log("clearing update: tx gas", txGas, "priced", pricedGas);
    assertLe(
      pricedGas,
      txGas + CLEARABLE_FIELDS * manager.CLEARED_SLOT_REFUND(),
      "the subsidy priced more than the cleared-field refunds above the transaction gas"
    );
  }

  function test_GivenASelfRelayedClearingUpdate_ThenTheFarmerLosesAtTheWorstGasPrice() external {
    (uint256 txGas, uint256 pricedGas) = _relay();
    vm.prank(OWNER);
    manager.setDepositConfig(TARGET_RELAYER_PROFIT, MAX_SUBSIDY_PER_OPERATION, 0);

    uint256 tokenWeiPerEth = uint256(PRICED_FEED_ANSWER) * 1e10;
    uint256 worstGasPrice = ((MAX_SUBSIDY_PER_OPERATION + METADATA_UPDATE_SWEEP_TIP - TARGET_RELAYER_PROFIT) * 1e18)
      / (pricedGas * tokenWeiPerEth);
    vm.fee(worstGasPrice);
    vm.txGasPrice(worstGasPrice);
    uint256 subsidy = manager.quoteSubsidy(METADATA_UPDATE_SWEEP_TIP, pricedGas);
    uint256 gasCost = (txGas * worstGasPrice * tokenWeiPerEth) / 1e18;

    console2.log("worst gas price", worstGasPrice, "subsidy", subsidy);
    console2.log("gas cost", gasCost, "farmer loss", gasCost > subsidy ? gasCost - subsidy : 0);
    assertLe(subsidy, gasCost, "a farmer who relays their own clearing update earns more than its gas cost");
  }

  function _relay() internal returns (uint256 txGas, uint256 pricedGas) {
    vm.prank(payer, payer);
    (bool ok, bytes memory ret) = address(operationExecutor).call(relay);
    require(ok, "relay reverted");
    txGas = RelayerTransaction.lastTxGas(relay);
    pricedGas = _pricedGas(abi.decode(ret, (uint256)) - METADATA_UPDATE_SWEEP_TIP, METADATA_UPDATE_SWEEP_TIP);
  }
}
