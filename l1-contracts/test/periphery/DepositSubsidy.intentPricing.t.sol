// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {console2} from "forge-std/console2.sol";

import {DepositSIPA} from "@periphery/DepositSIPA.sol";
import {DEPOSIT_TIP} from "@test/helpers/SIPAConstants.sol";
import {RegistrationSIPA} from "@periphery/RegistrationSIPA.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {ForwardingTable} from "@periphery/ForwardingTable.sol";
import {IForwardingTable} from "@periphery/interfaces/IForwardingTable.sol";
import {DepositSubsidy} from "@periphery/DepositSubsidy.sol";
import {SIPAFactory} from "@periphery/SIPAFactory.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {SIPACore} from "@periphery/SIPACore.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {DomainAuth, INameRegistry} from "@periphery/interfaces/INameRegistry.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {ISIPA} from "@periphery/interfaces/ISIPA.sol";

import {Errors} from "@periphery/Errors.sol";
import {ReentrancyGuardTransient} from "@oz/utils/ReentrancyGuardTransient.sol";

import {GasBurningSIPA} from "@test/periphery/GasBurningSIPA.sol";
import {SweepGasFixture} from "@test/periphery/SweepGasFixture.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";
import {MockPortal} from "@test/mocks/MockPortal.sol";

contract ReentrantSIPA {
  DepositSubsidy internal immutable DEPOSIT_SUBSIDY;
  address internal immutable PORTAL;
  uint256 internal immutable FEE;

  constructor(DepositSubsidy _depositSubsidy, address _portal, uint256 _fee) {
    DEPOSIT_SUBSIDY = _depositSubsidy;
    PORTAL = _portal;
    FEE = _fee;
  }

  function isTableBased() external pure returns (bool) {
    return false;
  }

  function portal() external view returns (address) {
    return PORTAL;
  }

  function depositFee() external view returns (uint256) {
    return FEE;
  }

  function sweep(address token, address relayer, bytes calldata intentData, bytes calldata proofs) external {
    DEPOSIT_SUBSIDY.sweepForSubsidy(ISIPA(address(this)), token, relayer, intentData, proofs);
  }
}

contract DepositSubsidyIntentPricingTest is SweepGasFixture {
  uint256 internal constant DEPOSIT = 100 ether;

  DepositSubsidy internal sm;
  MockV3Aggregator internal feed;
  GasBurningSIPA internal metadataGasBurner;

  function setUp() public virtual override {
    super.setUp();
    feed = new MockV3Aggregator(8, PRICED_FEED_ANSWER);
    sm = new DepositSubsidy(OWNER, address(portal), AggregatorV3Interface(address(feed)), sipaFactory);
    underlying.mint(address(sm), 1_000_000 ether);

    vm.startPrank(OWNER);
    sm.setDepositConfig(PRICED_MIN_PROFIT, type(uint128).max, PRICED_MIN_PROFIT, 0, 0);
    sm.setTableAllowed(address(forwardingTable), true);
    vm.stopPrank();
    vm.fee(PRICED_BASEFEE);
    vm.txGasPrice(PRICED_BASEFEE);
    metadataGasBurner = new GasBurningSIPA(address(portal), DEPOSIT_TIP, 1_000_000);
    vm.mockCall(
      address(sipaFactory),
      abi.encodeCall(SIPAFactory.sipaIntentOf, (address(metadataGasBurner))),
      abi.encode(SIPACore.Intent.UpdateMetadata)
    );
  }

  function _depositIntent(bytes32 _salt) internal pure returns (bytes memory) {
    return abi.encode(_field(_salt));
  }

  function _depositSIPA(bytes memory _intent) internal returns (DepositSIPA) {
    return DepositSIPA(
      sipaFactory.deploySIPA(
        address(depositSIPAImplementation),
        forwardingTable,
        keccak256(_intent),
        _recoveryCommitment("recovery"),
        ROLLUP_VERSION,
        true
      )
    );
  }

  function _sweep(address _sipa, bytes memory _intentData, bytes memory _proofs) internal returns (uint256) {
    return sm.sweepForSubsidy(ISIPA(_sipa), address(underlying), relayer, _intentData, _proofs);
  }

  function test_GivenANonSIPATarget_ThenTheSweepIsRefused() external {
    vm.expectRevert(abi.encodeWithSelector(Errors.DepositSubsidy__NotASIPA.selector, address(this)));
    sm.sweepForSubsidy(ISIPA(address(this)), address(underlying), relayer, _depositIntent("plain"), "");
  }

  function test_GivenATableThatRoutesTheTokenToAnotherPortal_ThenTheSweepIsRefused() external {
    MockPortal foreignPortal = new MockPortal(IERC20(address(underlying)), ROLLUP_VERSION);
    ForwardingTable foreignTable = _table(IOxidePortal(address(foreignPortal)));
    vm.prank(OWNER);
    sm.setTableAllowed(address(foreignTable), true);
    DepositSIPA sipa = _depositSIPAOn(foreignTable, _depositIntent("foreign"));
    underlying.mint(address(sipa), DEPOSIT);

    vm.expectRevert(abi.encodeWithSelector(Errors.DepositSubsidy__SIPABoundToAnotherPortal.selector, address(sipa)));
    sm.sweepForSubsidy(ISIPA(address(sipa)), address(underlying), relayer, _depositIntent("foreign"), "");
  }

  function test_GivenATableOffTheAllowlist_ThenTheSweepIsRefused() external {
    ForwardingTable otherTable = _table(IOxidePortal(address(portal)));
    DepositSIPA sipa = _depositSIPAOn(otherTable, _depositIntent("other"));
    underlying.mint(address(sipa), DEPOSIT);

    vm.expectRevert(abi.encodeWithSelector(Errors.DepositSubsidy__TableNotAllowed.selector, address(otherTable)));
    sm.sweepForSubsidy(ISIPA(address(sipa)), address(underlying), relayer, _depositIntent("other"), "");
  }

  function test_GivenATableRemovedFromTheAllowlist_ThenTheSweepIsRefused() external {
    vm.prank(OWNER);
    sm.setTableAllowed(address(forwardingTable), false);
    DepositSIPA sipa = _depositSIPA(_depositIntent("removed"));
    underlying.mint(address(sipa), DEPOSIT);

    vm.expectRevert(abi.encodeWithSelector(Errors.DepositSubsidy__TableNotAllowed.selector, address(forwardingTable)));
    sm.sweepForSubsidy(ISIPA(address(sipa)), address(underlying), relayer, _depositIntent("removed"), "");
  }

  function test_GivenARowWithAHigherTip_ThenTheSubsidyQuotesAgainstTheRowTip() external {
    DepositSIPA cheap = _depositSIPA(_depositIntent("cheap"));
    underlying.mint(address(cheap), DEPOSIT);
    uint256 cheapSubsidy = _sweep(address(cheap), _depositIntent("cheap"), "");

    uint128 higherTip = uint128(DEPOSIT_TIP) + 0.1 ether;
    vm.prank(OWNER);
    forwardingTable.setRow(address(underlying), IOxidePortal(address(portal)), higherTip, 0);
    DepositSIPA dear = _depositSIPA(_depositIntent("dear"));
    underlying.mint(address(dear), DEPOSIT);
    uint256 relayerBefore = underlying.balanceOf(relayer);
    uint256 dearSubsidy = _sweep(address(dear), _depositIntent("dear"), "");

    assertGt(cheapSubsidy, dearSubsidy, "a higher tip leaves less for the subsidy to cover");
    assertEq(underlying.balanceOf(relayer) - relayerBefore, higherTip + dearSubsidy, "the relayer gets the row tip");
  }

  function test_GivenARegistrationSIPABoundToAnotherPortal_ThenTheSweepIsRefused() external {
    MockPortal foreignPortal = new MockPortal(IERC20(address(underlying)), ROLLUP_VERSION);
    RegistrationSIPA foreignRegistration =
      new RegistrationSIPA(IOxidePortal(address(foreignPortal)), INameRegistry(address(nameRegistry)), DEPOSIT_TIP);
    vm.prank(OWNER);
    sipaFactory.bless(address(foreignRegistration));

    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    address sipa = sipaFactory.deploySIPA(
      address(foreignRegistration),
      IForwardingTable(address(0)),
      keccak256(registrationData),
      _recoveryCommitment("recovery"),
      ROLLUP_VERSION,
      true
    );
    underlying.mint(sipa, DEPOSIT);

    vm.expectRevert(abi.encodeWithSelector(Errors.DepositSubsidy__SIPABoundToAnotherPortal.selector, sipa));
    sm.sweepForSubsidy(ISIPA(sipa), address(underlying), relayer, registrationData, "");
  }

  function _table(IOxidePortal _portal) internal returns (ForwardingTable table) {
    IForwardingTable.InitialRow[] memory rows = new IForwardingTable.InitialRow[](1);
    rows[0] = IForwardingTable.InitialRow({
      token: address(underlying), portal: _portal, tip: uint128(DEPOSIT_TIP), depositFee: 0
    });
    table = new ForwardingTable(OWNER, ROLLUP_VERSION, FEE_BENEFICIARY, rows);
  }

  function _depositSIPAOn(ForwardingTable _table, bytes memory _intent) internal returns (DepositSIPA) {
    return DepositSIPA(
      sipaFactory.deploySIPA(
        address(depositSIPAImplementation),
        _table,
        keccak256(_intent),
        _recoveryCommitment("recovery"),
        ROLLUP_VERSION,
        true
      )
    );
  }

  function test_GivenANestedSweep_ThenItIsRefusedRatherThanPaidTwice() external {
    ReentrantSIPA attacker = new ReentrantSIPA(sm, address(portal), DEPOSIT_TIP);
    vm.mockCall(
      address(sipaFactory),
      abi.encodeWithSelector(SIPAFactory.sipaIntentOf.selector),
      abi.encode(SIPACore.Intent.Deposit)
    );

    vm.expectRevert(ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector);
    sm.sweepForSubsidy(ISIPA(address(attacker)), address(underlying), relayer, _depositIntent("plain"), "");
  }

  function test_GivenAnUnfundedDepositSubsidy_ThenTheSweepStillLands() external {
    vm.prank(OWNER);
    sm.defund();
    assertEq(underlying.balanceOf(address(sm)), 0, "the deposit subsidy must start empty");

    DepositSIPA sipa = _depositSIPA(_depositIntent("unfunded"));
    underlying.mint(address(sipa), DEPOSIT);
    uint256 portalBefore = underlying.balanceOf(address(portal));
    uint256 relayerBefore = underlying.balanceOf(relayer);
    uint256 fee = DEPOSIT_TIP;

    uint256 subsidy = _sweep(address(sipa), _depositIntent("unfunded"), "");

    assertEq(subsidy, 0, "an empty reserve quotes nothing");
    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT - fee, "the deposit still bridged");
    assertEq(underlying.balanceOf(relayer) - relayerBefore, fee, "the relayer got the fee and nothing more");
    assertEq(underlying.balanceOf(address(sipa)), 0, "the SIPA was swept");
  }

  function test_GivenAnAnswerThatWouldOverflowTheQuote_ThenTheSweepStillLands() external {
    uint128 cap = 1 ether;
    uint128 fee = uint128(DEPOSIT_TIP);
    vm.prank(OWNER);
    sm.setDepositConfig(fee, cap, fee, 0, 0);
    feed.setAnswer(1e60);

    DepositSIPA sipa = _depositSIPA(_depositIntent("absurd"));
    underlying.mint(address(sipa), DEPOSIT);
    uint256 portalBefore = underlying.balanceOf(address(portal));
    uint256 relayerBefore = underlying.balanceOf(relayer);

    uint256 subsidy = _sweep(address(sipa), _depositIntent("absurd"), "");

    assertEq(subsidy, cap, "a bad-but-valid answer is bounded by the max, not by an overflow");
    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT - fee, "the deposit still bridged");
    assertEq(underlying.balanceOf(relayer) - relayerBefore, fee + cap, "the relayer got the fee and the capped payout");
    assertEq(underlying.balanceOf(address(sipa)), 0, "the SIPA was swept");
  }

  function test_GivenFeedDecimalsPastThePowerOfTen_ThenTheSweepQuotesZeroAndLands() external {
    MockV3Aggregator wideFeed = new MockV3Aggregator(78, 1e8);
    sm = new DepositSubsidy(OWNER, address(portal), AggregatorV3Interface(address(wideFeed)), sipaFactory);
    underlying.mint(address(sm), 1_000_000 ether);
    uint128 fee = uint128(DEPOSIT_TIP);
    vm.startPrank(OWNER);
    sm.setDepositConfig(fee, type(uint128).max, fee, 0, 0);
    sm.setTableAllowed(address(forwardingTable), true);
    vm.stopPrank();

    DepositSIPA sipa = _depositSIPA(_depositIntent("wide"));
    underlying.mint(address(sipa), DEPOSIT);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    uint256 subsidy = _sweep(address(sipa), _depositIntent("wide"), "");

    assertEq(subsidy, 0, "a bad reading quotes nothing");
    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT - fee, "the deposit still bridged");
    assertEq(underlying.balanceOf(address(sipa)), 0, "the SIPA was swept");
  }

  function test_GivenADepositSweep_ThenItIsQuotedOnWhatItBurnt() external {
    DepositSIPA sipa = _depositSIPA(_depositIntent("plain"));
    underlying.mint(address(sipa), DEPOSIT);

    uint256 priced = _pricedGas(_sweep(address(sipa), _depositIntent("plain"), ""), DEPOSIT_TIP);
    console2.log("deposit priced gas", priced);

    assertLt(
      priced,
      sm.SWEEP_GAS_DEPOSIT_CEILING(),
      "an ordinary deposit sweep must price on its meter, not on the deposit ceiling"
    );
  }

  function test_GivenARegistrationSweep_ThenItIsBoundedByTheRegistrationCeiling() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, block.timestamp + 1 days);

    uint256 priced = _pricedGas(
      _sweep(address(sipa), registrationData, _regProofs(consent, auth, _noTerms())),
      registrationSIPAImplementation.DEPOSIT_FEE()
    );
    console2.log("registration priced gas", priced);

    assertGt(
      priced, sm.SWEEP_GAS_DEPOSIT_CEILING(), "a registration must price above everything the deposit ceiling can pay"
    );
    assertLe(
      priced, sm.SWEEP_GAS_REGISTRATION_CEILING(), "a registration priced past its own ceiling: the cap is not binding"
    );
  }

  function test_GivenBothIntents_ThenTheRegistrationIsQuotedWellAboveTheDeposit() external {
    DepositSIPA plain = _depositSIPA(_depositIntent("plain"));
    underlying.mint(address(plain), DEPOSIT);
    uint256 depositQuote = _pricedGas(_sweep(address(plain), _depositIntent("plain"), ""), DEPOSIT_TIP);

    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, block.timestamp + 1 days);
    uint256 registrationQuote = _pricedGas(
      _sweep(address(sipa), registrationData, _regProofs(consent, auth, _noTerms())),
      registrationSIPAImplementation.DEPOSIT_FEE()
    );

    console2.log("deposit quote", depositQuote, "registration quote", registrationQuote);
    assertGt(registrationQuote, depositQuote * 2, "the registration's extra work must be priced");
  }

  function test_GivenMoreGasOnHand_ThenTheQuoteDoesNotMove() external {
    vm.mockCall(
      address(sipaFactory),
      abi.encodeWithSelector(SIPAFactory.sipaIntentOf.selector),
      abi.encode(SIPACore.Intent.Deposit)
    );
    GasBurningSIPA fixedWork = new GasBurningSIPA(address(portal), DEPOSIT_TIP, 100_000);

    _burnSweep(fixedWork, 3_000_000);
    uint256 tight = _burnSweep(fixedWork, 300_000);
    uint256 roomy = _burnSweep(fixedWork, 3_000_000);

    assertGt(tight, 0, "the sweep must have quoted something to compare");
    assertEq(roomy, tight, "the quote follows the gas the sweep consumed, not the gas the call was given");
    assertLt(
      _pricedGas(tight, DEPOSIT_TIP),
      sm.SWEEP_GAS_DEPOSIT_CEILING(),
      "the stand-in must stay under the ceiling, or the cap is what is holding the two quotes level"
    );
  }

  function test_metadataSweepCapsUnderlyingSubsidy() external {
    _assertMetadataSubsidyCap(address(underlying), 0);
  }

  function _assertMetadataSubsidyCap(address token, uint256 swapAllowance) internal {
    uint256 ceiling = sm.SWEEP_GAS_METADATA_UPDATE_CEILING() + swapAllowance;
    uint256 expectedSubsidy =
      (ceiling * PRICED_UNIT_FEE * uint256(PRICED_FEED_ANSWER)) / 1e8 + PRICED_MIN_PROFIT - DEPOSIT_TIP;
    uint256 relayerBefore = underlying.balanceOf(relayer);

    uint256 subsidy = sm.sweepForSubsidy(ISIPA(address(metadataGasBurner)), token, relayer, "", "");

    assertEq(subsidy, expectedSubsidy, "metadata subsidy must reach its cap with the token swap allowance");
    assertEq(_pricedGas(subsidy, DEPOSIT_TIP), ceiling);
    assertEq(underlying.balanceOf(relayer) - relayerBefore, expectedSubsidy);
  }

  function _burnSweep(GasBurningSIPA _sipa, uint256 _gas) internal returns (uint256) {
    return sm.sweepForSubsidy{gas: _gas}(ISIPA(address(_sipa)), address(underlying), relayer, "", "");
  }
}
